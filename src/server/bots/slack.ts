import type {
  AgentProfile,
  AppSettings,
  BotMessageRecord,
  BotStatus,
  ProjectRecord,
  Task,
} from '../../shared/types.js';
import type { NotionSourceAdapter } from '../adapters/notion.js';
import type { OrchestratorEngine } from '../coordinator.js';
import type { InboxDatabase } from '../db.js';
import { notifyViaWebhookIfEnabled } from '../notify.js';
import type { BotAdapter } from './bot.js';

const SLACK_API_BASE = 'https://slack.com/api';

type FetchLike = typeof fetch;

export interface SlackMessageEvent {
  type: string;
  event_id?: string;
  channel: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
}

export type SlackTriageResult =
  | { intent: 'ignore' }
  | { intent: 'resume_task'; taskId: string; replyText: string }
  | { intent: 'status_query' }
  | {
      intent: 'create_requirement';
      title: string;
      description: string;
      projectName: string | null;
      agentId: string | null;
    }
  | { intent: 'quick_chat'; question: string; projectName: string | null };

export function stripSlackMentions(text: string): string {
  return text.replace(/<@[A-Z0-9]+>/g, '').trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchProjectName(text: string, projects: ProjectRecord[]): string | null {
  const explicit = text.match(/(?:项目|project)[:：\s]+([a-zA-Z0-9_\u4e00-\u9fa5.-]+)/i);
  if (explicit?.[1]) {
    const candidate = explicit[1].trim();
    const existing = projects.find((p) => p.name.toLowerCase() === candidate.toLowerCase());
    return existing ? existing.name : candidate;
  }

  const bracket = text.match(/^\[([a-zA-Z0-9_\u4e00-\u9fa5.-]+)\]/);
  if (bracket?.[1]) {
    const candidate = bracket[1].trim();
    const existing = projects.find((p) => p.name.toLowerCase() === candidate.toLowerCase());
    if (existing) return existing.name;
  }

  // Sort longest first to avoid substring shadowing
  const sorted = [...projects].sort((a, b) => b.name.length - a.name.length);
  for (const p of sorted) {
    const re = new RegExp(`(?:^|[\\s\\[（(「#/:：])${escapeRegExp(p.name)}(?:$|[\\s\\]）)」/:：，,。])`, 'i');
    if (re.test(text)) return p.name;
  }
  return null;
}

function matchAgentId(text: string, agents: AgentProfile[]): string | null {
  const explicit = text.match(/(?:智能体|agent)[:：\s]+([a-zA-Z0-9_\u4e00-\u9fa5.-]+)/i);
  if (explicit?.[1]) {
    const q = explicit[1].trim().toLowerCase();
    const found = agents.find(
      (a) => a.enabled && (a.id.toLowerCase() === q || a.name.toLowerCase() === q),
    );
    if (found) return found.id;
  }
  return null;
}

/**
 * Pure smart-triage classifier for Slack messages:
 * 1. Reply in a bound task thread -> resume_task (0-second resume)
 * 2. Status inquiry -> status_query (instant reply, no Notion pollution)
 * 3. Actionable requirement -> create_requirement (creates Notion card + starts Coordinator)
 * 4. Casual question / chat -> quick_chat (answers in Slack thread, no Notion card)
 */
export function classifySlackMessage(
  rawText: string,
  boundTask: Task | null,
  projects: ProjectRecord[],
  agents: AgentProfile[],
): SlackTriageResult {
  const clean = stripSlackMentions(rawText);
  if (!clean) return { intent: 'ignore' };

  if (boundTask && boundTask.status !== 'done') {
    return {
      intent: 'resume_task',
      taskId: boundTask.id,
      replyText: clean,
    };
  }

  if (
    /^(?:状态|进度|status|runs|tasks|在跑啥|在干嘛|看下进度|查看进度|查看状态|任务列表)[？?！!。.\s]*$/i.test(
      clean,
    ) ||
    /(?:现在|目前|当前).{0,6}(?:在跑啥|有什么任务|进度|状态)/.test(clean)
  ) {
    return { intent: 'status_query' };
  }

  const projectName = matchProjectName(clean, projects);
  const agentId = matchAgentId(clean, agents);

  const explicitPrefixMatch = clean.match(
    /^(?:\/req|\/task|\/todo|需求|新建需求|提个需求|建个需求)[:：\s]+([\s\S]+)$/i,
  );
  const actionPattern =
    /(?:帮我|请帮我|麻烦|需要你|给我|实现|修复|修改|重构|新增|添加|开发|生成|写一个|写个|做一个|做个|优化|排查|加上|去掉|改成|迁移|接入|升级|\bfix\b|\bbuild\b|\bimplement\b|\bcreate\b|\badd\b|\brefactor\b)/i;

  if (explicitPrefixMatch || actionPattern.test(clean)) {
    const body = (explicitPrefixMatch?.[1] ?? clean).trim();
    const firstLine = body.split(/\r?\n/)[0]?.trim() || body;
    const title = firstLine.length > 72 ? `${firstLine.slice(0, 72)}…` : firstLine;
    return {
      intent: 'create_requirement',
      title,
      description: body,
      projectName,
      agentId,
    };
  }

  return {
    intent: 'quick_chat',
    question: clean,
    projectName,
  };
}

export function isAuthorizedSlackEvent(
  settings: AppSettings,
  event: Pick<SlackMessageEvent, 'user' | 'channel' | 'channel_type'>,
): { allowed: true } | { allowed: false; reason: 'channel' | 'user' | 'user_empty' } {
  // 1. Check channel allowlist FIRST so we NEVER speak inside a disallowed channel
  const isDm = event.channel_type === 'im' || event.channel.startsWith('D');
  const allowedChannels = settings.slackAllowedChannels.map((c) => c.trim()).filter(Boolean);
  if (!isDm && allowedChannels.length > 0 && !allowedChannels.includes(event.channel)) {
    return { allowed: false, reason: 'channel' };
  }

  // 2. Fail-closed user allowlist (explicitly requires user IDs or '*' wildcard)
  const allowedUsers = settings.slackAllowedUsers.map((u) => u.trim()).filter(Boolean);
  if (allowedUsers.length === 0) {
    return { allowed: false, reason: 'user_empty' };
  }
  if (!allowedUsers.includes('*') && (!event.user || !allowedUsers.includes(event.user))) {
    return { allowed: false, reason: 'user' };
  }

  return { allowed: true };
}

export class SlackSocketBot implements BotAdapter {
  public readonly kind = 'slack' as const;
  private readonly db: InboxDatabase;
  private readonly engine: OrchestratorEngine;
  private readonly notion: NotionSourceAdapter;
  private readonly fetchFn: FetchLike;
  private readonly onStatusChanged?: () => void;
  private readonly onTaskUpdated?: (task: Task) => void;
  private readonly onBotMessage?: (msg: BotMessageRecord) => void;

  private ws: WebSocket | null = null;
  private shouldRun = false;
  private connectionGen = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private connected = false;
  private botUserId: string | null = null;
  private botName: string | null = null;
  private lastEventAt: string | null = null;
  private lastError: string | null = null;
  private readonly seenEvents = new Set<string>();

  constructor(
    db: InboxDatabase,
    engine: OrchestratorEngine,
    notion: NotionSourceAdapter,
    options: {
      fetchFn?: FetchLike;
      onStatusChanged?: () => void;
      onTaskUpdated?: (task: Task) => void;
      onBotMessage?: (msg: BotMessageRecord) => void;
    } = {},
  ) {
    this.db = db;
    this.engine = engine;
    this.notion = notion;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.onStatusChanged = options.onStatusChanged;
    this.onTaskUpdated = options.onTaskUpdated;
    this.onBotMessage = options.onBotMessage;
  }

  private recordBotMessage(
    event: SlackMessageEvent,
    threadTs: string,
    intent: BotMessageRecord['intent'],
    botReply: string,
    taskId: string | null = null,
  ): void {
    if (this.db.isClosed) return;
    try {
      const saved = this.db.addBotMessage({
        botKind: 'slack',
        channelId: event.channel,
        userId: event.user || 'unknown',
        threadTs,
        intent,
        userText: stripSlackMentions(event.text || ''),
        botReply,
        taskId,
      });
      this.onBotMessage?.(saved);
    } catch {
      // Non-fatal observability log error
    }
  }

  getStatus(): BotStatus {
    const s = this.db.getSettings();
    return {
      kind: 'slack',
      enabled: s.slackBotEnabled,
      configured: Boolean(s.slackAppToken.trim() && s.slackBotToken.trim()),
      connected: this.connected,
      botUserId: this.botUserId,
      botName: this.botName,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
    };
  }

  private async slackApi<T extends { ok?: boolean; error?: string }>(
    token: string,
    method: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const res = await this.fetchFn(`${SLACK_API_BASE}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token.trim()}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: body ? JSON.stringify(body) : '{}',
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as T;
    if (!res.ok || !data.ok) {
      throw new Error(`Slack ${method} 失败：${data.error || `HTTP ${res.status}`}`);
    }
    return data;
  }

  async testConnection(draft?: {
    slackAppToken?: string;
    slackBotToken?: string;
  }): Promise<{
    ok: boolean;
    detail: string;
    botUserId?: string;
    botName?: string;
  }> {
    const settings = this.db.getSettings();
    const botToken = (draft?.slackBotToken || settings.slackBotToken).trim();
    const appToken = (draft?.slackAppToken || settings.slackAppToken).trim();
    if (!botToken) return { ok: false, detail: '请填写 Slack Bot Token（xoxb-...）。' };
    if (!appToken) return { ok: false, detail: '请填写 Slack App-Level Token（xapp-...，需含 connections:write）。' };

    try {
      const auth = await this.slackApi<{
        ok: boolean;
        user_id?: string;
        user?: string;
        team?: string;
      }>(botToken, 'auth.test');
      await this.slackApi<{ ok: boolean; url?: string }>(appToken, 'apps.connections.open');
      return {
        ok: true,
        botUserId: auth.user_id,
        botName: auth.user,
        detail: `连接验证成功：@${auth.user || 'bot'}（工作区：${auth.team || 'Slack'}），Socket Mode 就绪`,
      };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async start(): Promise<void> {
    this.stop();
    const settings = this.db.getSettings();
    if (!settings.slackBotEnabled || !settings.slackAppToken.trim() || !settings.slackBotToken.trim()) {
      this.connected = false;
      this.lastError = null;
      this.onStatusChanged?.();
      return;
    }

    this.shouldRun = true;
    this.reconnectAttempt = 0;
    const gen = ++this.connectionGen;
    await this.connectSocket(gen);
  }

  stop(): void {
    this.shouldRun = false;
    this.connectionGen += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.close();
      } catch {
        // Ignore
      }
    }
    this.connected = false;
    this.onStatusChanged?.();
  }

  private scheduleReconnect(gen: number): void {
    if (!this.shouldRun || gen !== this.connectionGen || this.reconnectTimer) return;
    const delayMs = Math.min(30_000, 2000 * 2 ** Math.min(this.reconnectAttempt, 4));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldRun && gen === this.connectionGen) {
        void this.connectSocket(gen);
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private async connectSocket(gen: number): Promise<void> {
    if (!this.shouldRun || gen !== this.connectionGen || this.db.isClosed) return;
    const settings = this.db.getSettings();
    const botToken = settings.slackBotToken.trim();
    const appToken = settings.slackAppToken.trim();
    if (!settings.slackBotEnabled || !botToken || !appToken) return;

    try {
      const auth = await this.slackApi<{ ok: boolean; user_id?: string; user?: string }>(
        botToken,
        'auth.test',
      );
      if (!this.shouldRun || gen !== this.connectionGen || this.db.isClosed) return;
      this.botUserId = auth.user_id ?? null;
      this.botName = auth.user ?? null;

      const conn = await this.slackApi<{ ok: boolean; url?: string }>(
        appToken,
        'apps.connections.open',
      );
      if (!conn.url) throw new Error('apps.connections.open 未返回 WebSocket URL');
      if (!this.shouldRun || gen !== this.connectionGen || this.db.isClosed) return;

      // Close any previous socket before assigning the new generation socket
      if (this.ws) {
        try {
          this.ws.close();
        } catch {
          // Ignore
        }
      }

      const ws = new WebSocket(conn.url);
      this.ws = ws;

      ws.addEventListener('message', (msgEvent) => {
        if (this.ws !== ws || gen !== this.connectionGen) return;
        const raw = typeof msgEvent.data === 'string' ? msgEvent.data : String(msgEvent.data);
        void this.handleEnvelope(raw, ws, gen).catch((err) => {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.onStatusChanged?.();
        });
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws || gen !== this.connectionGen) return;
        this.ws = null;
        this.connected = false;
        this.onStatusChanged?.();
        this.scheduleReconnect(gen);
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws || gen !== this.connectionGen) return;
        this.lastError = 'Slack Socket Mode 连接中断，正在重试…';
        this.connected = false;
        this.onStatusChanged?.();
      });
    } catch (err) {
      if (!this.shouldRun || gen !== this.connectionGen) return;
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      this.onStatusChanged?.();
      this.scheduleReconnect(gen);
    }
  }

  private async handleEnvelope(raw: string, ws: WebSocket, gen: number): Promise<void> {
    if (this.ws !== ws || gen !== this.connectionGen || this.db.isClosed) return;
    let envelope: {
      envelope_id?: string;
      type?: string;
      payload?: { event_id?: string; event?: SlackMessageEvent };
    };
    try {
      envelope = JSON.parse(raw) as typeof envelope;
    } catch {
      return;
    }

    if (envelope.envelope_id && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      } catch {
        // Ignore send error on closing socket
      }
    }

    if (envelope.type === 'hello') {
      this.connected = true;
      this.lastError = null;
      this.reconnectAttempt = 0;
      this.onStatusChanged?.();
      return;
    }

    if (envelope.type === 'disconnect') {
      try {
        ws.close();
      } catch {
        // Ignore
      }
      return;
    }

    if (envelope.type === 'events_api' && envelope.payload?.event) {
      const ev: SlackMessageEvent = {
        ...envelope.payload.event,
        event_id: envelope.payload.event_id ?? envelope.payload.event.event_id,
      };
      try {
        await this.handleIncomingEvent(ev);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.onStatusChanged?.();
      }
    }
  }

  private async postSlackMessage(
    channel: string,
    text: string,
    threadTs?: string | null,
  ): Promise<{ channel: string; ts: string } | null> {
    const settings = this.db.getSettings();
    const token = settings.slackBotToken.trim();
    if (!token || !channel) return null;
    try {
      const res = await this.slackApi<{ ok: boolean; channel?: string; ts?: string }>(
        token,
        'chat.postMessage',
        {
          channel,
          text,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          unfurl_links: false,
        },
      );
      return {
        channel: res.channel || channel,
        ts: res.ts || threadTs || '',
      };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  /**
   * Public entry point (also directly callable in automated tests without opening a live WS).
   */
  async handleIncomingEvent(event: SlackMessageEvent): Promise<{
    handled: boolean;
    intent?: SlackTriageResult['intent'] | 'unauthorized';
    reply?: string;
    taskId?: string;
  }> {
    if (event.type !== 'message' && event.type !== 'app_mention') {
      return { handled: false };
    }
    // Ignore bot/system messages to avoid self-reply loops
    if (
      event.bot_id ||
      (event.subtype && event.subtype !== 'file_share') ||
      (this.botUserId && event.user === this.botUserId)
    ) {
      return { handled: false };
    }

    if (this.db.isClosed) return { handled: false };
    const settings = this.db.getSettings();
    const threadTs = event.thread_ts || event.ts;
    const isDm = event.channel_type === 'im' || event.channel.startsWith('D');
    const boundTask = event.thread_ts
      ? this.db.getTaskByBotThread(event.channel, event.thread_ts)
      : null;

    // In public/private channels, only respond if mentioned OR replying in a non-done bound task thread
    const isMentioned =
      event.type === 'app_mention' ||
      Boolean(this.botUserId && event.text?.includes(`<@${this.botUserId}>`));
    const isActiveBoundReply = Boolean(boundTask && boundTask.status !== 'done');
    if (!isDm && !isMentioned && !isActiveBoundReply) {
      return { handled: false };
    }

    // Deduplicate AFTER trigger filtering so ignored `message` events never poison subsequent `app_mention`
    const dedupeKey = `${event.channel}:${event.ts}`;
    if (this.seenEvents.has(dedupeKey)) {
      return { handled: false };
    }
    this.seenEvents.add(dedupeKey);
    if (this.seenEvents.size > 500) {
      const first = this.seenEvents.values().next().value;
      if (first) this.seenEvents.delete(first);
    }

    // Enforce channel & fail-closed user allowlist
    const auth = isAuthorizedSlackEvent(settings, event);
    if (!auth.allowed) {
      if (auth.reason === 'channel') {
        return { handled: false, intent: 'unauthorized' };
      }
      const denyMsg =
        auth.reason === 'user_empty'
          ? `尚未配置 Slack 允许用户白名单，已拦截本次指令。请在控制台「集成与 Bot」填入你的 User ID（\`${event.user || 'unknown'}\`），或填 \`*\` 放行工作区全员。`
          : `抱歉，当前账号（\`${event.user || 'unknown'}\`）不在 Baton 白名单内，已拦截本次指令。`;
      await this.postSlackMessage(event.channel, denyMsg, threadTs);
      this.recordBotMessage(event, threadTs, 'unauthorized', denyMsg, null);
      return { handled: true, intent: 'unauthorized', reply: denyMsg };
    }

    this.lastEventAt = new Date().toISOString();
    const triage = classifySlackMessage(
      event.text || '',
      boundTask,
      this.db.listProjects(),
      this.db.listAgents(),
    );

    if (triage.intent === 'ignore') return { handled: false, intent: 'ignore' };

    if (triage.intent === 'status_query') {
      const tasks = this.db.listTasks();
      const running = tasks.filter((t) => t.status === 'running');
      const needInput = tasks.filter((t) => t.status === 'need_input');
      const review = tasks.filter((t) => t.status === 'review');
      const lines = [
        `*Baton 运行快照*`,
        `• 执行中：${running.length} ｜ 待拍板：${needInput.length} ｜ 待验收：${review.length}`,
      ];
      if (running.length > 0) {
        lines.push('', '*当前执行中：*');
        for (const t of running.slice(0, 5)) {
          lines.push(`- ${t.projectName ? `[${t.projectName}] ` : ''}${t.title}`);
        }
      }
      if (needInput.length > 0) {
        lines.push('', '*待你拍板：*');
        for (const t of needInput.slice(0, 5)) {
          lines.push(
            `- ${t.projectName ? `[${t.projectName}] ` : ''}${t.title}${t.sourceUrl ? ` (<${t.sourceUrl}|Notion>)` : ''}`,
          );
        }
      }
      const reply = lines.join('\n');
      await this.postSlackMessage(event.channel, reply, threadTs);
      this.recordBotMessage(event, threadTs, 'status_query', reply, null);
      return { handled: true, intent: 'status_query', reply };
    }

    if (triage.intent === 'resume_task') {
      const res = this.engine.startTask(triage.taskId, triage.replyText);
      const reply = res.started
        ? `收到你的回复，已立即续跑任务「${res.task.title}」（Run #${res.runId}）。`
        : `暂时无法续跑：${res.reason}`;
      await this.postSlackMessage(event.channel, reply, threadTs);
      this.recordBotMessage(event, threadTs, 'resume_task', reply, triage.taskId);
      return { handled: true, intent: 'resume_task', reply, taskId: triage.taskId };
    }

    if (triage.intent === 'create_requirement') {
      const agent = triage.agentId ? this.db.getAgent(triage.agentId) : null;
      let sourceKind: Task['sourceKind'] = 'slack';
      let sourceId: string | null = null;
      let sourceUrl: string | null = null;

      if (settings.notionEnabled && settings.notionToken.trim() && settings.notionDatabaseId.trim()) {
        try {
          const created = await this.notion.createTask(settings, {
            title: triage.title,
            description: triage.description,
            projectName: triage.projectName,
            agentName: agent?.name ?? null,
            status: 'ready',
          });
          if (created) {
            sourceKind = 'notion';
            sourceId = created.sourceId;
            sourceUrl = created.sourceUrl;
          }
        } catch {
          // Fall back to local/slack record if Notion is temporarily unavailable
        }
      }

      const { task } = this.db.findOrCreateSourceTask({
        title: triage.title,
        description: triage.description,
        status: 'ready',
        projectName: triage.projectName,
        coordinatorAgentId: triage.agentId,
        sourceKind,
        sourceId,
        sourceUrl,
        botChannelId: event.channel,
        botThreadTs: threadTs,
      });
      this.onTaskUpdated?.(task);

      const runRes = this.engine.isRunning(task.id)
        ? { started: true as const, task, runId: task.activeRunId || '' }
        : this.engine.startTask(task.id);
      const replyLines = [
        `已识别为需求并派单：*${task.title}*`,
        `• 项目：${task.projectName || '自动判断'} ｜ 状态：${runRes.started ? '已加锁启动' : '排队中'}`,
        sourceUrl ? `• Notion 卡片：<${sourceUrl}|点击打开>` : '',
        '后续待拍板或待验收时我会直接在本线程通知你，直接回复本线程即可 0 秒续跑。',
      ].filter(Boolean);
      const reply = replyLines.join('\n');
      await this.postSlackMessage(event.channel, reply, threadTs);
      this.recordBotMessage(event, threadTs, 'create_requirement', reply, task.id);
      return { handled: true, intent: 'create_requirement', reply, taskId: task.id };
    }

    // quick_chat: answer directly in Slack thread without polluting Notion (still logged in bot_messages!)
    try {
      const answer = await this.engine.answerQuickChat(triage.question, triage.projectName);
      await this.postSlackMessage(event.channel, answer, threadTs);
      this.recordBotMessage(event, threadTs, 'quick_chat', answer, null);
      return { handled: true, intent: 'quick_chat', reply: answer };
    } catch (err) {
      const errMsg = `快速问答暂时不可用：${err instanceof Error ? err.message : String(err)}`;
      await this.postSlackMessage(event.channel, errMsg, threadTs);
      this.recordBotMessage(event, threadTs, 'quick_chat', errMsg, null);
      return { handled: true, intent: 'quick_chat', reply: errMsg };
    }
  }

  async notifyTask(
    task: Task,
    eventType: 'need_input' | 'review' | 'blocked',
    summary: string,
  ): Promise<void> {
    const settings = this.db.getSettings();
    const tag = eventType === 'need_input' ? '待拍板' : eventType === 'review' ? '待验收' : '阻塞';
    const targetChannel = task.botChannelId || settings.slackDefaultChannelId.trim();

    if (settings.slackBotEnabled && settings.slackBotToken.trim() && targetChannel) {
      const link =
        task.sourceUrl ||
        `${settings.publicBaseUrl.replace(/\/+$/, '')}/?task=${encodeURIComponent(task.id)}`;
      const lines: string[] = [
        `*[${tag}]* ${task.projectName ? `[${task.projectName}] ` : ''}${task.title}`,
        `> ${summary.slice(0, 400).replace(/\n+/g, ' ')}`,
      ];

      if (eventType === 'need_input' && task.questions && task.questions.length > 0) {
        lines.push('');
        task.questions.forEach((q, idx) => {
          lines.push(`*${idx + 1}. ${q.prompt}*`);
          q.options.forEach((opt, oi) => {
            const letter = String.fromCharCode(65 + oi);
            lines.push(`  • ${letter}) ${opt.label}${opt.recommended ? ' ★推荐' : ''}`);
          });
        });
        lines.push('', '直接在本线程回复你的选择（例如 `1A 2A`）即可 0 秒继续执行。');
      } else if (eventType === 'review') {
        lines.push('如需返工或补充要求，直接回复本线程即可继续；满意请在 Notion 移至 Done。');
      }

      lines.push(`<${link}|${task.sourceUrl ? '在 Notion 查看' : '在控制台查看'}>`);

      const posted = await this.postSlackMessage(
        targetChannel,
        lines.join('\n'),
        task.botThreadTs,
      );
      if (posted && !task.botThreadTs && posted.ts) {
        this.db.updateTask(task.id, {
          botChannelId: posted.channel,
          botThreadTs: posted.ts,
        });
      }
      return;
    }

    await notifyViaWebhookIfEnabled(settings, task, tag, summary);
  }
}
