import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import type {
  AgentDispatchPlan,
  AgentProfile,
  AgentQuestion,
  AgentStructuredOutcome,
  EngineAvailability,
  EngineKind,
  TaskAttachment,
} from '../../shared/types.js';
import { detectAntigravityApp, runAntigravityAppTurn } from './antigravity-app.js';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 256 * 1024;

const ENGINE_BINARY_ALLOWLIST: Record<EngineKind, Set<string>> = {
  agy: new Set(['agy', 'agy.exe']),
  'antigravity-app': new Set(),
  claude: new Set(['claude', 'claude.exe']),
  codex: new Set(['codex', 'codex.exe']),
  mock: new Set(['mock']),
};

export const OUTCOME_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['outcome', 'summary'],
  properties: {
    outcome: { type: 'string', enum: ['need_input', 'dispatch', 'review', 'blocked'] },
    summary: { type: 'string' },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'prompt', 'options'],
        properties: {
          id: { type: 'string' },
          prompt: { type: 'string' },
          multiSelect: { type: 'boolean' },
          options: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'label'],
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                recommended: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
    plan: { type: 'array', items: { type: 'string' } },
    dispatch: {
      type: 'object',
      additionalProperties: false,
      required: ['mode', 'steps'],
      properties: {
        mode: { type: 'string', enum: ['serial', 'parallel'] },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['agentId', 'objective'],
            properties: {
              agentId: { type: 'string' },
              objective: { type: 'string' },
              constraints: { type: 'string' },
            },
          },
        },
      },
    },
    files: { type: 'array', items: { type: 'string' } },
    verification: { type: 'string' },
    nextHint: { type: 'string' },
  },
};

function expandHomeBin(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('~/') || trimmed === '~') {
    return path.join(os.homedir(), trimmed.slice(1));
  }
  return trimmed;
}

function isTrustedBinaryDirectory(resolvedPath: string): boolean {
  const home = os.homedir();
  const trustedPrefixes = [
    '/usr/local/bin/',
    '/opt/homebrew/bin/',
    '/usr/bin/',
    '/opt/',
    '/Applications/',
    path.join(home, '.local', 'bin') + path.sep,
    path.join(home, '.npm-global', 'bin') + path.sep,
    path.join(home, '.volta', 'bin') + path.sep,
    path.join(home, '.nvm') + path.sep,
    path.join(home, '.cargo', 'bin') + path.sep,
    path.join(home, '.bun', 'bin') + path.sep,
  ];
  return trustedPrefixes.some((prefix) => resolvedPath.startsWith(prefix));
}

function isTrustedRealTarget(realPath: string): boolean {
  const home = os.homedir();
  const prefixes = [
    '/usr/local/lib/node_modules/',
    '/opt/homebrew/lib/node_modules/',
    '/opt/homebrew/Cellar/',
    '/opt/',
    '/Applications/',
    path.join(home, '.npm-global', 'lib', 'node_modules') + path.sep,
    path.join(home, '.local', 'share', 'claude') + path.sep,
    path.join(home, '.local', 'share', 'antigravity') + path.sep,
    path.join(home, '.local', 'bin') + path.sep,
    path.join(home, '.volta', 'bin') + path.sep,
    path.join(home, '.nvm') + path.sep,
    path.join(home, '.bun') + path.sep,
  ];
  return prefixes.some((p) => realPath.startsWith(p));
}

export function isAllowedEngineBinary(engine: EngineKind, binPath: string): boolean {
  const trimmed = binPath.trim();
  if (!trimmed) return true; // Empty means auto-detect default
  const allow = ENGINE_BINARY_ALLOWLIST[engine];
  if (!allow) return false;

  // Allow bare command name resolved from PATH (e.g. "agy", "claude", "codex")
  if (!trimmed.includes('/') && !trimmed.includes('\\')) {
    return allow.has(trimmed.toLowerCase());
  }

  const expanded = path.resolve(expandHomeBin(trimmed));
  if (!allow.has(path.basename(expanded).toLowerCase())) return false;
  if (!isTrustedBinaryDirectory(expanded)) return false;

  // If the file exists on disk, verify symlink target is either an allowed engine binary or a trusted package/shim
  try {
    if (fs.existsSync(expanded)) {
      const real = fs.realpathSync.native(expanded);
      const realBase = path.basename(real).toLowerCase();
      const trustedTarget = isTrustedRealTarget(real) || isTrustedBinaryDirectory(real);
      const isAllowedShim =
        allow.has(realBase) ||
        (trustedTarget &&
          (realBase.endsWith('.js') ||
            realBase.endsWith('.cjs') ||
            realBase.endsWith('.mjs') ||
            realBase === 'volta-shim' ||
            /^[0-9]+\.[0-9]+/.test(realBase)));
      if (!isAllowedShim) {
        return false;
      }
    }
  } catch {
    return false;
  }

  return true;
}

