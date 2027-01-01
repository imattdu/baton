import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { serveStatic } from '@hono/node-server/serve-static';
import type {
  AgentRole,
  AppSettings,
  EngineKind,
  ExecutionMode,
  PermissionPolicy,
  ProjectFileEntry,
  ProjectFileMediaKind,
  RuntimeInfo,
  SseMessage,
  TaskAttachment,
  TaskStatus,
} from '../shared/types.js';
import { NotionSourceAdapter, SourcePoller } from './adapters/notion.js';
import { SOURCE_ADAPTER_CATALOG } from './adapters/source.js';
import { BOT_ADAPTER_CATALOG } from './bots/bot.js';
import { SlackSocketBot } from './bots/slack.js';
import { getAgyModels } from './capabilities.js';
import { OrchestratorEngine } from './coordinator.js';
import type { InboxDatabase } from './db.js';
import {
  hydrateDesktopDeliverable,
  listAntigravityDesktopProjects,
} from './engines/antigravity-app.js';
import { detectAllEngines, isAllowedEngineBinary } from './engines/index.js';
import {
  SECRET_MASK,
  sendSlackWebhook,
  validatePublicBaseUrl,
  validateSlackWebhookUrl,
} from './notify.js';
import {
  createProjectDirectory,
  openNativeFolderPicker,
  sanitizeProjectSlug,
} from './projects.js';

export interface ServerBundle {
  app: Hono;
  engine: OrchestratorEngine;
  notion: NotionSourceAdapter;
  poller: SourcePoller;
  slackBot: SlackSocketBot;
  broadcast: (msg: SseMessage) => void;
  closeAllStreams: () => void;
  startServices: () => Promise<void>;
  stopServices: () => void;
  getRuntimeInfo: () => Promise<RuntimeInfo>;
}

const VALID_STATUSES = new Set<TaskStatus>([
  'todo',
  'ready',
  'running',
  'need_input',
  'review',
  'done',
]);
const VALID_MODES = new Set<ExecutionMode>(['auto', 'direct', 'design_doc']);
const VALID_ENGINES = new Set<EngineKind>(['agy', 'antigravity-app', 'claude', 'codex', 'mock']);
const VALID_ROLES = new Set<AgentRole>([
  'coordinator',
  'developer',
  'tester',
  'reviewer',
  'researcher',
  'custom',
]);
const VALID_POLICIES = new Set<PermissionPolicy>(['request-review', 'auto', 'yolo']);
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const AUTH_COOKIE_NAME = 'agent_inbox_token';

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return null;
}

function isTokenAuthenticated(
  apiToken: string | undefined,
  authHeader: string | undefined,
  cookieHeader: string | undefined,
): boolean {
  if (!apiToken) return true;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    if (timingSafeMatch(authHeader.slice(7).trim(), apiToken)) return true;
  }
  const cookieVal = readCookie(cookieHeader, AUTH_COOKIE_NAME);
  if (cookieVal && timingSafeMatch(cookieVal, apiToken)) return true;
  return false;
}

function maskSettingsForClient(settings: AppSettings): AppSettings {
  const notionTokenConfigured = Boolean(settings.notionToken.trim());
  const slackAppTokenConfigured = Boolean(settings.slackAppToken.trim());
  const slackBotTokenConfigured = Boolean(settings.slackBotToken.trim());
  const slackWebhookConfigured = Boolean(settings.slackWebhookUrl.trim());
  return {
    ...settings,
    notionToken: notionTokenConfigured ? SECRET_MASK : '',
    notionTokenConfigured,
    slackAppToken: slackAppTokenConfigured ? SECRET_MASK : '',
    slackAppTokenConfigured,
    slackBotToken: slackBotTokenConfigured ? SECRET_MASK : '',
    slackBotTokenConfigured,
    slackWebhookUrl: slackWebhookConfigured ? SECRET_MASK : '',
    slackWebhookConfigured,
  };
}

function parseIdList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((v) => String(v).trim()).filter(Boolean))];
  }
  if (typeof raw === 'string') {
    return [
      ...new Set(
        raw
          .split(/[\s,，;；\n]+/)
          .map((v) => v.trim())
          .filter(Boolean),
      ),
    ];
  }
  return [];
}

