import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AntigravityDesktopProject,
  EngineAvailability,
  TaskDeliverable,
} from '../../shared/types.js';
import type { EngineTurnContext, EngineTurnResult } from './index.js';

interface ConversationServiceEnv {
  address?: string;
  csrfToken?: string;
}

export interface AntigravityTranscriptInfo {
  lastReply: string | null;
  startedAtMs: number | null;
  pendingSubagents: number;
  lastSubagentCreatedAtMs: number | null;
  mentionedFiles: string[];
}

interface ConversationRecord {
  id: string;
  metadata?: {
    projectId?: string;
    createTime?: string;
  };
  annotations?: {
    title?: string;
    archived?: boolean;
  };
  state?: {
    summary?: string;
    runState?: 'RUN_STATE_IDLE' | 'RUN_STATE_RUNNING' | 'RUN_STATE_CANCELLING' | string;
    updateTime?: string;
  };
}

function readEnv(override?: ConversationServiceEnv): { address: string; csrfToken: string } | null {
  const address = (override?.address ?? process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const csrfToken = (override?.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!address || !csrfToken) return null;
  return { address, csrfToken };
}

async function callConversationService<T>(
  method: 'CreateConversation' | 'ListConversations' | 'GetConversation' | 'UpdateConversation',
  body: Record<string, unknown>,
  options: { fetchFn?: typeof fetch; env?: ConversationServiceEnv; timeoutMs?: number } = {},
): Promise<T> {
  const cfg = readEnv(options.env);
  if (!cfg) {
    throw new Error(
      '当前服务未连接到 Antigravity 桌面客户端（缺少 ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN 环境变量）。',
    );
  }
  const fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  const res = await fetchFn(
    `http://${cfg.address}/product.v1.ConversationService/${method}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': cfg.csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    },
  );
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { message: text.slice(0, 240) };
    }
  }
  if (!res.ok) {
    const msg =
      (typeof parsed.message === 'string' && parsed.message) ||
      `ConversationService/${method} HTTP ${res.status}`;
    throw new Error(msg);
  }
  return parsed as T;
}

let cachedDesktopProbe: { at: number; result: EngineAvailability } | null = null;

export async function detectAntigravityApp(
  options: { fetchFn?: typeof fetch; env?: ConversationServiceEnv; bypassCache?: boolean } = {},
): Promise<EngineAvailability> {
  if (!options.bypassCache && cachedDesktopProbe && Date.now() - cachedDesktopProbe.at < 30_000) {
    return cachedDesktopProbe.result;
  }
  const cfg = readEnv(options.env);
  if (!cfg) {
    const result: EngineAvailability = {
      engine: 'antigravity-app',
      label: '反重力桌面客户端',
      available: false,
      binaryPath: null,
      version: null,
    };
    if (!options.bypassCache) cachedDesktopProbe = { at: Date.now(), result };
    return result;
  }

  try {
    await callConversationService<{ conversations?: ConversationRecord[] }>(
      'ListConversations',
      { pageSize: 1, includeArchived: false },
      { fetchFn: options.fetchFn, env: options.env, timeoutMs: 2500 },
    );
    const result: EngineAvailability = {
      engine: 'antigravity-app',
      label: '反重力桌面客户端',
      available: true,
      binaryPath: `http://${cfg.address}`,
      version: 'connected',
    };
    if (!options.bypassCache) cachedDesktopProbe = { at: Date.now(), result };
    return result;
  } catch {
    const result: EngineAvailability = {
      engine: 'antigravity-app',
      label: '反重力桌面客户端',
      available: false,
      binaryPath: null,
      version: null,
    };
    if (!options.bypassCache) cachedDesktopProbe = { at: Date.now(), result };
    return result;
  }
}