function sanitizeQuestions(raw: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned: AgentQuestion[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, unknown>;
    const prompt = typeof q.prompt === 'string' ? q.prompt.trim() : '';
    if (!prompt || !Array.isArray(q.options)) continue;
    const options = q.options
      .map((opt, idx) => {
        if (!opt || typeof opt !== 'object') return null;
        const o = opt as Record<string, unknown>;
        const label = typeof o.label === 'string' ? o.label.trim() : '';
        if (!label) return null;
        const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : `opt_${idx + 1}`;
        return {
          id,
          label,
          recommended: o.recommended === true ? true : undefined,
        };
      })
      .filter((o): o is NonNullable<typeof o> => o !== null);
    if (options.length === 0) continue;
    const id = typeof q.id === 'string' && q.id.trim() ? q.id.trim() : `q_${i + 1}`;
    cleaned.push({
      id,
      prompt,
      multiSelect: q.multiSelect === true ? true : undefined,
      options,
    });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeDispatch(raw: unknown): AgentDispatchPlan | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const d = raw as Record<string, unknown>;
  if (!Array.isArray(d.steps)) return undefined;
  const mode = d.mode === 'parallel' ? 'parallel' : 'serial';
  const steps = d.steps
    .map((s) => {
      if (!s || typeof s !== 'object') return null;
      const obj = s as Record<string, unknown>;
      const agentId = typeof obj.agentId === 'string' ? obj.agentId.trim() : '';
      const objective = typeof obj.objective === 'string' ? obj.objective.trim() : '';
      if (!agentId || !objective) return null;
      return {
        agentId,
        objective,
        constraints: typeof obj.constraints === 'string' && obj.constraints.trim() ? obj.constraints.trim() : undefined,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .slice(0, 6);
  if (steps.length === 0) return undefined;
  return { mode, steps };
}

export function parseStructuredOutcome(
  rawText: string,
  options: { allowPlainTextReview?: boolean } = {},
): AgentStructuredOutcome {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { outcome: 'blocked', summary: '智能体未返回任何内容，请查看运行日志。' };
  }

  const candidates: string[] = [trimmed];
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) candidates.unshift(m[1].trim());
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand) as Record<string, unknown>;
      const statusStr = typeof parsed.status === 'string' ? parsed.status.toUpperCase() : '';
      if (parsed.is_error === true || statusStr === 'ERROR' || statusStr === 'FAILED') {
        const errMsg =
          (typeof parsed.error === 'string' && parsed.error.trim()) ||
          (typeof parsed.result === 'string' && parsed.result.trim()) ||
          (typeof parsed.response === 'string' && parsed.response.trim()) ||
          '智能体返回错误状态，请检查 CLI 登录态或日志。';
        return { outcome: 'blocked', summary: errMsg };
      }

      let inner: Record<string, unknown> | AgentStructuredOutcome | null = null;
      if (parsed.structured_output && typeof parsed.structured_output === 'object') {
        inner = parsed.structured_output as Record<string, unknown>;
      } else if (typeof parsed.result === 'string') {
        inner = parseStructuredOutcome(parsed.result, options);
      } else if (parsed.result && typeof parsed.result === 'object') {
        inner = parsed.result as Record<string, unknown>;
      } else if (typeof parsed.response === 'string') {
        inner = parseStructuredOutcome(parsed.response, options);
      } else if (parsed.response && typeof parsed.response === 'object') {
        inner = parsed.response as Record<string, unknown>;
      } else {
        inner = parsed;
      }

      if (
        inner &&
        typeof inner === 'object' &&
        'outcome' in inner &&
        ['need_input', 'dispatch', 'review', 'blocked'].includes(String(inner.outcome))
      ) {
        const obj = inner as unknown as AgentStructuredOutcome;
        return {
          outcome: obj.outcome,
          summary: String(obj.summary || '').trim() || '执行完成',
          questions: sanitizeQuestions(obj.questions),
          plan: Array.isArray(obj.plan) ? obj.plan.map(String) : undefined,
          dispatch: sanitizeDispatch(obj.dispatch),
          files: Array.isArray(obj.files) ? obj.files.map(String) : undefined,
          verification: obj.verification ? String(obj.verification) : undefined,
          nextHint: obj.nextHint ? String(obj.nextHint) : undefined,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  if (options.allowPlainTextReview) {
    return { outcome: 'review', summary: trimmed };
  }
  return {
    outcome: 'blocked',
    summary: `未能解析结构化结果，原始输出摘要：${trimmed.slice(0, 400)}`,
  };
}

export function extractStreamLine(line: string): {
  conversationId?: string;
  displayText?: string;
  finalResultText?: string;
  isError?: boolean;
} {
  const clean = line.trim();
  if (!clean) return {};
  try {
    const obj = JSON.parse(clean) as Record<string, unknown>;
    const convId =
      typeof obj.conversation_id === 'string'
        ? obj.conversation_id
        : typeof obj.session_id === 'string'
          ? obj.session_id
          : typeof obj.conversationId === 'string'
            ? obj.conversationId
            : undefined;
    const statusStr = typeof obj.status === 'string' ? obj.status.toUpperCase() : '';
    const isError =
      obj.is_error === true ||
      obj.type === 'error' ||
      statusStr === 'ERROR' ||
      statusStr === 'FAILED';

    if (obj.structured_output && typeof obj.structured_output === 'object') {
      return {
        conversationId: convId,
        finalResultText: JSON.stringify(obj.structured_output),
        isError,
      };
    }
    if (typeof obj.result === 'string') {
      return { conversationId: convId, finalResultText: obj.result, isError };
    }
    if (obj.result && typeof obj.result === 'object') {
      return { conversationId: convId, finalResultText: JSON.stringify(obj.result), isError };
    }
    if (typeof obj.response === 'string') {
      return { conversationId: convId, finalResultText: obj.response, isError };
    }
    if (typeof obj.outcome === 'string' && typeof obj.summary === 'string') {
      return { conversationId: convId, finalResultText: clean, isError };
    }
    if (typeof obj.delta === 'string') return { conversationId: convId, displayText: obj.delta, isError };
    if (typeof obj.text === 'string') return { conversationId: convId, displayText: obj.text, isError };
    if (typeof obj.message === 'string') return { conversationId: convId, displayText: obj.message, isError };
    return { conversationId: convId, isError };
  } catch {
    return { displayText: clean };
  }
}

export interface EngineTurnContext {
  agent: AgentProfile;
  prompt: string;
  taskTitle?: string;
  taskDescription?: string;
  workDir: string;
  sessionId?: string | null;
  projectName?: string | null;
  engineProjectId?: string | null;
  isCoordinator: boolean;
  availableSpecialists?: AgentProfile[];
  forceDirect?: boolean;
  hasPriorQuestions?: boolean;
  userReply?: string;
  attachments?: TaskAttachment[];
  signal: AbortSignal;
  onChildSpawned?: (child: ChildProcess) => void;
  onLog: (text: string, stream?: 'stdout' | 'stderr' | 'status') => void;
}

export interface EngineTurnResult {
  outcome: AgentStructuredOutcome;
  sessionId?: string;
}

const probeCache = new Map<string, { at: number; result: EngineAvailability }>();

export async function detectEngineBinary(
  engine: EngineKind,
  preferredBinary?: string,
): Promise<EngineAvailability> {
  if (engine === 'antigravity-app') {
    return detectAntigravityApp();
  }
  if (engine === 'mock') {
    return {
      engine: 'mock',
      label: 'Mock 演示引擎',
      available: true,
      binaryPath: 'mock',
      version: 'built-in',
    };
  }

  const key = `${engine}:${preferredBinary?.trim() || ''}`;
  const cached = probeCache.get(key);
  if (cached && Date.now() - cached.at < 30_000) {
    return cached.result;
  }

  const labels: Record<Exclude<EngineKind, 'mock' | 'antigravity-app'>, string> = {
    agy: 'Antigravity CLI (agy)',
    claude: 'Claude Code CLI',
    codex: 'OpenAI Codex CLI',
  };

  const candidates = [
    preferredBinary && isAllowedEngineBinary(engine, preferredBinary)
      ? expandHomeBin(preferredBinary)
      : null,
    engine === 'agy' ? path.join(os.homedir(), '.local', 'bin', 'agy') : null,
    engine === 'claude' ? path.join(os.homedir(), '.local', 'bin', 'claude') : null,
    engine === 'codex' ? path.join(os.homedir(), '.local', 'bin', 'codex') : null,
    `/usr/local/bin/${engine}`,
    `/opt/homebrew/bin/${engine}`,
    engine,
  ].filter((x): x is string => Boolean(x));

  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ['--version'], {
        encoding: 'utf-8',
        timeout: 2500,
      });
      const result: EngineAvailability = {
        engine,
        label: labels[engine],
        available: true,
        binaryPath: bin,
        version: stdout.trim().split('\n')[0] || 'installed',
      };
      probeCache.set(key, { at: Date.now(), result });
      return result;
    } catch {
      // Try next candidate
    }
  }

  const result: EngineAvailability = {
    engine,
    label: labels[engine],
    available: false,
    binaryPath: null,
    version: null,
  };
  probeCache.set(key, { at: Date.now(), result });
  return result;
}

