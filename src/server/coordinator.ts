import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type {
  AgentProfile,
  AgentStructuredOutcome,
  AppSettings,
  SseMessage,
  Task,
} from '../shared/types.js';
import type { InboxDatabase } from './db.js';
import { executeAgentTurn } from './engines/index.js';
import { collectGitSummary, ensureTaskWorktree, isGitRepository, removeTaskWorktree } from './git.js';
import { createProjectDirectory, resolveSafeNewProjectPath } from './projects.js';

export type EventBroadcaster = (msg: SseMessage) => void;

export interface OrchestratorHooks {
  onTaskStateChanged?: (
    task: Task,
    eventType: 'running' | 'need_input' | 'review' | 'blocked',
    summary: string,
  ) => Promise<void>;
  onProjectCreated?: (projectName: string) => Promise<void>;
}

interface ActiveRun {
  runId: string;
  taskId: string;
  children: Set<ChildProcess>;
  cancelled: boolean;
  abortController: AbortController;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

const MAX_DISPATCH_ROUNDS = 2;

export class OrchestratorEngine {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly runDonePromises = new Map<string, Promise<void>>();
  private readonly quickChatControllers = new Set<AbortController>();
  private readonly db: InboxDatabase;
  private readonly broadcast: EventBroadcaster;
  private hooks: OrchestratorHooks = {};

  constructor(db: InboxDatabase, broadcast: EventBroadcaster) {
    this.db = db;
    this.broadcast = broadcast;
  }

  setHooks(hooks: OrchestratorHooks): void {
    this.hooks = hooks;
  }

  getActiveTaskIds(): string[] {
    return [...this.activeRuns.keys()];
  }

  isRunning(taskId: string): boolean {
    return this.activeRuns.has(taskId);
  }