export function createApp(
  db: InboxDatabase,
  webDistDir?: string,
  options: { apiToken?: string; fetchFn?: typeof fetch; enableLiveIntegrations?: boolean } = {},
): ServerBundle {
  const listeners = new Set<(msg: SseMessage) => void>();
  const streamClosers = new Set<() => void>();

  const broadcast = (msg: SseMessage) => {
    for (const fn of listeners) {
      try {
        fn(msg);
      } catch {
        // Ignore broken SSE listener
      }
    }
  };

  const closeAllStreams = () => {
    for (const close of [...streamClosers]) {
      try {
        close();
      } catch {
        // Ignore
      }
    }
    streamClosers.clear();
    listeners.clear();
  };

  const engine = new OrchestratorEngine(db, broadcast);
  const notion = new NotionSourceAdapter(options.fetchFn, {
    onTaskUpdated: (task) => broadcast({ type: 'task_updated', task }),
  });
  const poller = new SourcePoller(notion, db, engine, () => {
    broadcast({ type: 'runtime_updated' });
  });
  const slackBot = new SlackSocketBot(db, engine, notion, {
    fetchFn: options.fetchFn,
    onStatusChanged: () => broadcast({ type: 'runtime_updated' }),
    onTaskUpdated: (task) => broadcast({ type: 'task_updated', task }),
    onBotMessage: (message) => broadcast({ type: 'bot_message_created', message }),
  });

  engine.setHooks({
    onTaskStateChanged: async (task, eventType, summary) => {
      const settings = db.getSettings();
      try {
        await notion.syncTaskState(settings, db, task, eventType, summary);
      } catch (err) {
        if (!db.isClosed) {
          const ev = db.addEvent(
            task.id,
            task.activeRunId,
            'system',
            `Notion 回写失败（本地记录不受影响）：${err instanceof Error ? err.message : String(err)}`,
            null,
          );
          broadcast({ type: 'task_event', event: ev });
        }
      }
      if (eventType !== 'running') {
        await slackBot.notifyTask(task, eventType, summary).catch(() => {});
      }
    },
    onProjectCreated: async () => {
      const settings = db.getSettings();
      if (settings.notionEnabled && settings.notionToken.trim() && settings.notionDatabaseId.trim()) {
        await notion
          .syncProjectOptions(
            settings,
            db.listProjects().map((p) => p.name),
          )
          .catch(() => {});
      }
    },
  });

  const getRuntimeInfo = async (): Promise<RuntimeInfo> => {
    const settings = db.getSettings();
    const coord = db.getDefaultCoordinator();
    const engines = await detectAllEngines(coord.engine === 'agy' ? coord.binaryPath : undefined);
    const activeTaskIds = engine.getActiveTaskIds();
    return {
      nodeVersion: process.version,
      activeRuns: activeTaskIds.length,
      activeTaskIds,
      engines,
      source: notion.getStatus(settings),
      bot: slackBot.getStatus(),
    };
  };

  let autoArchiveTimer: NodeJS.Timeout | null = null;
  const runAutoArchiveSweep = () => {
    if (db.isClosed) return;
    const days = db.getSettings().autoArchiveDays;
    if (!days || days <= 0) return;
    const archived = db.autoArchiveOldTasks(days);
    for (const task of archived) {
      broadcast({ type: 'task_updated', task });
    }
  };

  const startServices = async () => {
    if (options.enableLiveIntegrations === false) return;
    runAutoArchiveSweep();
    if (!autoArchiveTimer) {
      autoArchiveTimer = setInterval(runAutoArchiveSweep, 60 * 60 * 1000);
      autoArchiveTimer.unref?.();
    }
    poller.start();
    await slackBot.start();
  };

  const stopServices = () => {
    if (autoArchiveTimer) {
      clearInterval(autoArchiveTimer);
      autoArchiveTimer = null;
    }
    poller.stop();
    slackBot.stop();
  };

  const app = new Hono();

  // --- CSRF & Optional Bearer/Cookie Auth Guard ---
  app.use('/api/*', async (c, next) => {
    if (MUTATING_METHODS.has(c.req.method)) {
      const secFetchSite = c.req.header('sec-fetch-site');
      if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return c.json({ error: '已拦截跨站写请求（Sec-Fetch-Site）' }, 403);
      }

      const origin = c.req.header('origin');
      const host = c.req.header('host');
      if (origin && host) {
        try {
          if (new URL(origin).host !== host) {
            return c.json({ error: '已拦截跨源写请求（Origin 不匹配）' }, 403);
          }
        } catch {
          return c.json({ error: '无效 Origin 头' }, 403);
        }
      }

      const contentLength = Number(c.req.header('content-length') || '0');
      const contentType = (c.req.header('content-type') || '').toLowerCase();
      if (contentLength > 0 && !contentType.includes('application/json')) {
        return c.json({ error: '写接口仅接受 application/json 请求体' }, 415);
      }
    }

    const reqPath = c.req.path;
    const isAuthEndpoint = reqPath === '/api/auth/login' || reqPath === '/api/auth/status';
    if (options.apiToken && !isAuthEndpoint) {
      const authed = isTokenAuthenticated(
        options.apiToken,
        c.req.header('authorization'),
        c.req.header('cookie'),
      );
      if (!authed) {
        return c.json({ error: '未授权访问：请先输入访问口令或携带 Bearer Token' }, 401);
      }
    }

    await next();
  });

  // --- Auth ---
  app.get('/api/auth/status', (c) => {
    return c.json({
      app: 'baton',
      authRequired: Boolean(options.apiToken),
      authenticated: isTokenAuthenticated(
        options.apiToken,
        c.req.header('authorization'),
        c.req.header('cookie'),
      ),
    });
  });

  app.post('/api/auth/login', async (c) => {
    if (!options.apiToken) return c.json({ ok: true });
    const body = (await c.req.json().catch(() => null)) as { token?: string } | null;
    const candidate = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!candidate || !timingSafeMatch(candidate, options.apiToken)) {
      return c.json({ error: '访问口令不正确' }, 401);
    }
    const isHttps =
      c.req.header('x-forwarded-proto') === 'https' || c.req.url.startsWith('https://');
    c.header(
      'Set-Cookie',
      `${AUTH_COOKIE_NAME}=${encodeURIComponent(candidate)}; Path=/; HttpOnly; SameSite=Strict${isHttps ? '; Secure' : ''}`,
    );
    return c.json({ ok: true });
  });

  // --- Health & Runtime ---
  app.get('/api/health', async (c) => {
    return c.json({ ok: true, runtime: await getRuntimeInfo() });
  });

  // --- Live SSE ---
  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      let open = true;
      const closeSelf = () => {
        open = false;
      };
      const send = (msg: SseMessage) => {
        if (!open) return;
        void stream
          .writeSSE({ event: msg.type, data: JSON.stringify(msg) })
          .catch(() => {
            open = false;
          });
      };

      listeners.add(send);
      streamClosers.add(closeSelf);
      send({ type: 'connected', timestamp: new Date().toISOString() });

      const heartbeat = setInterval(() => {
        if (!open) return;
        void stream.writeSSE({ event: 'ping', data: '{}' }).catch(() => {
          open = false;
        });
      }, 20_000);
      heartbeat.unref?.();

      stream.onAbort(() => {
        open = false;
      });

      try {
        while (open) await stream.sleep(500);
      } finally {
        open = false;
        clearInterval(heartbeat);
        listeners.delete(send);
        streamClosers.delete(closeSelf);
      }
    });
  });

  const maybeHydrateTask = (task: ReturnType<InboxDatabase['getTask']>) => {
    if (!task) return task;
    const proj = task.projectName ? db.getProject(task.projectName) : null;
    const workDir =
      task.worktreePath && fs.existsSync(task.worktreePath)
        ? task.worktreePath
        : proj?.exists
          ? proj.path
          : null;
    const upgraded = hydrateDesktopDeliverable(task.conversationId, task.deliverable, workDir);
    if (!upgraded) return task;
    const { task: saved } = db.updateTask(task.id, { deliverable: upgraded });
    return saved ?? { ...task, deliverable: upgraded };
  };

  // --- Tasks & Orchestration Runs ---
  app.get('/api/bot-messages', (c) => {
    return c.json({ messages: db.listBotMessages(100) });
  });

  app.get('/api/tasks', (c) => {
    const tasks = db.listTasks().map((t) => maybeHydrateTask(t) ?? t);
    return c.json({ tasks });
  });

  app.get('/api/tasks/:id', (c) => {
    const id = c.req.param('id');
    const task = maybeHydrateTask(db.getTask(id));
    if (!task) return c.json({ error: '任务不存在' }, 404);
    return c.json({
      task,
      events: db.listEvents(id),
      runs: db.listAgentRuns(id),
    });
  });

  app.post('/api/tasks', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.title !== 'string' || !body.title.trim()) {
      return c.json({ error: '请填写需求标题' }, 400);
    }

    let projectName: string | null = null;
    if (typeof body.projectName === 'string' && body.projectName.trim()) {
      try {
        projectName = sanitizeProjectSlug(body.projectName);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : '项目名非法' }, 400);
      }
    }

    const rawStatus = body.status === 'ready' ? 'ready' : 'todo';
    const rawMode =
      typeof body.executionMode === 'string' && VALID_MODES.has(body.executionMode as ExecutionMode)
        ? (body.executionMode as ExecutionMode)
        : 'auto';
    const coordinatorAgentId =
      typeof body.coordinatorAgentId === 'string' && body.coordinatorAgentId.trim()
        ? body.coordinatorAgentId.trim()
        : null;

    let sourceKind: 'local' | 'notion' = 'local';
    let sourceId: string | null = null;
    let sourceUrl: string | null = null;

    const settings = db.getSettings();
    if (
      body.syncToNotion === true &&
      settings.notionEnabled &&
      settings.notionToken.trim() &&
      settings.notionDatabaseId.trim()
    ) {
      try {
        const agent = coordinatorAgentId ? db.getAgent(coordinatorAgentId) : null;
        const created = await notion.createTask(settings, {
          title: body.title,
          description: typeof body.description === 'string' ? body.description : '',
          projectName,
          agentName: agent?.name ?? null,
          status: rawStatus,
        });
        if (created) {
          sourceKind = 'notion';
          sourceId = created.sourceId;
          sourceUrl = created.sourceUrl;
        }
      } catch {
        // Keep local record even if Notion sync fails
      }
    }

    const { task } = db.findOrCreateSourceTask({
      title: body.title,
      description: typeof body.description === 'string' ? body.description : '',
      status: rawStatus,
      projectName,
      executionMode: rawMode,
      coordinatorAgentId,
      sourceKind,
      sourceId,
      sourceUrl,
    });
    broadcast({ type: 'task_updated', task });

    if (body.autoRun !== false && rawStatus === 'ready' && !engine.isRunning(task.id)) {
      const res = engine.startTask(task.id);
      if (res.started) {
        return c.json({ task: res.task, runId: res.runId }, 201);
      }
      return c.json({ task, startWarning: res.reason }, 201);
    }
    return c.json({ task }, 201);
  });

  app.patch('/api/tasks/:id', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: '无效的 JSON 请求体' }, 400);

    const existing = db.getTask(id);
    if (!existing) return c.json({ error: '任务不存在' }, 404);

    if (
      body.projectName !== undefined &&
      body.projectName !== null &&
      typeof body.projectName === 'string' &&
      body.projectName.trim()
    ) {
      try {
        sanitizeProjectSlug(body.projectName);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : '项目名非法' }, 400);
      }
    }

    const nextStatus =
      typeof body.status === 'string' && VALID_STATUSES.has(body.status as TaskStatus)
        ? (body.status as TaskStatus)
        : undefined;

    if (nextStatus === 'running') {
      const res = engine.startTask(id);
      if (!res.started) return c.json({ error: res.reason }, res.statusCode as 404 | 409 | 429);
      return c.json({ task: res.task, runId: res.runId });
    }

    const archivedAt =
      typeof body.archived === 'boolean'
        ? body.archived
          ? new Date().toISOString()
          : null
        : undefined;

    const needsUnlocked =
      nextStatus !== undefined || body.projectName !== undefined || body.archived === true;
    const { task: updated, locked } = db.updateTask(
      id,
      {
        title: typeof body.title === 'string' ? body.title : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        status: nextStatus,
        projectName:
          body.projectName === null || typeof body.projectName === 'string'
            ? (body.projectName as string | null)
            : undefined,
        executionMode:
          typeof body.executionMode === 'string' && VALID_MODES.has(body.executionMode as ExecutionMode)
            ? (body.executionMode as ExecutionMode)
            : undefined,
        coordinatorAgentId:
          body.coordinatorAgentId === null || typeof body.coordinatorAgentId === 'string'
            ? (body.coordinatorAgentId as string | null)
            : undefined,
        archivedAt,
      },
      { requireUnlocked: needsUnlocked },
    );

    if (locked) {
      return c.json({ error: '任务正在运行中，请先停止再修改状态或项目' }, 409);
    }
    if (!updated) return c.json({ error: '任务不存在' }, 404);
    broadcast({ type: 'task_updated', task: updated });

    if (nextStatus === 'ready' && existing.status !== 'ready' && body.autoRun !== false) {
      const res = engine.startTask(id);
      if (res.started) return c.json({ task: res.task, runId: res.runId });
      return c.json({ task: updated, startWarning: res.reason });
    }

    if (
      nextStatus &&
      nextStatus !== existing.status &&
      updated.sourceKind === 'notion' &&
      updated.sourceId
    ) {
      void notion.updateTaskStatusOnly(db.getSettings(), updated, nextStatus).catch(() => {});
    }
    return c.json({ task: updated });
  });

  app.post('/api/tasks/archive-old', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      days?: number;
      includeAllDone?: boolean;
    };
    const settings = db.getSettings();
    const includeAllDone = body.includeAllDone === true;
    const days =
      typeof body.days === 'number' && Number.isFinite(body.days) && body.days >= 0
        ? Math.floor(body.days)
        : settings.autoArchiveDays || 14;
    const archived = db.autoArchiveOldTasks(days, { archiveAllDone: includeAllDone });
    for (const task of archived) {
      broadcast({ type: 'task_updated', task });
    }
    return c.json({ archivedCount: archived.length, days, includeAllDone, tasks: archived });
  });

  app.post('/api/tasks/:id/run', (c) => {
    const res = engine.startTask(c.req.param('id'));
    if (!res.started) return c.json({ error: res.reason }, res.statusCode as 404 | 409 | 429);
    return c.json({ task: res.task, runId: res.runId });
  });

  app.post('/api/tasks/:id/cancel', (c) => {
    const res = engine.cancelTask(c.req.param('id'));
    if (!res.task) return c.json({ error: '任务不存在' }, 404);
    return c.json(res);
  });

  app.post('/api/tasks/:id/respond', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => null)) as {
      answers?: Record<string, string | string[]>;
      note?: string;
    } | null;

    const existing = db.getTask(id);
    if (!existing) return c.json({ error: '任务不存在' }, 404);

    const lines: string[] = [];
    if (body?.answers && existing.questions) {
      for (const q of existing.questions) {
        const picked = body.answers[q.id];
        const ids = Array.isArray(picked) ? picked.filter(Boolean) : picked ? [picked] : [];
        if (ids.length === 0) continue;
        const labels = ids
          .map((optId) => q.options.find((o) => o.id === optId)?.label ?? optId)
          .join(' / ');
        lines.push(`- ${q.prompt} -> ${labels}`);
      }
    } else if (body?.answers) {
      for (const [k, v] of Object.entries(body.answers)) {
        const vals = Array.isArray(v) ? v.filter(Boolean) : v ? [v] : [];
        if (vals.length === 0) continue;
        lines.push(`- ${k}: ${vals.join(', ')}`);
      }
    }
    if (body?.note?.trim()) lines.push(`- 补充说明：${body.note.trim()}`);
    if (lines.length === 0) return c.json({ error: '请先选择选项或输入回复内容' }, 400);

    const res = engine.startTask(id, lines.join('\n'), body?.answers);
    if (!res.started) return c.json({ error: res.reason }, res.statusCode as 404 | 409 | 429);
    return c.json({ task: res.task, runId: res.runId });
  });

  app.delete('/api/tasks/:id', async (c) => {
    const id = c.req.param('id');
    const existing = db.getTask(id);
    if (!existing) return c.json({ error: '任务不存在' }, 404);
    if (engine.isRunning(id)) {
      engine.cancelTask(id);
      await engine.waitForExit(id, 3000);
      if (engine.isRunning(id)) {
        return c.json({ error: '任务子进程正在退出中，请稍后再试删除' }, 409);
      }
    }
    await engine.cleanupTaskResources(db.getTask(id) ?? existing);
    db.deleteTask(id);
    broadcast({ type: 'task_deleted', taskId: id });
    return c.json({ deleted: true });
  });

  const TEXT_PREVIEW_EXTS = new Set([
    '.txt', '.md', '.markdown', '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
    '.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.sh', '.bash', '.zsh',
    '.css', '.scss', '.html', '.htm', '.xml', '.svg', '.sql', '.csv', '.log', '.go',
    '.rs', '.java', '.kt', '.swift', '.c', '.cc', '.cpp', '.h', '.hpp', '.rb', '.php',
    '.dockerfile', '.gitignore',
  ]);

  const INLINE_MIME: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.m4v': 'video/mp4',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.pdf': 'application/pdf',
  };

  const IGNORED_PROJECT_DIRS = new Set([
    '.git',
    'node_modules',
    '__pycache__',
    '.next',
    '.nuxt',
    '.turbo',
    '.cache',
    '.venv',
    'venv',
    '.pytest_cache',
  ]);

  const isSensitiveFilePath = (relOrName: string): boolean => {
    const segs = relOrName.split(/[\\/]+/).filter(Boolean);
    if (segs.includes('.git')) return true;
    const base = (segs[segs.length - 1] ?? '').toLowerCase();
    if (base === '.ds_store') return true;
    if (base === '.env' || (base.startsWith('.env.') && !base.endsWith('.example') && !base.endsWith('.sample'))) {
      return true;
    }
    if (
      base.endsWith('.pem') ||
      base.endsWith('.key') ||
      base.endsWith('.p12') ||
      base.endsWith('.pfx') ||
      base.startsWith('id_rsa') ||
      base.startsWith('id_ed25519') ||
      base === '.npmrc' ||
      base === '.netrc' ||
      base === 'credentials.json'
    ) {
      return true;
    }
    return false;
  };

  const classifyFileMediaKind = (ext: string, size: number): ProjectFileMediaKind => {
    const low = ext.toLowerCase();
    if (low === '.png' || low === '.jpg' || low === '.jpeg' || low === '.webp' || low === '.gif') {
      return 'image';
    }
    if (low === '.mp4' || low === '.webm' || low === '.mov' || low === '.m4v') {
      return 'video';
    }
    if (low === '.mp3' || low === '.wav' || low === '.m4a' || low === '.ogg') {
      return 'audio';
    }
    if (low === '.md' || low === '.markdown') {
      return 'markdown';
    }
    if (TEXT_PREVIEW_EXTS.has(low) || (!low && size <= 128 * 1024)) {
      return 'text';
    }
    return 'binary';
  };

  const serveSafeLocalFile = (c: Context, realFile: string) => {
    const stat = fs.statSync(realFile);
    const ext = path.extname(realFile).toLowerCase();
    const basename = path.basename(realFile);

    // Safe JSON text/code preview for in-page modal viewing (never serves raw text/html to avoid XSS)
    if (c.req.query('preview') === 'text') {
      const isTextLike = TEXT_PREVIEW_EXTS.has(ext) || (!ext && stat.size <= 128 * 1024);
      if (!isTextLike) {
        return c.json({ error: '该文件类型暂不支持文本预览，请直接下载查看' }, 415);
      }
      const MAX_PREVIEW_BYTES = 256 * 1024;
      const fd = fs.openSync(realFile, 'r');
      try {
        const readLen = Math.min(stat.size, MAX_PREVIEW_BYTES);
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, 0);
        if (buf.includes(0)) {
          return c.json({ error: '检测到二进制文件，暂不支持文本预览' }, 415);
        }
        return c.json({
          filename: basename,
          ext: ext.replace(/^\./, ''),
          size: stat.size,
          truncated: stat.size > MAX_PREVIEW_BYTES,
          content: buf.toString('utf8'),
        });
      } finally {
        fs.closeSync(fd);
      }
    }

    const forceDownload = c.req.query('download') === '1';
    const inlineMime = INLINE_MIME[ext] ?? null;
    const contentType = inlineMime ?? 'application/octet-stream';
    const encodedName = encodeURIComponent(basename);
    const disposition = forceDownload || !inlineMime ? 'attachment' : 'inline';

    // HTTP Range support for smooth HTML5 video/audio playback & scrubbing
    const rangeHeader = !forceDownload ? c.req.header('range') : undefined;
    if (rangeHeader && stat.size > 0) {
      const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
      if (m) {
        let start = m[1] ? Number(m[1]) : 0;
        let end = m[2] ? Number(m[2]) : stat.size - 1;
        if (!m[1] && m[2]) {
          const suffix = Number(m[2]);
          start = Math.max(0, stat.size - suffix);
          end = stat.size - 1;
        }
        if (
          Number.isInteger(start) &&
          Number.isInteger(end) &&
          start >= 0 &&
          end >= start &&
          start < stat.size
        ) {
          end = Math.min(end, stat.size - 1);
          const chunkSize = end - start + 1;
          const buf = Buffer.alloc(chunkSize);
          const fd = fs.openSync(realFile, 'r');
          try {
            fs.readSync(fd, buf, 0, chunkSize, start);
          } finally {
            fs.closeSync(fd);
          }
          return new Response(buf, {
            status: 206,
            headers: {
              'Content-Type': contentType,
              'Content-Range': `bytes ${start}-${end}/${stat.size}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(chunkSize),
              'X-Content-Type-Options': 'nosniff',
              'Cache-Control': 'private, max-age=300',
              'Content-Disposition': `${disposition}; filename*=UTF-8''${encodedName}`,
            },
          });
        }
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` },
        });
      }
    }

    const data = fs.readFileSync(realFile);
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(data.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
        'Content-Disposition': `${disposition}; filename*=UTF-8''${encodedName}`,
      },
    });
  };

  const detectImageFormat = (buf: Buffer): { ext: string; mimeType: string } | null => {
    if (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return { ext: '.png', mimeType: 'image/png' };
    }
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { ext: '.jpg', mimeType: 'image/jpeg' };
    }
    if (
      buf.length >= 6 &&
      buf.subarray(0, 4).toString('ascii') === 'GIF8' &&
      (buf[4] === 0x37 || buf[4] === 0x39) &&
      buf[5] === 0x61
    ) {
      return { ext: '.gif', mimeType: 'image/gif' };
    }
    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return { ext: '.webp', mimeType: 'image/webp' };
    }
    return null;
  };

  // Safe image attachment upload (JSON base64 — complies with application/json CSRF guard, strict magic-byte check)
  app.post('/api/tasks/:id/attachments', async (c) => {
    const id = c.req.param('id');
    const task = db.getTask(id);
    if (!task) return c.json({ error: '任务不存在' }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      images?: { name?: string; dataBase64?: string }[];
    } | null;
    const rawImages = Array.isArray(body?.images) ? body.images : [];
    if (rawImages.length === 0) {
      return c.json({ error: '请至少上传 1 张图片' }, 400);
    }
    if (rawImages.length > 6) {
      return c.json({ error: '单次最多上传 6 张图片' }, 400);
    }

    const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
    let totalBytes = 0;

    const prepared: { originalName: string; buf: Buffer; ext: string; mimeType: string }[] = [];
    for (let i = 0; i < rawImages.length; i += 1) {
      const item = rawImages[i];
      if (!item || typeof item.dataBase64 !== 'string' || !item.dataBase64.trim()) {
        return c.json({ error: `第 ${i + 1} 张图片数据无效` }, 400);
      }
      let b64 = item.dataBase64.trim();
      const commaIdx = b64.indexOf(',');
      if (b64.startsWith('data:') && commaIdx !== -1) {
        b64 = b64.slice(commaIdx + 1);
      }
      // Reject excessively long base64 strings before decoding
      if (b64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 16) {
        return c.json({ error: '单张图片不能超过 10 MB' }, 413);
      }
      const buf = Buffer.from(b64, 'base64');
      if (buf.length === 0) {
        return c.json({ error: `第 ${i + 1} 张图片内容为空` }, 400);
      }
      if (buf.length > MAX_IMAGE_BYTES) {
        return c.json({ error: '单张图片不能超过 10 MB' }, 413);
      }
      totalBytes += buf.length;
      if (totalBytes > MAX_TOTAL_BYTES) {
        return c.json({ error: '单次上传图片总大小不能超过 25 MB' }, 413);
      }

      const fmt = detectImageFormat(buf);
      if (!fmt) {
        return c.json({ error: '仅支持 PNG、JPEG、WebP 或 GIF 图片文件' }, 400);
      }

      const rawName = typeof item.name === 'string' && item.name.trim() ? path.basename(item.name.trim()) : '';
      const safeName = (rawName.replace(/[\r\n\0/\\]+/g, '_').slice(0, 80) || `image-${i + 1}${fmt.ext}`);
      prepared.push({ originalName: safeName, buf, ext: fmt.ext, mimeType: fmt.mimeType });
    }

    const dir = path.join(db.dataDir, 'artifacts', id);
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    const added: TaskAttachment[] = [];

    for (const item of prepared) {
      const attId = `att-${crypto.randomBytes(6).toString('hex')}`;
      const storedName = `${attId}${item.ext}`;
      const fullPath = path.join(dir, storedName);
      fs.writeFileSync(fullPath, item.buf);
      added.push({
        id: attId,
        taskId: id,
        originalName: item.originalName,
        storedName,
        mimeType: item.mimeType,
        size: item.buf.length,
        path: fullPath,
        createdAt: now,
      });
    }

    const { task: updated } = db.updateTask(id, {
      attachments: [...task.attachments, ...added],
    });
    if (!updated) return c.json({ error: '任务不存在' }, 404);
    broadcast({ type: 'task_updated', task: updated });
    return c.json({ task: updated, added }, 201);
  });

  app.get('/api/tasks/:id/attachments/:attId', (c) => {
    const id = c.req.param('id');
    const attId = c.req.param('attId');
    const task = db.getTask(id);
    if (!task) return c.json({ error: '任务不存在' }, 404);
    const att = task.attachments.find((a) => a.id === attId);
    if (!att) return c.json({ error: '附件不存在' }, 404);

    const artifactDir = path.join(db.dataDir, 'artifacts', id);
    if (!fs.existsSync(artifactDir)) return c.json({ error: '附件目录不存在' }, 404);
    const realRoot = fs.realpathSync.native(artifactDir);
    const candidate = path.resolve(realRoot, path.basename(att.storedName));
    if (!candidate.startsWith(realRoot + path.sep)) {
      return c.json({ error: '附件路径非法' }, 403);
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      return c.json({ error: '本地附件文件不存在' }, 404);
    }
    const realFile = fs.realpathSync.native(candidate);
    if (!realFile.startsWith(realRoot + path.sep)) {
      return c.json({ error: '附件路径非法' }, 403);
    }
    return serveSafeLocalFile(c, realFile);
  });

  // Safe deliverable image, video (Range streaming), audio, and UTF-8 text preview (strict realpath containment check)
  app.get('/api/tasks/:id/deliverable-file', (c) => {
    const id = c.req.param('id');
    const idx = Number(c.req.query('index') ?? '-1');
    const task = db.getTask(id);
    if (!task) return c.json({ error: '任务不存在' }, 404);
    const files = task.deliverable?.files;
    if (!Array.isArray(files) || !Number.isInteger(idx) || idx < 0 || idx >= files.length) {
      return c.json({ error: '交付文件不存在' }, 404);
    }

    const rawEntry = files[idx];
    const allowedRoots: string[] = [path.join(db.dataDir, 'artifacts', id)];
    const proj = task.projectName ? db.getProject(task.projectName) : null;
    if (proj?.exists) allowedRoots.push(proj.path);
    if (task.worktreePath && fs.existsSync(task.worktreePath)) allowedRoots.push(task.worktreePath);

    let candidate = rawEntry;
    if (!path.isAbsolute(candidate)) {
      const base = task.worktreePath || proj?.path || path.join(db.dataDir, 'artifacts', id);
      candidate = path.resolve(base, candidate);
    }

    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      return c.json({ error: '本地文件不存在或已被移动' }, 404);
    }

    const realFile = fs.realpathSync.native(candidate);
    const isInsideAllowed = allowedRoots.some((r) => {
      if (!fs.existsSync(r)) return false;
      const realRoot = fs.realpathSync.native(r);
      return realFile.startsWith(realRoot + path.sep);
    });
    if (!isInsideAllowed) {
      return c.json({ error: '交付文件不在任务允许的目录范围内' }, 403);
    }

    return serveSafeLocalFile(c, realFile);
  });

  // --- Agents CRUD & Engine Discovery ---
  app.get('/api/agents', async (c) => {
    const coord = db.getDefaultCoordinator();
    const engines = await detectAllEngines(coord.engine === 'agy' ? coord.binaryPath : undefined);
    return c.json({ agents: db.listAgents(), engines });
  });

  app.get('/api/engines/antigravity-projects', async (c) => {
    const res = await listAntigravityDesktopProjects();
    return c.json(res);
  });

  app.get('/api/engines/models', async (c) => {
    const force = c.req.query('refresh') === '1';
    const coord = db.getDefaultCoordinator();
    const result = await getAgyModels(coord.engine === 'agy' ? coord.binaryPath : undefined, {
      forceRefresh: force,
    });
    return c.json(result);
  });

  app.post('/api/agents', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.name !== 'string' || !body.name.trim()) {
      return c.json({ error: '请填写智能体名称' }, 400);
    }
    const role = (typeof body.role === 'string' && VALID_ROLES.has(body.role as AgentRole)
      ? body.role
      : 'developer') as AgentRole;
    const engineKind = (typeof body.engine === 'string' && VALID_ENGINES.has(body.engine as EngineKind)
      ? body.engine
      : 'agy') as EngineKind;
    const permissionPolicy = (typeof body.permissionPolicy === 'string' &&
    VALID_POLICIES.has(body.permissionPolicy as PermissionPolicy)
      ? body.permissionPolicy
      : 'auto') as PermissionPolicy;
    const binaryPath = typeof body.binaryPath === 'string' ? body.binaryPath.trim() : '';

    if (binaryPath && !isAllowedEngineBinary(engineKind, binaryPath)) {
      return c.json(
        { error: `引擎「${engineKind}」的 CLI 路径仅允许指向对应的可执行文件名` },
        400,
      );
    }

    const explicitId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : undefined;
    if (explicitId && db.getAgent(explicitId)) {
      return c.json({ error: `已存在同 ID 智能体「${explicitId}」` }, 409);
    }
    let finalId = explicitId;
    if (!finalId) {
      const slugBase =
        body.name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '') || `agent-${crypto.randomBytes(3).toString('hex')}`;
      finalId = db.getAgent(slugBase)
        ? `${slugBase}-${crypto.randomBytes(2).toString('hex')}`
        : slugBase;
    }

    const agent = db.upsertAgent({
      id: finalId,
      name: body.name,
      role,
      engine: engineKind,
      binaryPath,
      model: typeof body.model === 'string' ? body.model : '',
      permissionPolicy,
      sandbox: typeof body.sandbox === 'boolean' ? body.sandbox : true,
      systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : '',
      rootDir: typeof body.rootDir === 'string' ? body.rootDir : undefined,
      isDefault: typeof body.isDefault === 'boolean' ? body.isDefault : false,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
    });
    broadcast({ type: 'agents_updated' });
    return c.json({ agent }, 201);
  });

  app.patch('/api/agents/:id', async (c) => {
    const id = c.req.param('id');
    const existing = db.getAgent(id);
    if (!existing) return c.json({ error: '智能体不存在' }, 404);

    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: '无效的 JSON 请求体' }, 400);

    const nextEngine = (typeof body.engine === 'string' && VALID_ENGINES.has(body.engine as EngineKind)
      ? body.engine
      : existing.engine) as EngineKind;
    const engineChanged = nextEngine !== existing.engine;
    const hasExplicitBinary = typeof body.binaryPath === 'string';
    let nextBinary = hasExplicitBinary ? (body.binaryPath as string).trim() : existing.binaryPath;
    // When switching engines without changing binaryPath (or still echoing old engine's path), auto-reset
    if (engineChanged && (!hasExplicitBinary || nextBinary === existing.binaryPath)) {
      nextBinary = '';
    }
    if (nextBinary && !isAllowedEngineBinary(nextEngine, nextBinary)) {
      return c.json(
        { error: `引擎「${nextEngine}」的 CLI 路径仅允许指向可信安装目录下的对应可执行文件` },
        400,
      );
    }

    const agent = db.upsertAgent({
      id,
      name: typeof body.name === 'string' && body.name.trim() ? body.name : existing.name,
      role: (typeof body.role === 'string' && VALID_ROLES.has(body.role as AgentRole)
        ? body.role
        : existing.role) as AgentRole,
      engine: nextEngine,
      binaryPath: nextBinary,
      model: typeof body.model === 'string' ? body.model : existing.model,
      permissionPolicy: (typeof body.permissionPolicy === 'string' &&
      VALID_POLICIES.has(body.permissionPolicy as PermissionPolicy)
        ? body.permissionPolicy
        : existing.permissionPolicy) as PermissionPolicy,
      sandbox: typeof body.sandbox === 'boolean' ? body.sandbox : existing.sandbox,
      systemPrompt:
        typeof body.systemPrompt === 'string' ? body.systemPrompt : existing.systemPrompt,
      rootDir: typeof body.rootDir === 'string' ? body.rootDir : existing.rootDir,
      isDefault: typeof body.isDefault === 'boolean' ? body.isDefault : existing.isDefault,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : existing.enabled,
    });
    broadcast({ type: 'agents_updated' });
    return c.json({ agent });
  });

  app.delete('/api/agents/:id', (c) => {
    try {
      const deleted = db.deleteAgent(c.req.param('id'));
      if (!deleted) return c.json({ error: '智能体不存在' }, 404);
      broadcast({ type: 'agents_updated' });
      return c.json({ deleted: true });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // --- Projects & N:M Agent Routing ---
  app.get('/api/projects', (c) => {
    return c.json({ projects: db.listProjects() });
  });

  app.post('/api/projects', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      name?: string;
      path?: string;
      createDir?: boolean;
      rootDir?: string;
      agentIds?: string[];
      useWorktree?: boolean;
      engineProjectId?: string | null;
      preferDesktop?: boolean;
      overwrite?: boolean;
      syncNotion?: boolean;
    } | null;

    if (!body?.name?.trim()) {
      return c.json({ error: '请填写项目名称' }, 400);
    }

    const agentIds = Array.isArray(body.agentIds)
      ? body.agentIds.filter((x): x is string => typeof x === 'string')
      : db.listAgents().map((a) => a.id);

    try {
      let project;
      if (body.createDir) {
        const primaryAgent = agentIds.length > 0 ? db.getAgent(agentIds[0]) : null;
        const rootBase =
          body.rootDir?.trim() ||
          primaryAgent?.rootDir.trim() ||
          db.getSettings().defaultProjectRoot;
        project = createProjectDirectory(rootBase, body.name, db, agentIds);
        if (
          typeof body.useWorktree === 'boolean' ||
          body.engineProjectId !== undefined ||
          typeof body.preferDesktop === 'boolean'
        ) {
          project = db.upsertProject(project.name, project.path, {
            useWorktree:
              typeof body.useWorktree === 'boolean' ? body.useWorktree : project.useWorktree,
            engineProjectId:
              body.engineProjectId !== undefined
                ? body.engineProjectId?.trim() || null
                : project.engineProjectId,
            preferDesktop:
              typeof body.preferDesktop === 'boolean' ? body.preferDesktop : project.preferDesktop,
            agentIds,
          });
        }
      } else {
        if (!body.path?.trim()) {
          return c.json({ error: '请提供本地目录路径或勾选新建目录' }, 400);
        }
        const slug = sanitizeProjectSlug(body.name);
        project = db.upsertProject(slug, body.path, {
          allowPathOverwrite: body.overwrite === true,
          useWorktree: typeof body.useWorktree === 'boolean' ? body.useWorktree : true,
          engineProjectId:
            typeof body.engineProjectId === 'string' && body.engineProjectId.trim()
              ? body.engineProjectId.trim()
              : null,
          preferDesktop: body.preferDesktop === true,
          agentIds,
        });
      }

      broadcast({ type: 'projects_updated' });

      let notionSync: { ok: boolean; detail: string } | undefined;
      if (body.syncNotion !== false) {
        const settings = db.getSettings();
        if (settings.notionEnabled && settings.notionToken.trim() && settings.notionDatabaseId.trim()) {
          notionSync = await notion.syncProjectOptions(
            settings,
            db.listProjects().map((p) => p.name),
          );
        }
      }
      return c.json({ project, notionSync }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '创建或绑定项目失败';
      return c.json({ error: msg }, msg.includes('已存在同名项目') ? 409 : 400);
    }
  });

  app.patch('/api/projects/:name', async (c) => {
    const name = c.req.param('name');
    const existing = db.getProject(name);
    if (!existing) return c.json({ error: '项目不存在' }, 404);

    const body = (await c.req.json().catch(() => null)) as {
      path?: string;
      useWorktree?: boolean;
      engineProjectId?: string | null;
      preferDesktop?: boolean;
      agentIds?: string[];
    } | null;
    if (!body) return c.json({ error: '无效的 JSON 请求体' }, 400);

    const updated = db.upsertProject(existing.name, body.path?.trim() || existing.path, {
      allowPathOverwrite: true,
      useWorktree:
        typeof body.useWorktree === 'boolean' ? body.useWorktree : existing.useWorktree,
      engineProjectId:
        body.engineProjectId !== undefined
          ? body.engineProjectId?.trim() || null
          : existing.engineProjectId,
      preferDesktop:
        typeof body.preferDesktop === 'boolean' ? body.preferDesktop : existing.preferDesktop,
      agentIds: Array.isArray(body.agentIds) ? body.agentIds : existing.agentIds,
    });
    broadcast({ type: 'projects_updated' });
    return c.json({ project: updated });
  });

  app.delete('/api/projects/:name', (c) => {
    const deleted = db.deleteProject(c.req.param('name'));
    if (!deleted) return c.json({ error: '项目不存在' }, 404);
    broadcast({ type: 'projects_updated' });
    return c.json({ deleted: true });
  });

  // Safe Project Directory Browser (strict realpath containment + sensitive file denylist)
  app.get('/api/projects/:name/files', (c) => {
    const name = c.req.param('name');
    const proj = db.getProject(name);
    if (!proj) return c.json({ error: '项目不存在' }, 404);
    if (!proj.exists || !fs.existsSync(proj.path)) {
      return c.json({ error: '项目本地目录不存在' }, 404);
    }

    const rawDir = (c.req.query('dir') ?? '').trim().replace(/^\/+/, '');
    const realRoot = fs.realpathSync.native(proj.path);
    const targetCandidate = rawDir ? path.resolve(realRoot, rawDir) : realRoot;
    if (targetCandidate !== realRoot && !targetCandidate.startsWith(realRoot + path.sep)) {
      return c.json({ error: '目录路径超出项目范围' }, 403);
    }
    if (!fs.existsSync(targetCandidate) || !fs.statSync(targetCandidate).isDirectory()) {
      return c.json({ error: '子目录不存在' }, 404);
    }
    const realTarget = fs.realpathSync.native(targetCandidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      return c.json({ error: '目录路径超出项目范围' }, 403);
    }

    const relCurrent = path.relative(realRoot, realTarget).split(path.sep).join('/');
    if (relCurrent && isSensitiveFilePath(relCurrent)) {
      return c.json({ error: '禁止访问敏感目录' }, 403);
    }

    const entries: ProjectFileEntry[] = [];
    for (const dirent of fs.readdirSync(realTarget, { withFileTypes: true })) {
      const entryName = dirent.name;
      if (dirent.isDirectory() && IGNORED_PROJECT_DIRS.has(entryName)) continue;
      const relPath = relCurrent ? `${relCurrent}/${entryName}` : entryName;
      if (isSensitiveFilePath(relPath)) continue;

      const fullPath = path.join(realTarget, entryName);
      let realEntry: string;
      let st: fs.Stats;
      try {
        realEntry = fs.realpathSync.native(fullPath);
        if (realEntry !== realRoot && !realEntry.startsWith(realRoot + path.sep)) continue;
        st = fs.statSync(realEntry);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        entries.push({
          name: entryName,
          relPath,
          kind: 'dir',
          size: 0,
          mtime: st.mtime.toISOString(),
          ext: '',
          mediaKind: 'binary',
        });
      } else if (st.isFile()) {
        const ext = path.extname(entryName).toLowerCase();
        entries.push({
          name: entryName,
          relPath,
          kind: 'file',
          size: st.size,
          mtime: st.mtime.toISOString(),
          ext: ext.replace(/^\./, ''),
          mediaKind: classifyFileMediaKind(ext, st.size),
        });
      }
      if (entries.length >= 500) break;
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
      if (a.kind === 'dir') return a.name.localeCompare(b.name);
      return Date.parse(b.mtime) - Date.parse(a.mtime);
    });

    return c.json({
      projectName: proj.name,
      rootPath: proj.path,
      currentDir: relCurrent,
      entries,
    });
  });

  // Safe Project File Preview & Range Streaming
  app.get('/api/projects/:name/file', (c) => {
    const name = c.req.param('name');
    const proj = db.getProject(name);
    if (!proj) return c.json({ error: '项目不存在' }, 404);
    if (!proj.exists || !fs.existsSync(proj.path)) {
      return c.json({ error: '项目本地目录不存在' }, 404);
    }

    const relPath = (c.req.query('path') ?? '').trim().replace(/^\/+/, '');
    if (!relPath) return c.json({ error: '缺少文件路径参数' }, 400);
    if (isSensitiveFilePath(relPath)) {
      return c.json({ error: '出于安全限制，不支持在线预览敏感凭据文件' }, 403);
    }

    const realRoot = fs.realpathSync.native(proj.path);
    const candidate = path.resolve(realRoot, relPath);
    if (!candidate.startsWith(realRoot + path.sep)) {
      return c.json({ error: '文件路径超出项目目录范围' }, 403);
    }
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
      return c.json({ error: '文件不存在' }, 404);
    }
    const realFile = fs.realpathSync.native(candidate);
    if (!realFile.startsWith(realRoot + path.sep)) {
      return c.json({ error: '文件路径超出项目目录范围' }, 403);
    }

    return serveSafeLocalFile(c, realFile);
  });

  // Shared strict containment resolver for project file mutations (prevents traversal, symlink escape & sensitive file writes)
  const resolveSafeProjectMutation = (
    projectName: string,
    rawRelPath: string,
    options: { allowRoot?: boolean } = {},
  ):
    | { ok: true; realRoot: string; absPath: string; relPath: string }
    | { ok: false; status: 400 | 403 | 404; error: string } => {
    const proj = db.getProject(projectName);
    if (!proj) return { ok: false, status: 404, error: '项目不存在' };
    if (!proj.exists || !fs.existsSync(proj.path)) {
      return { ok: false, status: 404, error: '项目本地目录不存在' };
    }

    const cleaned = rawRelPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned) {
      if (!options.allowRoot) return { ok: false, status: 400, error: '请填写合法的文件或目录路径' };
      const realRoot = fs.realpathSync.native(proj.path);
      return { ok: true, realRoot, absPath: realRoot, relPath: '' };
    }
    if (cleaned.includes('\0')) {
      return { ok: false, status: 400, error: '路径包含非法字符' };
    }
    if (isSensitiveFilePath(cleaned)) {
      return { ok: false, status: 403, error: '出于安全限制，不允许操作敏感凭据或 .git 目录' };
    }

    const realRoot = fs.realpathSync.native(proj.path);
    const candidate = path.resolve(realRoot, cleaned);
    if (!candidate.startsWith(realRoot + path.sep)) {
      return { ok: false, status: 403, error: '目标路径超出项目目录范围' };
    }

    // Walk up to nearest existing ancestor and verify realpath containment (defends against symlink escape)
    let ancestor = candidate;
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    try {
      const realAncestor = fs.realpathSync.native(ancestor);
      if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + path.sep)) {
        return { ok: false, status: 403, error: '目标路径指向项目目录之外的符号链接' };
      }
    } catch {
      return { ok: false, status: 403, error: '无法验证目标路径安全性' };
    }

    if (fs.existsSync(candidate)) {
      const lstat = fs.lstatSync(candidate);
      if (lstat.isSymbolicLink()) {
        return { ok: false, status: 403, error: '不支持直接修改或删除符号链接' };
      }
      const realTarget = fs.realpathSync.native(candidate);
      if (!realTarget.startsWith(realRoot + path.sep)) {
        return { ok: false, status: 403, error: '目标路径超出项目目录范围' };
      }
    }

    const relNormalized = path.relative(realRoot, candidate).split(path.sep).join('/');
    if (!relNormalized || relNormalized.startsWith('..') || isSensitiveFilePath(relNormalized)) {
      return { ok: false, status: 403, error: '目标路径不被允许' };
    }
    return { ok: true, realRoot, absPath: candidate, relPath: relNormalized };
  };

  const makeProjectEntry = (realRoot: string, absPath: string): ProjectFileEntry => {
    const st = fs.statSync(absPath);
    const relPath = path.relative(realRoot, absPath).split(path.sep).join('/');
    const entryName = path.basename(absPath);
    if (st.isDirectory()) {
      return {
        name: entryName,
        relPath,
        kind: 'dir',
        size: 0,
        mtime: st.mtime.toISOString(),
        ext: '',
        mediaKind: 'binary',
      };
    }
    const ext = path.extname(entryName).toLowerCase();
    return {
      name: entryName,
      relPath,
      kind: 'file',
      size: st.size,
      mtime: st.mtime.toISOString(),
      ext: ext.replace(/^\./, ''),
      mediaKind: classifyFileMediaKind(ext, st.size),
    };
  };

  // Create a new file or folder inside project
  app.post('/api/projects/:name/files', async (c) => {
    const projectName = c.req.param('name');
    const body = (await c.req.json().catch(() => null)) as {
      path?: string;
      kind?: 'file' | 'dir';
      content?: string;
    } | null;
    if (!body || typeof body.path !== 'string' || !body.path.trim()) {
      return c.json({ error: '请填写新建路径' }, 400);
    }
    const kind = body.kind === 'dir' ? 'dir' : 'file';
    const resolved = resolveSafeProjectMutation(projectName, body.path);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);

    if (fs.existsSync(resolved.absPath)) {
      return c.json({ error: `「${resolved.relPath}」已存在` }, 409);
    }

    const parentDir = path.dirname(resolved.absPath);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    if (kind === 'dir') {
      fs.mkdirSync(resolved.absPath, { recursive: true });
    } else {
      const content = typeof body.content === 'string' ? body.content : '';
      if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
        return c.json({ error: '文本内容不能超过 2 MB' }, 413);
      }
      fs.writeFileSync(resolved.absPath, content, 'utf8');
    }

    return c.json({ entry: makeProjectEntry(resolved.realRoot, resolved.absPath) }, 201);
  });

  // Save edited text/code/Markdown file
  app.put('/api/projects/:name/file', async (c) => {
    const projectName = c.req.param('name');
    const body = (await c.req.json().catch(() => null)) as {
      path?: string;
      content?: string;
    } | null;
    if (!body || typeof body.path !== 'string' || typeof body.content !== 'string') {
      return c.json({ error: '缺少 path 或 content 参数' }, 400);
    }
    const resolved = resolveSafeProjectMutation(projectName, body.path);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);

    if (!fs.existsSync(resolved.absPath) || !fs.statSync(resolved.absPath).isFile()) {
      return c.json({ error: '目标文件不存在' }, 404);
    }
    if (Buffer.byteLength(body.content, 'utf8') > 2 * 1024 * 1024) {
      return c.json({ error: '单次保存的文本不能超过 2 MB' }, 413);
    }

    fs.writeFileSync(resolved.absPath, body.content, 'utf8');
    const entry = makeProjectEntry(resolved.realRoot, resolved.absPath);
    return c.json({ entry });
  });

  // Rename or move a file/folder inside the same project
  app.patch('/api/projects/:name/file', async (c) => {
    const projectName = c.req.param('name');
    const body = (await c.req.json().catch(() => null)) as {
      path?: string;
      newPath?: string;
    } | null;
    if (!body || typeof body.path !== 'string' || typeof body.newPath !== 'string') {
      return c.json({ error: '缺少原路径或新路径' }, 400);
    }
    const src = resolveSafeProjectMutation(projectName, body.path);
    if (!src.ok) return c.json({ error: src.error }, src.status);
    const dst = resolveSafeProjectMutation(projectName, body.newPath);
    if (!dst.ok) return c.json({ error: dst.error }, dst.status);

    if (!fs.existsSync(src.absPath)) {
      return c.json({ error: '源文件或目录不存在' }, 404);
    }
    if (src.absPath === dst.absPath) {
      return c.json({ entry: makeProjectEntry(src.realRoot, src.absPath) });
    }
    if (fs.existsSync(dst.absPath)) {
      return c.json({ error: `目标「${dst.relPath}」已存在` }, 409);
    }
    if (dst.absPath.startsWith(src.absPath + path.sep)) {
      return c.json({ error: '不能将目录移动到其自身子目录下' }, 400);
    }

    const dstParent = path.dirname(dst.absPath);
    if (!fs.existsSync(dstParent)) fs.mkdirSync(dstParent, { recursive: true });
    fs.renameSync(src.absPath, dst.absPath);
    return c.json({ entry: makeProjectEntry(dst.realRoot, dst.absPath) });
  });

  // Delete a file or folder inside project (strictly non-root & non-sensitive)
  app.delete('/api/projects/:name/file', (c) => {
    const projectName = c.req.param('name');
    const relPath = (c.req.query('path') ?? '').trim();
    if (!relPath) return c.json({ error: '缺少要删除的路径参数' }, 400);
    const resolved = resolveSafeProjectMutation(projectName, relPath);
    if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);

    if (!fs.existsSync(resolved.absPath)) {
      return c.json({ error: '目标文件或目录不存在' }, 404);
    }
    const st = fs.statSync(resolved.absPath);
    if (st.isDirectory()) {
      fs.rmSync(resolved.absPath, { recursive: true, force: false });
    } else {
      fs.unlinkSync(resolved.absPath);
    }
    return c.json({ deleted: true, path: resolved.relPath });
  });

  // Upload 1..10 local files into a project directory (JSON base64 for CSRF guard compliance)
  app.post('/api/projects/:name/upload', async (c) => {
    const projectName = c.req.param('name');
    const body = (await c.req.json().catch(() => null)) as {
      dir?: string;
      files?: { name?: string; dataBase64?: string }[];
    } | null;
    const rawFiles = Array.isArray(body?.files) ? body.files : [];
    if (rawFiles.length === 0) return c.json({ error: '请至少选择 1 个文件上传' }, 400);
    if (rawFiles.length > 10) return c.json({ error: '单次最多上传 10 个文件' }, 400);

    const targetDirRes = resolveSafeProjectMutation(projectName, body?.dir ?? '', { allowRoot: true });
    if (!targetDirRes.ok) return c.json({ error: targetDirRes.error }, targetDirRes.status);
    if (!fs.existsSync(targetDirRes.absPath) || !fs.statSync(targetDirRes.absPath).isDirectory()) {
      return c.json({ error: '目标上传目录不存在' }, 404);
    }

    const MAX_FILE_BYTES = 10 * 1024 * 1024;
    const MAX_TOTAL_BYTES = 25 * 1024 * 1024;
    let totalBytes = 0;

    const prepared: { absPath: string; buf: Buffer }[] = [];
    for (let i = 0; i < rawFiles.length; i += 1) {
      const item = rawFiles[i];
      if (!item || typeof item.name !== 'string' || typeof item.dataBase64 !== 'string') {
        return c.json({ error: `第 ${i + 1} 个文件参数无效` }, 400);
      }
      const base = path
        .basename(item.name.trim())
        .replace(/[\r\n\0/\\]+/g, '_')
        .slice(0, 120);
      if (!base || base === '.' || base === '..') {
        return c.json({ error: `第 ${i + 1} 个文件名非法` }, 400);
      }
      let b64 = item.dataBase64.trim();
      const commaIdx = b64.indexOf(',');
      if (b64.startsWith('data:') && commaIdx !== -1) b64 = b64.slice(commaIdx + 1);
      if (b64.length > Math.ceil((MAX_FILE_BYTES * 4) / 3) + 16) {
        return c.json({ error: `文件「${base}」超过 10 MB 限制` }, 413);
      }
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > MAX_FILE_BYTES) {
        return c.json({ error: `文件「${base}」超过 10 MB 限制` }, 413);
      }
      totalBytes += buf.length;
      if (totalBytes > MAX_TOTAL_BYTES) {
        return c.json({ error: '单次上传总大小不能超过 25 MB' }, 413);
      }

      // Deduplicate colliding filenames safely (e.g. photo.png -> photo-1.png)
      const ext = path.extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      let candidateRel = targetDirRes.relPath ? `${targetDirRes.relPath}/${base}` : base;
      let attempt = 0;
      while (attempt < 50) {
        const check = resolveSafeProjectMutation(projectName, candidateRel);
        if (!check.ok) return c.json({ error: check.error }, check.status);
        if (!fs.existsSync(check.absPath) && !prepared.some((p) => p.absPath === check.absPath)) {
          prepared.push({ absPath: check.absPath, buf });
          break;
        }
        attempt += 1;
        const nextName = `${stem}-${attempt}${ext}`;
        candidateRel = targetDirRes.relPath ? `${targetDirRes.relPath}/${nextName}` : nextName;
      }
    }

    const entries: ProjectFileEntry[] = [];
    for (const item of prepared) {
      fs.writeFileSync(item.absPath, item.buf);
      entries.push(makeProjectEntry(targetDirRes.realRoot, item.absPath));
    }
    return c.json({ entries }, 201);
  });

  app.post('/api/projects/sync-notion', async (c) => {
    const settings = db.getSettings();
    const res = await notion.syncProjectOptions(
      settings,
      db.listProjects().map((p) => p.name),
    );
    return c.json(res, res.ok ? 200 : 400);
  });

  app.post('/api/system/pick-folder', async (c) => {
    try {
      const result = await openNativeFolderPicker(db.getSettings().defaultProjectRoot);
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // --- Integrations, Settings, Sources & Bots ---
  app.get('/api/integrations', (c) => {
    const settings = db.getSettings();
    return c.json({
      settings: maskSettingsForClient(settings),
      sourceCatalog: SOURCE_ADAPTER_CATALOG,
      botCatalog: BOT_ADAPTER_CATALOG,
      sourceStatus: notion.getStatus(settings),
      botStatus: slackBot.getStatus(),
    });
  });

  app.get('/api/settings', (c) => {
    return c.json({ settings: maskSettingsForClient(db.getSettings()) });
  });

  app.patch('/api/settings', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: '无效的 JSON 请求体' }, 400);

    const prev = db.getSettings();
    const patch: Partial<AppSettings> = {};

    if (typeof body.maxConcurrency === 'number' && Number.isFinite(body.maxConcurrency)) {
      patch.maxConcurrency = Math.max(1, Math.min(8, Math.floor(body.maxConcurrency)));
    }
    if (typeof body.pollIntervalSeconds === 'number' && Number.isFinite(body.pollIntervalSeconds)) {
      patch.pollIntervalSeconds = Math.max(10, Math.min(300, Math.floor(body.pollIntervalSeconds)));
    }
    if (typeof body.autoArchiveDays === 'number' && Number.isFinite(body.autoArchiveDays)) {
      patch.autoArchiveDays = Math.max(0, Math.min(365, Math.floor(body.autoArchiveDays)));
    }
    if (typeof body.defaultProjectRoot === 'string' && body.defaultProjectRoot.trim()) {
      patch.defaultProjectRoot = body.defaultProjectRoot.trim();
    }
    if (typeof body.useWorktree === 'boolean') {
      patch.useWorktree = body.useWorktree;
    }
    if (typeof body.publicBaseUrl === 'string') {
      const check = validatePublicBaseUrl(body.publicBaseUrl);
      if (!check.ok) return c.json({ error: check.error }, 400);
      patch.publicBaseUrl = body.publicBaseUrl.trim();
    }

    // Notion config (trim BEFORE checking SECRET_MASK; reject accidental concatenation with mask)
    if (typeof body.notionEnabled === 'boolean') patch.notionEnabled = body.notionEnabled;
    if (typeof body.notionToken === 'string') {
      const trimmed = body.notionToken.trim();
      if (trimmed !== SECRET_MASK) {
        if (trimmed.includes(SECRET_MASK)) {
          return c.json({ error: 'Notion Token 包含占位掩码，请清空后粘贴完整密钥' }, 400);
        }
        patch.notionToken = trimmed;
      }
    }
    if (typeof body.notionDatabaseId === 'string') {
      patch.notionDatabaseId = body.notionDatabaseId.trim();
    }
    if (typeof body.notionStatusProp === 'string' && body.notionStatusProp.trim()) {
      patch.notionStatusProp = body.notionStatusProp.trim();
    }
    if (typeof body.notionProjectProp === 'string' && body.notionProjectProp.trim()) {
      patch.notionProjectProp = body.notionProjectProp.trim();
    }
    if (typeof body.notionAgentProp === 'string' && body.notionAgentProp.trim()) {
      patch.notionAgentProp = body.notionAgentProp.trim();
    }

    // Slack Bot & Webhook config
    if (typeof body.slackBotEnabled === 'boolean') patch.slackBotEnabled = body.slackBotEnabled;
    if (typeof body.slackAppToken === 'string') {
      const trimmed = body.slackAppToken.trim();
      if (trimmed !== SECRET_MASK) {
        if (trimmed.includes(SECRET_MASK)) {
          return c.json({ error: 'Slack App Token 包含占位掩码，请清空后粘贴完整密钥' }, 400);
        }
        patch.slackAppToken = trimmed;
      }
    }
    if (typeof body.slackBotToken === 'string') {
      const trimmed = body.slackBotToken.trim();
      if (trimmed !== SECRET_MASK) {
        if (trimmed.includes(SECRET_MASK)) {
          return c.json({ error: 'Slack Bot Token 包含占位掩码，请清空后粘贴完整密钥' }, 400);
        }
        patch.slackBotToken = trimmed;
      }
    }
    if (typeof body.slackDefaultChannelId === 'string') {
      patch.slackDefaultChannelId = body.slackDefaultChannelId.trim();
    }
    if (body.slackAllowedChannels !== undefined) {
      patch.slackAllowedChannels = parseIdList(body.slackAllowedChannels);
    }
    if (body.slackAllowedUsers !== undefined) {
      patch.slackAllowedUsers = parseIdList(body.slackAllowedUsers);
    }
    if (typeof body.slackWebhookEnabled === 'boolean') {
      patch.slackWebhookEnabled = body.slackWebhookEnabled;
    }
    if (typeof body.slackWebhookUrl === 'string') {
      const trimmed = body.slackWebhookUrl.trim();
      if (trimmed !== SECRET_MASK) {
        if (trimmed.includes(SECRET_MASK)) {
          return c.json({ error: 'Slack Webhook URL 包含占位掩码，请清空后粘贴完整地址' }, 400);
        }
        const check = validateSlackWebhookUrl(trimmed);
        if (!check.ok) return c.json({ error: check.error }, 400);
        patch.slackWebhookUrl = trimmed;
      }
    }

    const updated = db.updateSettings(patch);
    broadcast({ type: 'settings_updated' });

    if (options.enableLiveIntegrations !== false) {
      const notionChanged =
        prev.notionEnabled !== updated.notionEnabled ||
        prev.notionToken !== updated.notionToken ||
        prev.notionDatabaseId !== updated.notionDatabaseId ||
        prev.pollIntervalSeconds !== updated.pollIntervalSeconds;
      if (notionChanged) {
        if (updated.notionEnabled) poller.start();
        else poller.stop();
      }

      const slackChanged =
        prev.slackBotEnabled !== updated.slackBotEnabled ||
        prev.slackAppToken !== updated.slackAppToken ||
        prev.slackBotToken !== updated.slackBotToken;
      if (slackChanged) {
        if (updated.slackBotEnabled) void slackBot.start();
        else slackBot.stop();
      }
    }

    engine.drainReadyQueue();
    return c.json({ settings: maskSettingsForClient(updated) });
  });

  app.post('/api/sources/notion/test', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<AppSettings>;
    const current = db.getSettings();
    const rawToken = typeof body.notionToken === 'string' ? body.notionToken.trim() : '';
    const candidate: AppSettings = {
      ...current,
      notionToken: rawToken && rawToken !== SECRET_MASK ? rawToken : current.notionToken,
      notionDatabaseId:
        typeof body.notionDatabaseId === 'string' && body.notionDatabaseId.trim()
          ? body.notionDatabaseId.trim()
          : current.notionDatabaseId,
      notionStatusProp:
        typeof body.notionStatusProp === 'string' && body.notionStatusProp.trim()
          ? body.notionStatusProp.trim()
          : current.notionStatusProp,
    };
    const res = await notion.testConnection(candidate);
    return c.json(res, res.ok ? 200 : 400);
  });

  app.post('/api/sources/notion/poll', async (c) => {
    const res = await poller.pollNow();
    return c.json(res, res.error ? 400 : 200);
  });

  app.post('/api/bots/slack/test', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      mode?: 'socket' | 'webhook';
      slackAppToken?: string;
      slackBotToken?: string;
      slackWebhookUrl?: string;
    };
    const settings = db.getSettings();
    if (body.mode === 'webhook') {
      const rawHook = typeof body.slackWebhookUrl === 'string' ? body.slackWebhookUrl.trim() : '';
      const candidateSettings: AppSettings = {
        ...settings,
        slackWebhookUrl:
          rawHook && rawHook !== SECRET_MASK ? rawHook : settings.slackWebhookUrl,
      };
      const res = await sendSlackWebhook(candidateSettings, {
        tag: '测试通知',
        title: 'Baton Webhook 测试',
        summary: '这是一条来自 Baton 控制台的 Slack Webhook 连通性测试消息。',
        taskUrl: settings.publicBaseUrl,
      });
      return c.json(res, res.ok ? 200 : 400);
    }
    const rawApp = typeof body.slackAppToken === 'string' ? body.slackAppToken.trim() : '';
    const rawBot = typeof body.slackBotToken === 'string' ? body.slackBotToken.trim() : '';
    const res = await slackBot.testConnection({
      slackAppToken: rawApp && rawApp !== SECRET_MASK ? rawApp : undefined,
      slackBotToken: rawBot && rawBot !== SECRET_MASK ? rawBot : undefined,
    });
    return c.json(res, res.ok ? 200 : 400);
  });

  // --- Static Frontend Serving ---
  if (webDistDir && fs.existsSync(webDistDir)) {
    const resolvedWebRoot = path.resolve(webDistDir);
    app.use('/assets/*', serveStatic({ root: resolvedWebRoot }));
    app.use('/icon.svg', serveStatic({ root: resolvedWebRoot }));
    app.use('/manifest.webmanifest', serveStatic({ root: resolvedWebRoot }));
    app.get('*', (c) => {
      const indexPath = path.join(resolvedWebRoot, 'index.html');
      if (fs.existsSync(indexPath)) {
        return c.html(fs.readFileSync(indexPath, 'utf-8'));
      }
      return c.text('Frontend bundle not found. Run `npm run build` first.', 404);
    });
  }

  return {
    app,
    engine,
    notion,
    poller,
    slackBot,
    broadcast,
    closeAllStreams,
    startServices,
    stopServices,
    getRuntimeInfo,
  };
}