export async function detectAllEngines(agyPreferred?: string): Promise<EngineAvailability[]> {
  return Promise.all([
    detectEngineBinary('agy', agyPreferred),
    detectEngineBinary('antigravity-app'),
    detectEngineBinary('claude'),
    detectEngineBinary('codex'),
    detectEngineBinary('mock'),
  ]);
}

function runCliProcess(
  bin: string,
  args: string[],
  ctx: EngineTurnContext,
): Promise<EngineTurnResult> {
  return new Promise((resolve, reject) => {
    if (ctx.signal.aborted) {
      reject(new Error('已取消执行'));
      return;
    }

    const child = spawn(bin, args, {
      cwd: ctx.workDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    ctx.onChildSpawned?.(child);

    let killTimer: NodeJS.Timeout | null = null;
    const onAbort = () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Already exited
        }
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Already exited
            }
          }
        }, 2500);
        killTimer.unref?.();
      }
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const cleanupSignal = () => {
      ctx.signal.removeEventListener('abort', onAbort);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBuf = '';
    let rawStdout = '';
    let rawStderr = '';
    let detectedSessionId: string | undefined;
    let finalResultText: string | undefined;
    let sawErrorEvent = false;

    const appendBounded = (buf: string, addition: string) => {
      const next = buf + addition;
      return next.length > MAX_OUTPUT_BYTES ? next.slice(-MAX_OUTPUT_BYTES) : next;
    };

    child.stdout.on('data', (chunk: Buffer) => {
      const str = stdoutDecoder.write(chunk);
      rawStdout = appendBounded(rawStdout, str);
      stdoutBuf += str;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const parsed = extractStreamLine(line);
        if (parsed.conversationId) detectedSessionId = parsed.conversationId;
        if (parsed.isError) sawErrorEvent = true;
        if (parsed.finalResultText) finalResultText = parsed.finalResultText;
        if (parsed.displayText) ctx.onLog(parsed.displayText, 'stdout');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const str = stderrDecoder.write(chunk);
      rawStderr = appendBounded(rawStderr, str);
      const cleaned = str.trim();
      if (cleaned) ctx.onLog(cleaned, 'stderr');
    });

    child.on('error', (err) => {
      cleanupSignal();
      reject(new Error(`启动 ${ctx.agent.engine} CLI 失败：${err.message}`));
    });

    child.on('close', (code) => {
      cleanupSignal();
      const tail = stdoutBuf + stdoutDecoder.end();
      rawStderr = appendBounded(rawStderr, stderrDecoder.end());
      if (tail.trim()) {
        const parsed = extractStreamLine(tail);
        if (parsed.conversationId) detectedSessionId = parsed.conversationId;
        if (parsed.isError) sawErrorEvent = true;
        if (parsed.finalResultText) finalResultText = parsed.finalResultText;
      }

      if (ctx.signal.aborted) {
        reject(new Error('已取消执行'));
        return;
      }

      if (code !== 0 || sawErrorEvent) {
        const detail =
          finalResultText?.trim() ||
          rawStderr.trim().slice(-400) ||
          `${ctx.agent.engine} 异常退出（exit code ${code}）`;
        resolve({
          outcome: { outcome: 'blocked', summary: detail },
          sessionId: detectedSessionId,
        });
        return;
      }

      const outcome = parseStructuredOutcome(finalResultText ?? rawStdout, {
        allowPlainTextReview: true,
      });
      resolve({ outcome, sessionId: detectedSessionId });
    });
  });
}