  /**
   * Acquires atomic SQLite single-flight lock for 1 Requirement = 1 Coordinator Orchestration Run.
   */
  startTask(
    taskId: string,
    userReply?: string,
    structuredAnswers?: Record<string, string | string[]>,
  ): { started: true; task: Task; runId: string } | { started: false; statusCode: number; reason: string } {
    if (this.activeRuns.has(taskId)) {
      return {
        started: false,
        statusCode: 409,
        reason: '该任务已在运行中，单任务原子锁已阻止重复并发启动。',
      };
    }

    const settings = this.db.getSettings();
    if (this.activeRuns.size >= settings.maxConcurrency) {
      return {
        started: false,
        statusCode: 429,
        reason: `当前并行任务数已达上限（${settings.maxConcurrency}），请等待已有任务完成或调大并发上限。`,
      };
    }

    const existing = this.db.getTask(taskId);
    if (!existing) {
      return { started: false, statusCode: 404, reason: '任务不存在。' };
    }

    const runId = crypto.randomBytes(6).toString('hex');
    const claimed = this.db.claimTask(taskId, runId, null);
    if (!claimed) {
      return {
        started: false,
        statusCode: 409,
        reason: '任务已被其他运行占用（原子锁生效）。',
      };
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const runState: ActiveRun = {
      runId,
      taskId,
      children: new Set(),
      cancelled: false,
      abortController: new AbortController(),
      donePromise,
      resolveDone,
    };
    this.activeRuns.set(taskId, runState);
    this.runDonePromises.set(taskId, donePromise);

    if (userReply) {
      const ev = this.db.addEvent(
        taskId,
        runId,
        'user',
        userReply,
        structuredAnswers ? { answers: structuredAnswers } : null,
      );
      this.broadcast({ type: 'task_event', event: ev });
    }

    const startEv = this.db.addEvent(taskId, runId, 'system', `单任务原子锁已获取（Run #${runId}）`, null);
    this.broadcast({ type: 'task_event', event: startEv });
    this.broadcast({ type: 'task_updated', task: claimed });

    void this.executeOrchestration(claimed, runState, settings, userReply, structuredAnswers);
    return { started: true, task: claimed, runId };
  }

  cancelTask(taskId: string): { cancelled: boolean; task: Task | null } {
    const active = this.activeRuns.get(taskId);
    if (!active) {
      const existing = this.db.getTask(taskId);
      if (existing?.activeRunId) {
        this.db.cancelRunningAgentRuns(taskId, '已手动释放遗留运行锁');
        const released = this.db.releaseTask(taskId, existing.activeRunId, 'todo', {
          lastError: '已手动释放遗留运行锁。',
        });
        if (released) this.broadcast({ type: 'task_updated', task: released });
        this.drainReadyQueue();
        return { cancelled: true, task: released };
      }
      return { cancelled: false, task: existing };
    }

    active.cancelled = true;
    active.abortController.abort();

    for (const child of active.children) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Already exited
        }
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Already exited
            }
          }
        }, 2500);
        killTimer.unref();
      }
    }

    // Never release SQLite lock prematurely before executeOrchestration finishes unwinding
    const ev = this.db.addEvent(taskId, active.runId, 'system', '已发送停止信号，等待当前运行安全释放锁…', null);
    this.broadcast({ type: 'task_event', event: ev });
    return { cancelled: true, task: this.db.getTask(taskId) };
  }

  async waitForExit(taskId: string, timeoutMs = 3500): Promise<void> {
    const done = this.runDonePromises.get(taskId);
    if (!done) return;
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  async shutdownAll(timeoutMs = 3000): Promise<void> {
    for (const ac of [...this.quickChatControllers]) {
      ac.abort();
    }
    this.quickChatControllers.clear();

    const snapshots = [...this.activeRuns.values()];
    for (const run of snapshots) this.cancelTask(run.taskId);

    if (snapshots.length > 0) {
      await Promise.race([
        Promise.allSettled(snapshots.map((r) => r.donePromise)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    }

    for (const run of snapshots) {
      for (const child of run.children) {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }
      }
      if (!this.db.isClosed) {
        this.db.cancelRunningAgentRuns(run.taskId, '服务关闭时已安全释放运行锁');
        this.db.releaseTask(run.taskId, run.runId, 'todo', {
          lastError: '服务关闭时已安全释放运行锁。',
        });
      }
      this.activeRuns.delete(run.taskId);
      this.runDonePromises.delete(run.taskId);
    }
  }

  async cleanupTaskResources(task: Task): Promise<void> {
    if (task.worktreePath && task.projectName) {
      const proj = this.db.getProject(task.projectName);
      if (proj) {
        await removeTaskWorktree(proj.path, task.worktreePath);
      }
    }
    const attachDir = path.join(this.db.dataDir, 'attachments', task.id);
    if (fs.existsSync(attachDir)) {
      fs.rmSync(attachDir, { recursive: true, force: true });
    }
    const artifactDir = path.join(this.db.dataDir, 'artifacts', task.id);
    if (fs.existsSync(artifactDir)) {
      fs.rmSync(artifactDir, { recursive: true, force: true });
    }
  }

  drainReadyQueue(): void {
    if (this.db.isClosed) return;
    const settings = this.db.getSettings();
    while (this.activeRuns.size < settings.maxConcurrency) {
      const next = this.db.getNextReadyTask();
      if (!next) break;
      const res = this.startTask(next.id);
      if (!res.started) break;
    }
  }

  /**
   * Lightweight direct Q&A for Slack Bot casual chat (no Notion card created!).
   */
  async answerQuickChat(question: string, projectName?: string | null): Promise<string> {
    const project = projectName ? this.db.getProject(projectName) : null;
    const coordinator = this.resolveCoordinator(null, projectName ?? null);
    const workDir = project?.exists ? project.path : this.db.dataDir;
    const ac = new AbortController();
    this.quickChatControllers.add(ac);
    const timer = setTimeout(() => ac.abort(), 45_000);
    timer.unref?.();
    try {
      const res = await executeAgentTurn({
        agent: { ...coordinator, permissionPolicy: 'request-review' },
        prompt: [
          '用户在群聊中向你发起了一个轻量问答（不要修改任何文件，不要新建需求，简明扼要中文回答）：',
          question,
          '最终返回 JSON：{"outcome":"review","summary":"你的简明中文回答"}',
        ].join('\n\n'),
        workDir,
        projectName: project?.name ?? null,
        isCoordinator: true,
        forceDirect: true,
        signal: ac.signal,
        onLog: () => {},
      });
      return res.outcome.summary;
    } finally {
      clearTimeout(timer);
      this.quickChatControllers.delete(ac);
    }
  }

  private resolveCoordinator(preferredId: string | null, projectName: string | null): AgentProfile {
    if (preferredId) {
      const explicit = this.db.getAgentByNameOrId(preferredId);
      if (explicit && explicit.enabled) return explicit;
    }
    const projectAgents = this.db.getProjectAgents(projectName);
    return (
      projectAgents.find((a) => a.role === 'coordinator' && a.isDefault) ??
      projectAgents.find((a) => a.role === 'coordinator') ??
      this.db.getDefaultCoordinator()
    );
  }

  private finishCancellation(taskId: string, runState: ActiveRun): void {
    if (this.activeRuns.get(taskId) === runState) {
      this.activeRuns.delete(taskId);
    }
    if (this.db.isClosed) return;
    const released = this.db.releaseTask(taskId, runState.runId, 'todo', {
      lastError: '已手动停止运行。',
    });
    if (released) {
      const ev = this.db.addEvent(taskId, runState.runId, 'system', '运行已停止，单任务锁已释放。', null);
      this.broadcast({ type: 'task_event', event: ev });
      this.broadcast({ type: 'task_updated', task: released });
    }
  }

  private buildCoordinatorPrompt(
    task: Task,
    coordinator: AgentProfile,
    specialists: AgentProfile[],
    workDir: string,
    userReply?: string,
  ): string {
    const attachmentBlock =
      task.attachments.length > 0
        ? `任务附件（可直接读取）：\n${task.attachments
            .map((a) => `- ${a.originalName} (${a.mimeType}, ${a.path})`)
            .join('\n')}`
        : '';

    const specialistBlock =
      specialists.length > 0
        ? [
            '当前项目可派工的专项子智能体（如需多智能体协作，可返回 outcome="dispatch" 并指定 mode="serial"|"parallel" 与 steps[{agentId, objective, constraints}]）：',
            ...specialists.map(
              (s) => `- agentId="${s.id}" | 名称=${s.name} | 角色=${s.role} | 引擎=${s.engine}`,
            ),
          ].join('\n')
        : '当前项目未配置其他子智能体，请由你直接完成或提出澄清选择题。';

    if (userReply && task.conversationId) {
      return [
        `用户回复确认如下：\n${userReply}`,
        attachmentBlock,
        specialistBlock,
        `请按确认结果推进任务「${task.title}」（工作目录：${workDir}）。严禁执行 git push 或生产发布。`,
        `严格返回 JSON Schema 对象（outcome 可选 need_input / dispatch / review / blocked）。`,
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const modeHint =
      task.executionMode === 'direct'
        ? '执行模式：直接做完（不提问），按合理默认值落地或派工完成。'
        : task.executionMode === 'design_doc'
          ? '执行模式：先出设计方案，产出后返回 outcome="need_input" 等用户拍板。'
          : '执行模式：自动判断——明确的小改动可直接完成或派工；存在关键取舍或边界不清时先返回 outcome="need_input" 并给出 2–4 个选择题（标 recommended）。';

    return [
      coordinator.systemPrompt ? `你的角色设定：${coordinator.systemPrompt}` : '',
      `需求标题：${task.title}`,
      task.description ? `需求说明：\n${task.description}` : '需求说明：（仅提供标题）',
      attachmentBlock,
      `所属项目：${task.projectName ?? '无（临时任务）'}`,
      `工作目录：${workDir}`,
      modeHint,
      specialistBlock,
      userReply ? `用户补充回复：\n${userReply}` : '',
      '安全红线：严禁执行 git push、强推分支或删除无关文件。',
      '最终必须返回严格符合 JSON Schema 的中文 JSON 对象。',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  private async executeOrchestration(
    task: Task,
    runState: ActiveRun,
    settings: AppSettings,
    userReply?: string,
    structuredAnswers?: Record<string, string | string[]>,
  ): Promise<void> {
    const { runId } = runState;
    const emitLog = (text: string, stream: 'stdout' | 'stderr' | 'status' = 'status') => {
      this.broadcast({ type: 'log_chunk', taskId: task.id, runId, text, stream });
    };

    try {
      await this.hooks.onTaskStateChanged?.(task, 'running', '已加锁启动执行');
    } catch {
      // Non-fatal source sync warning
    }

    let coordinatorRunId: string | null = null;
    try {
      // 1. Resolve Coordinator & Working Directory
      let effectiveProjectName = task.projectName;
      const coordinator = this.resolveCoordinator(task.coordinatorAgentId, effectiveProjectName);
      const projectRootBase = coordinator.rootDir.trim() || settings.defaultProjectRoot;
      let workDir = path.join(this.db.dataDir, 'artifacts', task.id);
      fs.mkdirSync(workDir, { recursive: true });
      let worktreePath = task.worktreePath;
      let branchName = task.branchName;
      let baseCommit: string | undefined;
      let isNewProjectPending = false;
      let proposedNewDir: string | null = null;

      if (effectiveProjectName) {
        const proj = this.db.getProject(effectiveProjectName);
        if (proj) {
          if (!proj.exists) fs.mkdirSync(proj.path, { recursive: true });
          const useWt = proj.useWorktree && settings.useWorktree;
          if (useWt && (await isGitRepository(proj.path))) {
            if (runState.cancelled) return;
            emitLog(`正在准备仓库外隔离 git worktree（${proj.name}）…`);
            const wt = await ensureTaskWorktree(proj.path, this.db.dataDir, task.id);
            if (wt) {
              workDir = wt.worktreePath;
              worktreePath = wt.worktreePath;
              branchName = wt.branchName;
              baseCommit = wt.baseCommit;
              if (!this.db.isClosed) {
                this.db.setTaskWorktree(task.id, runId, wt.worktreePath, wt.branchName);
              }
            } else {
              workDir = proj.path;
            }
            if (runState.cancelled) return;
          } else {
            workDir = proj.path;
          }
        } else {
          const { slug, targetDir } = resolveSafeNewProjectPath(projectRootBase, effectiveProjectName);
          proposedNewDir = targetDir;
          const priorEvents = this.db.listEvents(task.id);
          const alreadyDeclined = priorEvents.some(
            (e) => e.kind === 'system' && e.payload?.newProjectDeclined === slug,
          );
          const alreadyAsked = priorEvents.some(
            (e) => e.kind === 'questions' && e.payload?.newProjectName === slug,
          );
          if (alreadyDeclined) {
            effectiveProjectName = null;
          } else if (alreadyAsked && (userReply || structuredAnswers)) {
            const choice = structuredAnswers?.project_init;
            const choseNoDir =
              choice === 'no_dir' ||
              (Array.isArray(choice) && choice.includes('no_dir')) ||
              (!choice &&
                Boolean(
                  userReply &&
                    /(?:不建项目目录|不建目录|\b1\s*b\b|选\s*b)/i.test(userReply),
                ));

            if (choseNoDir) {
              effectiveProjectName = null;
              const decEv = this.db.addEvent(
                task.id,
                runId,
                'system',
                `已按确认跳过创建新项目「${slug}」，仅在当前需求交付结果。`,
                { newProjectDeclined: slug },
              );
              this.broadcast({ type: 'task_event', event: decEv });
              emitLog('已跳过创建新项目目录，仅在当前需求交付结果。');
            } else {
              if (runState.cancelled) return;
              const created = createProjectDirectory(projectRootBase, slug, this.db, [
                coordinator.id,
              ]);
              workDir = created.path;
              effectiveProjectName = created.name;
              this.broadcast({ type: 'projects_updated' });
              emitLog(`已在智能体「${coordinator.name}」目录下创建新项目：${created.path}`);
              await this.hooks.onProjectCreated?.(created.name).catch(() => {});
            }
          } else {
            isNewProjectPending = true;
          }
        }
      }

      if (runState.cancelled) return;

      // Handle new project confirmation pause
      if (isNewProjectPending && proposedNewDir && effectiveProjectName) {
        const questions = [
          {
            id: 'project_init',
            prompt: `确认在智能体「${coordinator.name}」下新建项目目录 ${proposedNewDir} 吗？`,
            options: [
              { id: 'create_dir', label: `新建目录 ${effectiveProjectName} 并登记项目`, recommended: true },
              { id: 'no_dir', label: '不建项目目录，仅在当前需求交付结果' },
            ],
          },
          {
            id: 'delivery_style',
            prompt: '本次需求的交付形式？',
            options: [
              { id: 'code_and_docs', label: '初始化代码/文档并落盘到该项目目录', recommended: true },
              { id: 'doc_only', label: '仅产出精简方案供审阅' },
            ],
          },
        ];
        const summary = `检测到未登记的新项目「${effectiveProjectName}」，请确认创建目录与交付方式。`;
        const qEv = this.db.addEvent(task.id, runId, 'questions', summary, {
          questions,
          newProjectName: effectiveProjectName,
        });
        this.broadcast({ type: 'task_event', event: qEv });
        const preview: Task = {
          ...task,
          status: 'need_input',
          coordinatorAgentId: coordinator.id,
          questions,
          lastError: null,
        };
        await this.hooks.onTaskStateChanged?.(preview, 'need_input', summary).catch(() => {});
        const updated = this.db.releaseTask(task.id, runId, 'need_input', {
          coordinatorAgentId: coordinator.id,
          questions,
          lastError: null,
        });
        if (this.activeRuns.get(task.id) === runState) this.activeRuns.delete(task.id);
        if (updated) this.broadcast({ type: 'task_updated', task: updated });
        return;
      }

      // 2. Execute Coordinator Turn (1 Requirement = 1 Primary Coordinator Session)
      const activeProject = effectiveProjectName ? this.db.getProject(effectiveProjectName) : null;
      // If the bound project explicitly opted into Antigravity Desktop App mode, route this run via antigravity-app
      const effectiveCoordinator: AgentProfile =
        activeProject?.preferDesktop && coordinator.engine !== 'mock'
          ? { ...coordinator, engine: 'antigravity-app' }
          : coordinator;

      const projectAgents = this.db.getProjectAgents(effectiveProjectName);
      const specialists = projectAgents.filter((a) => a.id !== effectiveCoordinator.id);
      const priorQuestions = this.db.listEvents(task.id).some((e) => e.kind === 'questions');

      const coordRun = this.db.createAgentRun({
        id: runId,
        taskId: task.id,
        agent: effectiveCoordinator,
        objective: task.title,
        sessionId: task.conversationId,
      });
      coordinatorRunId = coordRun.id;
      this.broadcast({ type: 'agent_run_updated', run: coordRun });

      const taskForRun: Task = {
        ...task,
        projectName: effectiveProjectName,
        coordinatorAgentId: effectiveCoordinator.id,
      };
      let prompt = this.buildCoordinatorPrompt(
        taskForRun,
        effectiveCoordinator,
        specialists,
        workDir,
        userReply,
      );
      let nextConversationId = task.conversationId;
      let outcome: AgentStructuredOutcome = { outcome: 'blocked', summary: '未执行' };
      const allTouchedFiles = new Set<string>();

      for (let round = 0; round <= MAX_DISPATCH_ROUNDS; round += 1) {
        if (runState.cancelled) return;

        const turnRes = await executeAgentTurn({
          agent: effectiveCoordinator,
          prompt,
          taskTitle: task.title,
          taskDescription: task.description,
          workDir,
          sessionId: nextConversationId,
          projectName: effectiveProjectName,
          engineProjectId: activeProject?.engineProjectId ?? null,
          isCoordinator: true,
          availableSpecialists: specialists,
          forceDirect: task.executionMode === 'direct',
          hasPriorQuestions: priorQuestions || round > 0,
          userReply,
          attachments: task.attachments,
          signal: runState.abortController.signal,
          onChildSpawned: (child) => {
            runState.children.add(child);
            const drop = () => runState.children.delete(child);
            child.once('close', drop);
            child.once('error', drop);
            if (child.pid && !this.db.isClosed) {
              this.db.setTaskLockPid(task.id, runId, child.pid);
            }
          },
          onLog: emitLog,
        });

        if (turnRes.sessionId) nextConversationId = turnRes.sessionId;
        outcome = turnRes.outcome;
        for (const f of outcome.files ?? []) allTouchedFiles.add(f);

        if (runState.cancelled) return;

        // Multi-Agent Coordinator Dispatch!
        if (outcome.outcome === 'dispatch' && outcome.dispatch && round < MAX_DISPATCH_ROUNDS) {
          const plan = outcome.dispatch;
          const dispatchEv = this.db.addEvent(
            task.id,
            runId,
            'dispatch',
            `主控「${coordinator.name}」派工（${plan.mode === 'parallel' ? '并行' : '串行'}，共 ${plan.steps.length} 步）：${outcome.summary}`,
            { dispatch: plan },
          );
          this.broadcast({ type: 'task_event', event: dispatchEv });

          const runSpecialist = async (step: { agentId: string; objective: string; constraints?: string }) => {
            const targetKey = step.agentId.trim().toLowerCase();
            // Strictly enforce project N:M routing & enabled flag — never bypass into disabled or unassigned agents
            const specAgent =
              specialists.find(
                (s) => s.id.toLowerCase() === targetKey || s.name.toLowerCase() === targetKey,
              ) ??
              specialists.find((s) => s.role.toLowerCase() === targetKey) ??
              specialists[0] ??
              coordinator;

            const subRun = this.db.createAgentRun({
              taskId: task.id,
              parentRunId: coordRun.id,
              agent: specAgent,
              objective: step.objective,
            });
            this.broadcast({ type: 'agent_run_updated', run: subRun });

            const subPrompt = [
              specAgent.systemPrompt ? `角色设定：${specAgent.systemPrompt}` : '',
              `你正在协助主控完成需求「${task.title}」（项目：${effectiveProjectName ?? '无'}，工作目录：${workDir}）。`,
              `你的明确子目标：${step.objective}`,
              step.constraints ? `约束条件：${step.constraints}` : '',
              '严禁执行 git push 或删除无关文件。完成后返回结构化 JSON（outcome="review" 或 "blocked" 及 summary、files、verification）。',
            ]
              .filter(Boolean)
              .join('\n\n');

            try {
              const subRes = await executeAgentTurn({
                agent: specAgent,
                prompt: subPrompt,
                workDir,
                projectName: effectiveProjectName,
                isCoordinator: false,
                forceDirect: true,
                signal: runState.abortController.signal,
                onChildSpawned: (child) => {
                  runState.children.add(child);
                  const drop = () => runState.children.delete(child);
                  child.once('close', drop);
                  child.once('error', drop);
                },
                onLog: emitLog,
              });
              for (const f of subRes.outcome.files ?? []) allTouchedFiles.add(f);
              const doneStatus = subRes.outcome.outcome === 'blocked' ? 'failed' : 'completed';
              if (!this.db.isClosed) {
                const finished = this.db.finishAgentRun(
                  subRun.id,
                  doneStatus,
                  subRes.outcome.summary,
                  subRes.sessionId,
                );
                if (finished) this.broadcast({ type: 'agent_run_updated', run: finished });
              }
              return {
                agentName: specAgent.name,
                role: specAgent.role,
                status: doneStatus,
                summary: subRes.outcome.summary,
                verification: subRes.outcome.verification ?? '',
              };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (!this.db.isClosed) {
                const finished = this.db.finishAgentRun(subRun.id, 'failed', msg);
                if (finished) this.broadcast({ type: 'agent_run_updated', run: finished });
              }
              return {
                agentName: specAgent.name,
                role: specAgent.role,
                status: 'failed',
                summary: msg,
                verification: '',
              };
            }
          };

          const reports: {
            agentName: string;
            role: string;
            status: string;
            summary: string;
            verification: string;
          }[] = [];

          if (plan.mode === 'parallel') {
            reports.push(...(await Promise.all(plan.steps.map((s) => runSpecialist(s)))));
          } else {
            for (const step of plan.steps) {
              if (runState.cancelled) return;
              const rep = await runSpecialist(step);
              reports.push(rep);
            }
          }

          if (runState.cancelled) return;

          // Feed all specialist reports back to Coordinator with full task context (safe for stateless CLIs like codex)
          prompt = [
            `原需求标题：${task.title}`,
            task.description ? `原需求说明：${task.description}` : '',
            '【子智能体执行汇总】',
            ...reports.map(
              (r, i) =>
                `${i + 1}. ${r.agentName}（${r.role}）[${r.status}]：${r.summary}${r.verification ? ` | 验证：${r.verification}` : ''}`,
            ),
            '',
            '请综合以上全部子智能体结果给出最终交付（outcome="review"），如存在未解决的阻断或需要用户决策请返回 outcome="need_input" 或 "blocked"。',
          ]
            .filter(Boolean)
            .join('\n');
          continue;
        }

        break;
      }

      if (runState.cancelled) return;

      // 3. Sync External Source + Bot WHILE STILL HOLDING LOCK, then atomically release
      if (outcome.outcome === 'need_input') {
        const finished = this.db.finishAgentRun(coordRun.id, 'need_input', outcome.summary, nextConversationId);
        if (finished) this.broadcast({ type: 'agent_run_updated', run: finished });
        const qEv = this.db.addEvent(task.id, runId, 'questions', outcome.summary, {
          questions: outcome.questions ?? [],
          plan: outcome.plan ?? [],
        });
        this.broadcast({ type: 'task_event', event: qEv });
        const preview: Task = {
          ...(this.db.getTask(task.id) ?? task),
          status: 'need_input',
          projectName: effectiveProjectName,
          coordinatorAgentId: coordinator.id,
          conversationId: nextConversationId,
          worktreePath,
          branchName,
          questions: outcome.questions ?? null,
          planLines: outcome.plan ?? null,
          lastError: null,
        };
        await this.hooks.onTaskStateChanged?.(preview, 'need_input', outcome.summary).catch(() => {});
        const updated = this.db.releaseTask(task.id, runId, 'need_input', {
          projectName: effectiveProjectName,
          coordinatorAgentId: coordinator.id,
          conversationId: nextConversationId,
          worktreePath,
          branchName,
          questions: outcome.questions ?? null,
          planLines: outcome.plan ?? null,
          lastError: null,
        });
        if (this.activeRuns.get(task.id) === runState) this.activeRuns.delete(task.id);
        if (updated) this.broadcast({ type: 'task_updated', task: updated });
        return;
      }

      if (outcome.outcome === 'blocked' || outcome.outcome === 'dispatch') {
        const reason =
          outcome.outcome === 'dispatch'
            ? '多轮子智能体派工超过最大轮次限制，请人工介入确认。'
            : outcome.summary;
        const finished = this.db.finishAgentRun(coordRun.id, 'failed', reason, nextConversationId);
        if (finished) this.broadcast({ type: 'agent_run_updated', run: finished });
        const errEv = this.db.addEvent(task.id, runId, 'error', reason, null);
        this.broadcast({ type: 'task_event', event: errEv });
        const preview: Task = {
          ...(this.db.getTask(task.id) ?? task),
          status: 'need_input',
          projectName: effectiveProjectName,
          coordinatorAgentId: coordinator.id,
          conversationId: nextConversationId,
          worktreePath,
          branchName,
          questions: null,
          lastError: reason,
        };
        await this.hooks.onTaskStateChanged?.(preview, 'blocked', reason).catch(() => {});
        const updated = this.db.releaseTask(task.id, runId, 'need_input', {
          projectName: effectiveProjectName,
          coordinatorAgentId: coordinator.id,
          conversationId: nextConversationId,
          worktreePath,
          branchName,
          questions: null,
          lastError: reason,
        });
        if (this.activeRuns.get(task.id) === runState) this.activeRuns.delete(task.id);
        if (updated) this.broadcast({ type: 'task_updated', task: updated });
        return;
      }

      // outcome === 'review'
      const gitInfo = await collectGitSummary(workDir, baseCommit);
      if (runState.cancelled) return;

      for (const f of gitInfo?.files ?? []) allTouchedFiles.add(f);
      const deliverable = {
        summary: outcome.summary,
        files: [...allTouchedFiles],
        verification: outcome.verification,
        nextHint: outcome.nextHint,
        diff: gitInfo?.diff,
        branch: branchName ?? gitInfo?.branch,
        worktreePath: worktreePath ?? undefined,
      };

      const finished = this.db.finishAgentRun(coordRun.id, 'completed', deliverable.summary, nextConversationId);
      if (finished) this.broadcast({ type: 'agent_run_updated', run: finished });

      const dEv = this.db.addEvent(task.id, runId, 'deliverable', deliverable.summary, {
        files: deliverable.files ?? [],
        verification: deliverable.verification ?? '',
      });
      this.broadcast({ type: 'task_event', event: dEv });

      const preview: Task = {
        ...(this.db.getTask(task.id) ?? task),
        status: 'review',
        projectName: effectiveProjectName,
        coordinatorAgentId: coordinator.id,
        conversationId: nextConversationId,
        worktreePath,
        branchName,
        questions: null,
        deliverable,
        lastError: null,
      };
      await this.hooks.onTaskStateChanged?.(preview, 'review', deliverable.summary).catch(() => {});

      const updated = this.db.releaseTask(task.id, runId, 'review', {
        projectName: effectiveProjectName,
        coordinatorAgentId: coordinator.id,
        conversationId: nextConversationId,
        worktreePath,
        branchName,
        questions: null,
        deliverable,
        lastError: null,
      });
      if (this.activeRuns.get(task.id) === runState) this.activeRuns.delete(task.id);
      if (updated) this.broadcast({ type: 'task_updated', task: updated });
    } catch (err) {
      if (runState.cancelled) return;
      const message = err instanceof Error ? err.message : String(err);
      if (coordinatorRunId && !this.db.isClosed) {
        const finished = this.db.finishAgentRun(coordinatorRunId, 'failed', message);
        if (finished) this.broadcast({ type: 'agent_run_updated', run: finished });
      }
      if (!this.db.isClosed) {
        const errEv = this.db.addEvent(task.id, runId, 'error', message, null);
        this.broadcast({ type: 'task_event', event: errEv });
        const preview: Task = {
          ...(this.db.getTask(task.id) ?? task),
          status: 'need_input',
          questions: null,
          lastError: message,
        };
        await this.hooks.onTaskStateChanged?.(preview, 'blocked', message).catch(() => {});
        const updated = this.db.releaseTask(task.id, runId, 'need_input', {
          questions: null,
          lastError: message,
        });
        if (this.activeRuns.get(task.id) === runState) this.activeRuns.delete(task.id);
        if (updated) this.broadcast({ type: 'task_updated', task: updated });
      }
    } finally {
      if (runState.cancelled) {
        if (!this.db.isClosed) {
          this.db.cancelRunningAgentRuns(task.id, '已手动取消');
        }
        this.finishCancellation(task.id, runState);
      } else if (this.activeRuns.get(task.id) === runState) {
        this.activeRuns.delete(task.id);
      }
      if (this.runDonePromises.get(task.id) === runState.donePromise) {
        this.runDonePromises.delete(task.id);
      }
      runState.resolveDone();
      this.drainReadyQueue();
    }
  }
}