export async function listAntigravityDesktopProjects(
  options: { fetchFn?: typeof fetch; env?: ConversationServiceEnv } = {},
): Promise<{ available: boolean; projects: AntigravityDesktopProject[]; error?: string }> {
  if (!readEnv(options.env)) {
    return {
      available: false,
      projects: [],
      error: '当前实例未检测到反重力客户端会话服务（需在 Antigravity 内启动或传入 LS 环境变量）。',
    };
  }
  try {
    const grouped = new Map<
      string,
      {
        activeCount: number;
        archivedCount: number;
        activeTitles: string[];
        fallbackTitles: string[];
        latestMs: number;
        latestIso?: string;
      }
    >();

    let pageToken: string | undefined;
    let pages = 0;
    const seenTokens = new Set<string>();

    do {
      const reqBody: Record<string, unknown> = { pageSize: 100, includeArchived: true };
      if (pageToken) reqBody.pageToken = pageToken;
      const res = await callConversationService<{
        conversations?: ConversationRecord[];
        nextPageToken?: string;
      }>('ListConversations', reqBody, options);
      pages += 1;

      for (const conv of res.conversations ?? []) {
        const pid = conv.metadata?.projectId?.trim();
        if (!pid || pid === 'outside-of-project') continue;

        let entry = grouped.get(pid);
        if (!entry) {
          entry = {
            activeCount: 0,
            archivedCount: 0,
            activeTitles: [],
            fallbackTitles: [],
            latestMs: 0,
          };
          grouped.set(pid, entry);
        }

        const isArchived = conv.annotations?.archived === true;
        if (isArchived) entry.archivedCount += 1;
        else entry.activeCount += 1;

        const tsStr = conv.state?.updateTime || conv.metadata?.createTime;
        const tsMs = tsStr ? Date.parse(tsStr) : 0;
        if (!Number.isNaN(tsMs) && tsMs > entry.latestMs) {
          entry.latestMs = tsMs;
          entry.latestIso = tsStr;
        }

        const rawTitle = (conv.annotations?.title || conv.state?.summary || '').trim();
        if (rawTitle) {
          const clean = rawTitle.slice(0, 42);
          const isNoopCron = /无待办/.test(clean);
          if (!isArchived && !isNoopCron && entry.activeTitles.length < 4 && !entry.activeTitles.includes(clean)) {
            entry.activeTitles.push(clean);
          } else if (entry.fallbackTitles.length < 4 && !entry.fallbackTitles.includes(clean)) {
            entry.fallbackTitles.push(clean);
          }
        }
      }

      const nextToken = typeof res.nextPageToken === 'string' && res.nextPageToken.trim()
        ? res.nextPageToken.trim()
        : undefined;
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;
    } while (pages < 20);

    const projects: AntigravityDesktopProject[] = [...grouped.entries()]
      .sort((a, b) => {
        const aHasActive = a[1].activeCount > 0 ? 1 : 0;
        const bHasActive = b[1].activeCount > 0 ? 1 : 0;
        if (aHasActive !== bHasActive) return bHasActive - aHasActive;
        return b[1].latestMs - a[1].latestMs || b[1].activeCount - a[1].activeCount;
      })
      .map(([projectId, info]) => {
        const mergedTitles = [...info.activeTitles];
        for (const fb of info.fallbackTitles) {
          if (mergedTitles.length >= 3) break;
          if (!mergedTitles.includes(fb)) mergedTitles.push(fb);
        }
        return {
          projectId,
          conversationCount: info.activeCount,
          archivedCount: info.archivedCount,
          sampleTitles: mergedTitles.slice(0, 3),
          latestUpdateTime: info.latestIso,
        };
      });
    return { available: true, projects };
  } catch (err) {
    return {
      available: false,
      projects: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function formatStamp(): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .format(new Date())
      .replace(/\//g, '-');
  } catch {
    return '';
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('已取消执行'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('已取消执行'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function getAntigravityBrainDir(overrideDir?: string): string {
  const raw = overrideDir ?? process.env.ANTIGRAVITY_BRAIN_DIR ?? '';
  if (raw.trim()) return path.resolve(raw.trim());
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

function isSafeConversationId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{6,128}$/.test(id);
}

function resolveContainedFile(candidate: string, workDir: string): string | null {
  if (!workDir || !candidate) return null;
  try {
    const resolvedRoot = fs.realpathSync(workDir);
    const full = path.isAbsolute(candidate) ? candidate : path.resolve(workDir, candidate);
    if (!fs.existsSync(full)) return null;
    const real = fs.realpathSync(full);
    if (real !== resolvedRoot && !real.startsWith(resolvedRoot + path.sep)) return null;
    if (!fs.statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

function extractMentionedWorkspaceFiles(
  text: string,
  workDir: string | null,
  sinceMs: number | null,
): string[] {
  if (!text || !workDir) return [];
  const rawPaths = new Set<string>();

  // Match file:///abs/path links (including URL-encoded characters)
  for (const m of text.matchAll(/file:\/\/(\/[^\s)\]`"'<>]+)/g)) {
    try {
      rawPaths.add(decodeURIComponent(m[1]));
    } catch {
      rawPaths.add(m[1]);
    }
  }
  // Match absolute POSIX paths in prose/code spans
  for (const m of text.matchAll(/(?:^|[\s`(["'])(\/(?:Users|home|var|tmp|opt|Volumes)\/[^\s`)\]"'<>，。；：、]+)/g)) {
    rawPaths.add(m[1].replace(/[.,;:]+$/, ''));
  }

  const verified: { file: string; mtime: number }[] = [];
  const seen = new Set<string>();
  for (const candidate of rawPaths) {
    const real = resolveContainedFile(candidate, workDir);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    try {
      const st = fs.statSync(real);
      if (sinceMs !== null && st.mtimeMs < sinceMs - 5_000) continue;
      verified.push({ file: real, mtime: st.mtimeMs });
    } catch {
      // ignore stat errors
    }
  }
  return verified.sort((a, b) => b.mtime - a.mtime).map((v) => v.file);
}

function lookupFullTranscriptContent(fullLogPath: string, stepIndex: number): string | null {
  if (!fs.existsSync(fullLogPath)) return null;
  try {
    const raw = fs.readFileSync(fullLogPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { step_index?: number; content?: unknown };
        if (entry.step_index === stepIndex && typeof entry.content === 'string' && entry.content.trim()) {
          return entry.content.trim();
        }
      } catch {
        // skip malformed line
      }
    }
  } catch {
    // ignore read error
  }
  return null;
}

/**
 * Reads an Antigravity Desktop conversation's documented local transcript
 * (`<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`)
 * to extract the actual final Markdown reply, subagent status, and touched workspace files.
 */
export function readAntigravityTranscript(
  conversationId: string,
  workDir: string | null = null,
  options: { brainDir?: string } = {},
): AntigravityTranscriptInfo | null {
  const cleanId = conversationId.trim();
  if (!isSafeConversationId(cleanId)) return null;

  const logsDir = path.join(getAntigravityBrainDir(options.brainDir), cleanId, '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  if (!fs.existsSync(compactPath)) return null;

  let raw = '';
  try {
    raw = fs.readFileSync(compactPath, 'utf8');
  } catch {
    return null;
  }

  let startedAtMs: number | null = null;
  let lastReply: string | null = null;
  let lastReplyStep: number | null = null;
  let lastReplyTruncated = false;
  const pendingSubagentIds = new Set<string>();
  let lastSubagentCreatedAtMs: number | null = null;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: {
      step_index?: number;
      source?: string;
      type?: string;
      created_at?: string;
      content?: unknown;
      truncated_fields?: unknown;
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const entryMs =
      typeof entry.created_at === 'string' && !Number.isNaN(Date.parse(entry.created_at))
        ? Date.parse(entry.created_at)
        : null;
    if (startedAtMs === null && entryMs !== null) {
      startedAtMs = entryMs;
    }

    const text = typeof entry.content === 'string' ? entry.content : '';

    // Track in-flight subagents spawned by invoke_subagent so polling doesn't stop prematurely
    if (entry.type === 'GENERIC' && text.includes('Created the following subagent:')) {
      const m = text.match(/"conversationId"\s*:\s*"([^"]+)"/);
      if (m?.[1]) {
        pendingSubagentIds.add(m[1]);
        if (entryMs !== null) lastSubagentCreatedAtMs = entryMs;
      }
    }
    if (entry.type === 'SYSTEM_MESSAGE' && text) {
      const m = text.match(/\bsender=([^\s\]]+)/);
      if (m?.[1]) {
        pendingSubagentIds.delete(m[1]);
      }
    }

    if (entry.type === 'PLANNER_RESPONSE' && text.trim()) {
      lastReply = text.trim();
      lastReplyStep = typeof entry.step_index === 'number' ? entry.step_index : null;
      lastReplyTruncated =
        Array.isArray(entry.truncated_fields) &&
        entry.truncated_fields.includes('content');
    }
  }

  if (lastReplyTruncated && lastReplyStep !== null) {
    const full = lookupFullTranscriptContent(fullPath, lastReplyStep);
    if (full) lastReply = full;
  }

  const mentionedFiles = lastReply
    ? extractMentionedWorkspaceFiles(lastReply, workDir, startedAtMs)
    : [];

  return {
    lastReply,
    startedAtMs,
    pendingSubagents: pendingSubagentIds.size,
    lastSubagentCreatedAtMs,
    mentionedFiles,
  };
}

export function isDesktopPlaceholderSummary(summary: string | null | undefined): boolean {
  const s = (summary ?? '').trim();
  if (!s) return false;
  return (
    s.startsWith('反重力桌面客户端已完成执行（对话') ||
    s.startsWith('已在反重力客户端创建原生对话')
  );
}

/**
 * Hydrates a legacy placeholder deliverable from the documented local Antigravity transcript
 * so previously completed desktop runs immediately display their actual Markdown reply & files.
 */
export function hydrateDesktopDeliverable(
  conversationId: string | null,
  deliverable: TaskDeliverable | null,
  workDir: string | null,
  options: { brainDir?: string } = {},
): TaskDeliverable | null {
  if (!conversationId || !deliverable) return null;
  if (!isDesktopPlaceholderSummary(deliverable.summary)) return null;

  const info = readAntigravityTranscript(conversationId, workDir, options);
  if (!info?.lastReply) return null;

  const mergedFiles = Array.from(
    new Set([...(deliverable.files ?? []), ...info.mentionedFiles]),
  );
  return {
    ...deliverable,
    summary: info.lastReply,
    files: mergedFiles.length > 0 ? mergedFiles : deliverable.files,
  };
}

function scanRecentlyModifiedFiles(dir: string, sinceMs: number): string[] {
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => {
        const full = path.join(dir, e.name);
        try {
          const st = fs.statSync(full);
          return st.mtimeMs >= sinceMs - 1500 ? { full, mtime: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((x): x is { full: string; mtime: number } => x !== null)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 10)
      .map((x) => x.full);
  } catch {
    return [];
  }
}

export async function runAntigravityAppTurn(
  ctx: EngineTurnContext,
  options: {
    fetchFn?: typeof fetch;
    env?: ConversationServiceEnv;
    pollIntervalMs?: number;
    maxWaitMs?: number;
    brainDir?: string;
  } = {},
): Promise<EngineTurnResult> {
  const startedAtMs = Date.now();
  const stamp = formatStamp();
  const rawTitle = (ctx.taskTitle || 'Baton 需求').trim();
  const convTitle = `${stamp ? `${stamp} · ` : ''}${ctx.projectName ? `[${ctx.projectName}] ` : ''}${rawTitle}`.slice(
    0,
    90,
  );

  // Clean natural human prompt (no raw JSON schema noise since user reads/continues it natively inside Antigravity Desktop App!)
  const attachmentLines =
    ctx.attachments && ctx.attachments.length > 0
      ? `用户附带的参考图片（本地路径，请使用文件读取工具直接查看分析）：\n${ctx.attachments
          .map((a) => `- ${a.originalName} (${a.mimeType}): ${a.path}`)
          .join('\n')}`
      : '';

  const naturalPrompt = [
    `需求标题：${rawTitle}`,
    ctx.taskDescription ? `需求说明：\n${ctx.taskDescription}` : '',
    attachmentLines,
    ctx.userReply ? `用户补充回复：\n${ctx.userReply}` : '',
    `目标工作目录：${ctx.workDir}`,
    '安全红线：严禁执行 git push、强推分支或删除无关文件；完成后用简明中文总结结果、变更文件与验证情况。',
  ]
    .filter(Boolean)
    .join('\n\n');

  const reqBody: Record<string, unknown> = {
    title: convTitle,
    tags: ['baton', ...(ctx.projectName ? [ctx.projectName] : [])],
    prompt: [{ text: naturalPrompt }],
  };
  if (ctx.engineProjectId?.trim()) {
    reqBody.projectId = ctx.engineProjectId.trim();
  }
  if (ctx.agent.model.trim()) {
    reqBody.model = ctx.agent.model.trim();
  }

  ctx.onLog(
    `[反重力桌面] 正在向桌面客户端创建原生对话「${convTitle}」${ctx.engineProjectId ? `（项目 ${ctx.engineProjectId.slice(0, 8)}…）` : ''}…`,
  );

  const created = await callConversationService<
    ConversationRecord & { conversation?: ConversationRecord }
  >(
    'CreateConversation',
    reqBody,
    { fetchFn: options.fetchFn, env: options.env },
  );
  const conv = created.conversation ?? (created.id ? created : undefined);
  if (!conv?.id) {
    throw new Error('Antigravity 客户端未返回新对话 ID');
  }

  ctx.onLog(
    `[反重力桌面] 原生对话已创建（ID: ${conv.id}），已出现在反重力客户端左侧栏，正在追踪运行状态…`,
  );

  const pollMs = options.pollIntervalMs ?? 2500;
  const maxWaitMs = options.maxWaitMs ?? 20 * 60 * 1000;
  const deadline = Date.now() + maxWaitMs;
  let lastSummary = conv.state?.summary || '';
  let sawRunning = conv.state?.runState === 'RUN_STATE_RUNNING';

  // Wait briefly before first poll so CreateConversation's initial prompt transitions into RUNNING
  await sleepWithAbort(Math.min(pollMs, 1500), ctx.signal);

  while (Date.now() < deadline) {
    if (ctx.signal.aborted) throw new Error('已取消执行');
    try {
      // GetConversation returns a top-level Conversation object (not wrapped in { conversation })
      const stateRes = await callConversationService<
        ConversationRecord & { conversation?: ConversationRecord }
      >(
        'GetConversation',
        { conversationId: conv.id },
        { fetchFn: options.fetchFn, env: options.env, timeoutMs: 8000 },
      );
      const latest = stateRes.conversation ?? (stateRes.id ? stateRes : undefined);
      const runState = latest?.state?.runState;
      if (latest?.state?.summary) lastSummary = latest.state.summary;

      if (runState === 'RUN_STATE_RUNNING') {
        sawRunning = true;
      } else if (runState === 'RUN_STATE_IDLE' || runState === 'RUN_STATE_CANCELLING') {
        if (sawRunning || Date.now() - startedAtMs >= pollMs * 2) {
          const transcript = readAntigravityTranscript(conv.id, ctx.workDir, {
            brainDir: options.brainDir,
          });
          // Do not exit prematurely if the desktop conversation is paused awaiting a subagent (e.g. image-generator)
          const subagentAgeMs =
            transcript?.lastSubagentCreatedAtMs != null
              ? Date.now() - transcript.lastSubagentCreatedAtMs
              : Infinity;
          if (
            runState === 'RUN_STATE_IDLE' &&
            transcript &&
            transcript.pendingSubagents > 0 &&
            subagentAgeMs < 120_000
          ) {
            await sleepWithAbort(pollMs, ctx.signal);
            continue;
          }

          const touchedFiles = Array.from(
            new Set([
              ...scanRecentlyModifiedFiles(ctx.workDir, startedAtMs),
              ...(transcript?.mentionedFiles ?? []),
            ]),
          );
          const fallbackSummary = lastSummary
            ? `反重力桌面客户端已完成执行（对话「${convTitle}」）。请在反重力客户端左侧栏直接点开查看完整过程或继续追问。`
            : `反重力桌面客户端已完成执行（对话「${convTitle}」），请在客户端左侧栏点开查看详情。`;
          const finalSummary = transcript?.lastReply || fallbackSummary;
          return {
            sessionId: conv.id,
            outcome: {
              outcome: 'review',
              summary: finalSummary,
              files: touchedFiles.length > 0 ? touchedFiles : undefined,
              nextHint: '也可以直接在反重力桌面客户端左侧栏点开该对话继续交互。',
            },
          };
        }
      }
    } catch {
      // Transient poll failure; keep waiting until deadline
    }
    await sleepWithAbort(pollMs, ctx.signal);
  }

  const partialTranscript = readAntigravityTranscript(conv.id, ctx.workDir, {
    brainDir: options.brainDir,
  });
  return {
    sessionId: conv.id,
    outcome: {
      outcome: 'review',
      summary:
        partialTranscript?.lastReply ||
        `已在反重力客户端创建原生对话「${convTitle}」（ID: ${conv.id}），任务仍在客户端后台推进，请直接在反重力客户端左侧项目栏点开查看实时进度。`,
      files:
        partialTranscript && partialTranscript.mentionedFiles.length > 0
          ? partialTranscript.mentionedFiles
          : undefined,
    },
  };
}