async function runMockTurn(ctx: EngineTurnContext): Promise<EngineTurnResult> {
  const wait = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (ctx.signal.aborted) {
        reject(new Error('已取消'));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error('已取消'));
      };
      const timer = setTimeout(() => {
        ctx.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    });

  ctx.onLog(`[${ctx.agent.name}] 正在检查上下文（${ctx.workDir}）…`);
  await wait(160);
  const sessionId = ctx.sessionId || `mock-sess-${ctx.agent.id}-${Date.now().toString(36)}`;

  // Specialist turn inside Coordinator dispatch
  if (!ctx.isCoordinator) {
    ctx.onLog(`[${ctx.agent.name}] 正在执行子任务…`);
    await wait(180);
    return {
      sessionId,
      outcome: {
        outcome: 'review',
        summary: `「${ctx.agent.name}」已完成子任务并验证通过。`,
        files: ctx.projectName ? [`${ctx.projectName}/src/${ctx.agent.role}.ts`] : ['result.md'],
        verification: `${ctx.agent.name} 自检通过`,
      },
    };
  }

  // Coordinator synthesis after receiving specialist results
  if (ctx.prompt.includes('【子智能体执行汇总】')) {
    ctx.onLog(`[${ctx.agent.name}] 正在汇总所有子智能体产物与验证结果…`);
    await wait(140);
    return {
      sessionId,
      outcome: {
        outcome: 'review',
        summary: `主控调度官已协调子智能体完成全部步骤并验收通过。`,
        verification: '主控汇总：全部子任务均通过校验。',
        nextHint: '请在 Notion 卡片审阅交付结果，满意直接移至 Done。',
      },
    };
  }

  // Coordinator dispatch trigger when specialists exist & prompt asks for multi-step dev+test
  const specialists = (ctx.availableSpecialists ?? []).filter((a) => a.id !== ctx.agent.id);
  const wantsMultiAgent =
    specialists.length >= 2 &&
    (ctx.prompt.includes('多智能体') ||
      ctx.prompt.includes('开发并测试') ||
      ctx.prompt.includes('dispatch'));
  if (wantsMultiAgent && (ctx.forceDirect || ctx.userReply || ctx.hasPriorQuestions)) {
    const dev = specialists.find((s) => s.role === 'developer') ?? specialists[0];
    const qa = specialists.find((s) => s.role === 'reviewer' || s.role === 'tester') ?? specialists[1];
    ctx.onLog(`[${ctx.agent.name}] 拆解为串行子任务：${dev.name} → ${qa.name}`);
    await wait(120);
    return {
      sessionId,
      outcome: {
        outcome: 'dispatch',
        summary: `已拆分给「${dev.name}」实现并交由「${qa.name}」独立测试审查。`,
        dispatch: {
          mode: 'serial',
          steps: [
            { agentId: dev.id, objective: '完成核心实现并确保构建通过' },
            { agentId: qa.id, objective: '独立运行测试并审查变更质量' },
          ],
        },
      },
    };
  }

  // Standard interactive confirmation unless direct mode or already confirmed
  if (!ctx.forceDirect && !ctx.userReply && !ctx.hasPriorQuestions) {
    ctx.onLog(`[${ctx.agent.name}] 发现 2 处边界取舍，正在整理选择题…`);
    await wait(160);
    return {
      sessionId,
      outcome: {
        outcome: 'need_input',
        summary: '已核查上下文，请在下方确认 2 个关键选项后继续执行。',
        questions: [
          {
            id: 'scope',
            prompt: '实现范围按哪一档推进？',
            options: [
              { id: 'mvp', label: '最小可用闭环（可控、先跑通主链路）', recommended: true },
              { id: 'full', label: '完整覆盖所有边界与扩展配置' },
            ],
          },
          {
            id: 'verify',
            prompt: '验收标准优先关注什么？',
            options: [
              { id: 'tests', label: '补齐核心自动化测试并通过构建', recommended: true },
              { id: 'review', label: '额外派审查智能体做独立把关' },
            ],
          },
        ],
        plan: ['先按确认项完成实现', '运行自动化测试与静态检查', '整理摘要回写 Notion，绝不自动 git push'],
      },
    };
  }

  ctx.onLog(`[${ctx.agent.name}] 正在完成实现与验收整理…`);
  await wait(180);
  return {
    sessionId,
    outcome: {
      outcome: 'review',
      summary: `已完成需求（Mock 引擎）${ctx.userReply ? `，已按确认「${ctx.userReply}」落地` : ''}。`,
      files: ctx.projectName ? [`${ctx.projectName}/src/index.ts`] : ['summary.md'],
      verification: 'Mock 引擎验证通过。',
    },
  };
}

export async function executeAgentTurn(ctx: EngineTurnContext): Promise<EngineTurnResult> {
  if (ctx.agent.engine === 'mock') {
    return runMockTurn(ctx);
  }
  if (ctx.agent.engine === 'antigravity-app') {
    return runAntigravityAppTurn(ctx);
  }

  const probe = await detectEngineBinary(ctx.agent.engine, ctx.agent.binaryPath);
  if (ctx.signal.aborted) throw new Error('已取消执行');
  if (!probe.available || !probe.binaryPath) {
    throw new Error(
      `未检测到可用的 ${probe.label}（可在「智能体」页检查路径或临时切换 Mock 引擎验证流程）。`,
    );
  }

  const bin = probe.binaryPath;

  if (ctx.agent.engine === 'agy') {
    const agyMode = ctx.agent.permissionPolicy === 'request-review' ? 'accept-edits' : 'auto';
    const args: string[] = [
      '-p',
      ctx.prompt,
      '--output-format',
      'stream-json',
      '--json-schema',
      JSON.stringify(OUTCOME_JSON_SCHEMA),
      '--mode',
      agyMode,
    ];
    if (ctx.agent.permissionPolicy === 'yolo') {
      args.push('--dangerously-skip-permissions');
    } else if (ctx.agent.sandbox) {
      args.push('--sandbox');
    }
    if (ctx.agent.model.trim()) {
      args.push('--model', ctx.agent.model.trim());
    }
    if (ctx.sessionId) {
      args.push('--conversation', ctx.sessionId);
    }
    ctx.onLog(
      `[${ctx.agent.name}] 启动 agy（cwd: ${ctx.workDir}，policy: ${ctx.agent.permissionPolicy}${ctx.agent.model ? `, model: ${ctx.agent.model}` : ''}）…`,
    );
    return runCliProcess(bin, args, ctx);
  }

  const inlineSchemaPrompt = `${ctx.prompt}\n\n请务必以如下 JSON 格式结束回答（放在 \`\`\`json 代码块中）：\n{"outcome":"need_input"|"dispatch"|"review"|"blocked","summary":"简明中文总结","questions":[{"id":"q1","prompt":"问题","options":[{"id":"a","label":"选项A","recommended":true}]}],"dispatch":{"mode":"serial"|"parallel","steps":[{"agentId":"子智能体ID","objective":"明确子目标"}]},"files":["变更文件"],"verification":"验证结果"}`;

  if (ctx.agent.engine === 'claude') {
    const args: string[] = ['-p', inlineSchemaPrompt, '--output-format', 'stream-json', '--verbose'];
    if (ctx.agent.permissionPolicy === 'yolo') {
      args.push('--dangerously-skip-permissions');
    } else if (ctx.agent.permissionPolicy === 'auto') {
      args.push('--permission-mode', 'acceptEdits');
    }
    if (ctx.agent.model.trim()) args.push('--model', ctx.agent.model.trim());
    if (ctx.sessionId) args.push('--resume', ctx.sessionId);
    ctx.onLog(`[${ctx.agent.name}] 启动 Claude Code CLI（cwd: ${ctx.workDir}）…`);
    return runCliProcess(bin, args, ctx);
  }

  // codex CLI adapter
  const args: string[] = ['exec', inlineSchemaPrompt];
  if (ctx.agent.permissionPolicy === 'yolo') {
    args.push('--dangerously-bypass-approvals-and-sandbox');
  } else if (ctx.agent.sandbox) {
    args.push('--sandbox', 'workspace-write');
  }
  if (ctx.agent.model.trim()) args.push('--model', ctx.agent.model.trim());
  ctx.onLog(`[${ctx.agent.name}] 启动 Codex CLI（cwd: ${ctx.workDir}）…`);
  return runCliProcess(bin, args, ctx);
}
