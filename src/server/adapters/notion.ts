import type { AppSettings, SourceStatus, Task, TaskStatus } from '../../shared/types.js';
import type { InboxDatabase } from '../db.js';
import type { OrchestratorEngine } from '../coordinator.js';
import type { SourceAdapter, SourceCreateTaskInput, SourcePollResult } from './source.js';

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';

type FetchLike = typeof fetch;

interface NotionPropertySchema {
  id: string;
  name: string;
  type: string;
  select?: { options: { id?: string; name: string; color?: string }[] };
  status?: { options: { id?: string; name: string; color?: string }[] };
}

interface NotionDatabaseSchema {
  id: string;
  title: string;
  titlePropName: string;
  properties: Record<string, NotionPropertySchema>;
  fetchedAt: number;
}

interface NotionRichText {
  plain_text?: string;
  text?: { content?: string };
}

interface NotionPage {
  id: string;
  url?: string;
  archived?: boolean;
  last_edited_time?: string;
  properties?: Record<string, Record<string, unknown>>;
}

interface NotionComment {
  id: string;
  created_time?: string;
  rich_text?: NotionRichText[];
}

const STATUS_ALIASES: Record<TaskStatus, string[]> = {
  todo: ['Todo', 'To Do', 'Inbox', 'Backlog', '待办'],
  ready: ['AI Ready', 'Ready', '待派单'],
  running: ['AI Running', 'AI 执行', 'In Progress', 'Running', '执行中'],
  need_input: ['Need Input', '待确认', '待拍板', 'Waiting'],
  review: ['Review', 'Need Review', '待验收', 'In Review'],
  done: ['Done', 'Completed', '已完成', '完成'],
};

export function normalizeNotionId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Extract 32-hex ID from a Notion URL or hyphenated UUID
  const uuidMatch = trimmed.match(
    /([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})/i,
  );
  if (uuidMatch) {
    return `${uuidMatch[1]}-${uuidMatch[2]}-${uuidMatch[3]}-${uuidMatch[4]}-${uuidMatch[5]}`.toLowerCase();
  }

  // Strip query string and match the trailing 32 hex chars (Notion page/db URLs end with 32 hex)
  const noQuery = trimmed.split('?')[0]?.split('#')[0] ?? trimmed;
  const hexMatches = noQuery.match(/[0-9a-f]{32}/gi);
  const hex = hexMatches?.[hexMatches.length - 1]?.toLowerCase();
  if (!hex) return '';
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function readRichText(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return items
    .map((item) => {
      if (!item || typeof item !== 'object') return '';
      const rt = item as NotionRichText;
      return rt.plain_text ?? rt.text?.content ?? '';
    })
    .join('')
    .trim();
}

function chunkText(text: string, maxLen = 1800): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += maxLen) {
    chunks.push(clean.slice(i, i + maxLen));
  }
  return chunks;
}

function mapNotionStatusToLocal(rawStatus: string): TaskStatus | null {
  const lower = rawStatus.trim().toLowerCase();
  if (!lower) return null;
  for (const [status, aliases] of Object.entries(STATUS_ALIASES) as [TaskStatus, string[]][]) {
    if (aliases.some((a) => a.toLowerCase() === lower)) {
      return status;
    }
  }
  return null;
}

function resolveOptionName(
  propSchema: NotionPropertySchema | undefined,
  desiredStatus: TaskStatus,
): string | null {
  const aliases = STATUS_ALIASES[desiredStatus];
  const existingOptions =
    propSchema?.type === 'status'
      ? propSchema.status?.options ?? []
      : propSchema?.type === 'select'
        ? propSchema.select?.options ?? []
        : [];
  for (const alias of aliases) {
    const found = existingOptions.find((o) => o.name.toLowerCase() === alias.toLowerCase());
    if (found) return found.name;
  }
  // Notion `status` properties cannot auto-create missing options via PATCH /pages; skip if absent (e.g. 5-column board without "AI Running")
  if (propSchema?.type === 'status' && existingOptions.length > 0) {
    return null;
  }
  return aliases[0];
}

function extractPropString(prop: Record<string, unknown> | undefined): string {
  if (!prop) return '';
  const type = String(prop.type ?? '');
  if (type === 'title') return readRichText(prop.title);
  if (type === 'rich_text') return readRichText(prop.rich_text);
  if (type === 'select' && prop.select && typeof prop.select === 'object') {
    return String((prop.select as { name?: string }).name ?? '').trim();
  }
  if (type === 'status' && prop.status && typeof prop.status === 'object') {
    return String((prop.status as { name?: string }).name ?? '').trim();
  }
  if (type === 'multi_select' && Array.isArray(prop.multi_select)) {
    return prop.multi_select
      .map((o) => (o && typeof o === 'object' ? String((o as { name?: string }).name ?? '') : ''))
      .filter(Boolean)
      .join(', ');
  }
  return '';
}

function buildPropWritePayload(
  propSchema: NotionPropertySchema | undefined,
  value: string,
): Record<string, unknown> | null {
  const clean = value.trim();
  if (!clean || !propSchema) return null;
  if (propSchema.type === 'status') {
    return { status: { name: clean } };
  }
  if (propSchema.type === 'select') {
    return { select: { name: clean } };
  }
  if (propSchema.type === 'rich_text') {
    return { rich_text: [{ type: 'text', text: { content: clean.slice(0, 1900) } }] };
  }
  if (propSchema.type === 'title') {
    return { title: [{ type: 'text', text: { content: clean.slice(0, 1900) } }] };
  }
  return null;
}

export class NotionSourceAdapter implements SourceAdapter {
  public readonly kind = 'notion' as const;
  private readonly fetchFn: FetchLike;
  private readonly onTaskUpdated?: (task: Task) => void;
  private schemaCache: { dbId: string; schema: NotionDatabaseSchema } | null = null;
  private readonly processedReadyEdits = new Map<string, string>();
  private lastPollAt: string | null = null;
  private lastError: string | null = null;
  private syncedCount = 0;

  constructor(
    fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
    options: { onTaskUpdated?: (task: Task) => void } = {},
  ) {
    this.fetchFn = fetchFn;
    this.onTaskUpdated = options.onTaskUpdated;
  }

  getStatus(settings: AppSettings): SourceStatus {
    const dbId = normalizeNotionId(settings.notionDatabaseId);
    return {
      kind: 'notion',
      enabled: settings.notionEnabled,
      configured: Boolean(settings.notionToken.trim() && dbId),
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      syncedCount: this.syncedCount,
    };
  }

  private async request<T>(
    token: string,
    method: 'GET' | 'POST' | 'PATCH',
    endpoint: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const res = await this.fetchFn(`${NOTION_API_BASE}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${token.trim()}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(12_000),
    });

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
        `Notion API HTTP ${res.status}`;
      throw new Error(msg);
    }
    return parsed as T;
  }

  private async getDatabaseSchema(
    token: string,
    databaseId: string,
    forceRefresh = false,
  ): Promise<NotionDatabaseSchema> {
    if (
      !forceRefresh &&
      this.schemaCache &&
      this.schemaCache.dbId === databaseId &&
      Date.now() - this.schemaCache.schema.fetchedAt < 5 * 60 * 1000
    ) {
      return this.schemaCache.schema;
    }

    const raw = await this.request<{
      id: string;
      title?: NotionRichText[];
      properties?: Record<string, NotionPropertySchema>;
    }>(token, 'GET', `/databases/${databaseId}`);

    const properties = raw.properties ?? {};
    let titlePropName = 'Name';
    for (const [propName, schema] of Object.entries(properties)) {
      if (schema.type === 'title') {
        titlePropName = propName;
        break;
      }
    }

    const schema: NotionDatabaseSchema = {
      id: raw.id,
      title: readRichText(raw.title) || 'Untitled Database',
      titlePropName,
      properties,
      fetchedAt: Date.now(),
    };
    this.schemaCache = { dbId: databaseId, schema };
    return schema;
  }

  private findProp(
    schema: NotionDatabaseSchema,
    preferredName: string,
    fallbackNames: string[],
  ): { name: string; schema: NotionPropertySchema } | null {
    const candidates = [preferredName.trim(), ...fallbackNames].filter(Boolean);
    for (const cand of candidates) {
      for (const [key, prop] of Object.entries(schema.properties)) {
        if (key.toLowerCase() === cand.toLowerCase()) {
          return { name: key, schema: prop };
        }
      }
    }
    return null;
  }

  async testConnection(settings: AppSettings): Promise<{
    ok: boolean;
    title?: string;
    detail: string;
    properties?: string[];
  }> {
    const token = settings.notionToken.trim();
    const dbId = normalizeNotionId(settings.notionDatabaseId);
    if (!token) return { ok: false, detail: '请先填写 Notion Integration Token（ntn_ / secret_ 开头）。' };
    if (!dbId) return { ok: false, detail: '请填写有效的 Notion Database ID 或数据库页面链接。' };

    try {
      const schema = await this.getDatabaseSchema(token, dbId, true);
      const props = Object.keys(schema.properties);
      const statusProp = this.findProp(schema, settings.notionStatusProp, ['状态', 'Status']);
      const detail = statusProp
        ? `连接成功：已读取数据库「${schema.title}」（状态列：${statusProp.name}）`
        : `已连接「${schema.title}」，但未找到状态列「${settings.notionStatusProp}」，请核对列名。`;
      return { ok: true, title: schema.title, detail, properties: props };
    } catch (err) {
      return {
        ok: false,
        detail: `连接失败：${err instanceof Error ? err.message : String(err)}（请确认已在 Notion 数据库右上角 Connections 中授权该 Integration）`,
      };
    }
  }

  private async fetchPageBodyText(token: string, pageId: string): Promise<string> {
    try {
      const res = await this.request<{ results?: Record<string, unknown>[] }>(
        token,
        'GET',
        `/blocks/${pageId}/children?page_size=50`,
      );
      const lines: string[] = [];
      for (const block of res.results ?? []) {
        const type = String(block.type ?? '');
        const inner = block[type];
        if (!inner || typeof inner !== 'object') continue;
        const text = readRichText((inner as { rich_text?: unknown }).rich_text);
        if (!text) continue;
        if (type === 'heading_1' || type === 'heading_2' || type === 'heading_3') {
          lines.push(`## ${text}`);
        } else if (type === 'bulleted_list_item' || type === 'numbered_list_item') {
          lines.push(`- ${text}`);
        } else if (type === 'to_do') {
          const checked = Boolean((inner as { checked?: boolean }).checked);
          lines.push(`- [${checked ? 'x' : ' '}] ${text}`);
        } else if (type === 'code') {
          lines.push(`\`\`\`\n${text}\n\`\`\``);
        } else {
          lines.push(text);
        }
      }
      return lines.join('\n').trim();
    } catch {
      return '';
    }
  }

  private async fetchPageComments(token: string, pageId: string): Promise<NotionComment[] | null> {
    const all: NotionComment[] = [];
    let cursor: string | undefined;
    try {
      for (let page = 0; page < 25; page += 1) {
        const qs = new URLSearchParams({ block_id: pageId, page_size: '50' });
        if (cursor) qs.set('start_cursor', cursor);
        const res = await this.request<{
          results?: NotionComment[];
          has_more?: boolean;
          next_cursor?: string | null;
        }>(token, 'GET', `/comments?${qs.toString()}`);
        all.push(...(res.results ?? []));
        if (!res.has_more || !res.next_cursor) return all;
        cursor = res.next_cursor;
      }
      // Still has_more after safety cap — do NOT treat a truncated tail as the latest comment
      return null;
    } catch {
      // Partial page fetch failed — abort this card's comment check to avoid re-triggering old comments
      return null;
    }
  }

  private async postComment(token: string, pageId: string, text: string): Promise<string | null> {
    const clean = text.trim();
    if (!clean) return null;
    const content = clean.startsWith('[AI]') ? clean : `[AI] ${clean}`;
    const res = await this.request<{ id?: string }>(token, 'POST', '/comments', {
      parent: { page_id: pageId },
      rich_text: [{ type: 'text', text: { content: content.slice(0, 1950) } }],
    });
    return res.id ?? null;
  }

  async pollOnce(db: InboxDatabase, engine: OrchestratorEngine): Promise<SourcePollResult> {
    const settings = db.getSettings();
    const token = settings.notionToken.trim();
    const dbId = normalizeNotionId(settings.notionDatabaseId);
    if (!settings.notionEnabled || !token || !dbId) {
      return { polled: 0, started: 0, resumed: 0, skipped: true };
    }

    try {
      const schema = await this.getDatabaseSchema(token, dbId);
      const statusProp = this.findProp(schema, settings.notionStatusProp, ['状态', 'Status']);
      const projectProp = this.findProp(schema, settings.notionProjectProp, ['项目', 'Project']);
      const agentProp = this.findProp(schema, settings.notionAgentProp, ['智能体', 'Agent']);

      // Build server-side status filter for active actionable columns so cards are never buried behind 50+ Done/Todo cards
      let statusFilter: Record<string, unknown> | undefined;
      if (statusProp && (statusProp.schema.type === 'status' || statusProp.schema.type === 'select')) {
        const rawOpts =
          statusProp.schema.type === 'status'
            ? statusProp.schema.status?.options ?? []
            : statusProp.schema.select?.options ?? [];
        const matchedActiveOpts = rawOpts
          .map((o) => o.name)
          .filter((name) => {
            const mapped = mapNotionStatusToLocal(name);
            return mapped === 'ready' || mapped === 'need_input' || mapped === 'review';
          });
        if (matchedActiveOpts.length > 0) {
          statusFilter = {
            or: matchedActiveOpts.map((name) => ({
              property: statusProp.name,
              [statusProp.schema.type]: { equals: name },
            })),
          };
        }
      }

      // Paginate through all actionable pages (up to 10 pages = 500 active cards)
      const pages: NotionPage[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i += 1) {
        const queryBody: Record<string, unknown> = {
          page_size: 50,
          sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
          ...(statusFilter ? { filter: statusFilter } : {}),
          ...(cursor ? { start_cursor: cursor } : {}),
        };
        const res = await this.request<{
          results?: NotionPage[];
          has_more?: boolean;
          next_cursor?: string | null;
        }>(token, 'POST', `/databases/${dbId}/query`, queryBody);
        pages.push(...(res.results ?? []).filter((p) => !p.archived));
        if (!res.has_more || !res.next_cursor) break;
        cursor = res.next_cursor;
      }

      const activePageIds = new Set(pages.map((p) => p.id));
      let started = 0;
      let resumed = 0;

      for (const page of pages) {
        const props = page.properties ?? {};
        const title = extractPropString(props[schema.titlePropName]) || '未命名需求';
        const rawStatus = statusProp ? extractPropString(props[statusProp.name]) : '';
        const localStatus = mapNotionStatusToLocal(rawStatus);
        if (!localStatus) continue;

        const projectName = (projectProp ? extractPropString(props[projectProp.name]) : '') || null;
        const rawAgent = agentProp ? extractPropString(props[agentProp.name]) : '';
        const matchedAgent = rawAgent ? db.getAgentByNameOrId(rawAgent) : null;
        const editStamp = page.last_edited_time || '';

        let existing = db.getTaskBySource('notion', page.id);

        // 1. Handle AI Ready cards
        if (localStatus === 'ready') {
          if (!existing) {
            const description = await this.fetchPageBodyText(token, page.id);
            const resCreate = db.findOrCreateSourceTask({
              title,
              description,
              status: 'ready',
              projectName,
              coordinatorAgentId: matchedAgent?.id ?? null,
              sourceKind: 'notion',
              sourceId: page.id,
              sourceUrl: page.url ?? null,
            });
            existing = resCreate.task;
            if (resCreate.created) this.onTaskUpdated?.(existing);
          } else {
            // Prevent infinite re-run loop if previous run finished or was manually stopped on the same editStamp
            if (
              existing.status !== 'ready' &&
              existing.activeRunId === null &&
              this.processedReadyEdits.get(page.id) === editStamp
            ) {
              continue;
            }
            const upd = db.updateTask(
              existing.id,
              {
                title,
                projectName,
                sourceUrl: page.url ?? existing.sourceUrl,
                ...(matchedAgent ? { coordinatorAgentId: matchedAgent.id } : {}),
              },
              { requireUnlocked: true },
            );
            if (upd.task && !upd.locked) {
              existing = upd.task;
              this.onTaskUpdated?.(existing);
            }
          }

          if (!engine.isRunning(existing.id) && existing.activeRunId === null) {
            const runRes = engine.startTask(existing.id);
            if (runRes.started) {
              this.processedReadyEdits.set(page.id, editStamp);
              started += 1;
            }
          }
          continue;
        }

        // 2. Handle Need Input / Review cards with new non-[AI] user comment (0-drag resume!)
        if (localStatus === 'need_input' || localStatus === 'review') {
          if (existing && (engine.isRunning(existing.id) || existing.activeRunId !== null)) {
            continue;
          }
          const comments = await this.fetchPageComments(token, page.id);
          if (!comments || comments.length === 0) continue;
          const latest = comments[comments.length - 1];
          const latestText = readRichText(latest.rich_text);
          if (!latestText || latestText.startsWith('[AI]')) continue;
          if (existing && existing.lastSourceCommentId === latest.id) continue;

          if (!existing) {
            const description = await this.fetchPageBodyText(token, page.id);
            const resCreate = db.findOrCreateSourceTask({
              title,
              description,
              status: 'todo',
              projectName,
              coordinatorAgentId: matchedAgent?.id ?? null,
              sourceKind: 'notion',
              sourceId: page.id,
              sourceUrl: page.url ?? null,
            });
            existing = resCreate.task;
            if (resCreate.created) this.onTaskUpdated?.(existing);
          }

          // Start task FIRST; only mark lastSourceCommentId consumed when lock is acquired (avoids losing reply on 429!)
          const runRes = engine.startTask(existing.id, latestText);
          if (runRes.started) {
            db.updateTask(existing.id, {
              title,
              lastSourceCommentId: latest.id,
            });
            resumed += 1;
          }
          continue;
        }

        // 3. Mirror Done status locally if user archived it in Notion
        if (localStatus === 'done' && existing && existing.status !== 'done' && !existing.activeRunId) {
          const upd = db.updateTask(existing.id, { status: 'done' }, { requireUnlocked: true });
          if (upd.task && !upd.locked) this.onTaskUpdated?.(upd.task);
        }
      }

      // Mirror Done for previously tracked local Notion tasks that dropped out of the active-status filter
      if (statusFilter && statusProp) {
        const localOpen = db
          .listTasks()
          .filter(
            (t) =>
              t.sourceKind === 'notion' &&
              t.sourceId &&
              t.status !== 'done' &&
              t.activeRunId === null &&
              !activePageIds.has(t.sourceId),
          )
          .slice(0, 15);
        for (const t of localOpen) {
          try {
            const p = await this.request<NotionPage>(token, 'GET', `/pages/${t.sourceId}`);
            const st = mapNotionStatusToLocal(extractPropString(p.properties?.[statusProp.name]));
            if (st === 'done' || p.archived) {
              const upd = db.updateTask(t.id, { status: 'done' }, { requireUnlocked: true });
              if (upd.task && !upd.locked) this.onTaskUpdated?.(upd.task);
            }
          } catch {
            // Non-fatal check
          }
        }
      }

      this.lastPollAt = new Date().toISOString();
      this.lastError = null;
      this.syncedCount = pages.length;
      return { polled: pages.length, started, resumed };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastPollAt = new Date().toISOString();
      this.lastError = msg;
      return { polled: 0, started: 0, resumed: 0, error: msg };
    }
  }

  async createTask(
    settings: AppSettings,
    input: SourceCreateTaskInput,
  ): Promise<{ sourceId: string; sourceUrl: string } | null> {
    const token = settings.notionToken.trim();
    const dbId = normalizeNotionId(settings.notionDatabaseId);
    if (!settings.notionEnabled || !token || !dbId) return null;

    const schema = await this.getDatabaseSchema(token, dbId);
    const properties: Record<string, unknown> = {
      [schema.titlePropName]: {
        title: [{ type: 'text', text: { content: input.title.trim().slice(0, 1900) } }],
      },
    };

    const statusProp = this.findProp(schema, settings.notionStatusProp, ['状态', 'Status']);
    if (statusProp) {
      const targetOption = resolveOptionName(statusProp.schema, input.status ?? 'ready');
      const payload = targetOption ? buildPropWritePayload(statusProp.schema, targetOption) : null;
      if (payload) properties[statusProp.name] = payload;
    }

    const projectProp = this.findProp(schema, settings.notionProjectProp, ['项目', 'Project']);
    if (projectProp && input.projectName?.trim()) {
      const payload = buildPropWritePayload(projectProp.schema, input.projectName);
      if (payload) properties[projectProp.name] = payload;
    }

    const agentProp = this.findProp(schema, settings.notionAgentProp, ['智能体', 'Agent']);
    if (agentProp && input.agentName?.trim()) {
      const payload = buildPropWritePayload(agentProp.schema, input.agentName);
      if (payload) properties[agentProp.name] = payload;
    }

    const children = chunkText(input.description ?? '').map((chunk) => ({
      object: 'block',
      type: 'paragraph',
      paragraph: {
        rich_text: [{ type: 'text', text: { content: chunk } }],
      },
    }));

    const created = await this.request<{ id: string; url?: string }>(token, 'POST', '/pages', {
      parent: { database_id: dbId },
      properties,
      ...(children.length > 0 ? { children } : {}),
    });

    return {
      sourceId: created.id,
      sourceUrl: created.url || `https://www.notion.so/${created.id.replace(/-/g, '')}`,
    };
  }

  async updateTaskStatusOnly(
    settings: AppSettings,
    task: Task,
    targetStatus: TaskStatus,
  ): Promise<void> {
    const token = settings.notionToken.trim();
    const dbId = normalizeNotionId(settings.notionDatabaseId);
    if (!settings.notionEnabled || !token || !dbId) return;
    if (task.sourceKind !== 'notion' || !task.sourceId) return;

    const schema = await this.getDatabaseSchema(token, dbId);
    const statusProp = this.findProp(schema, settings.notionStatusProp, ['状态', 'Status']);
    if (!statusProp) return;
    const optName = resolveOptionName(statusProp.schema, targetStatus);
    const payload = optName ? buildPropWritePayload(statusProp.schema, optName) : null;
    if (payload) {
      await this.request(token, 'PATCH', `/pages/${task.sourceId}`, {
        properties: { [statusProp.name]: payload },
      });
    }
  }

  async syncTaskState(
    settings: AppSettings,
    db: InboxDatabase,
    task: Task,
    eventType: 'running' | 'need_input' | 'review' | 'blocked',
    summary: string,
  ): Promise<void> {
    const token = settings.notionToken.trim();
    const dbId = normalizeNotionId(settings.notionDatabaseId);
    if (!settings.notionEnabled || !token || !dbId) return;
    if (task.sourceKind !== 'notion' || !task.sourceId) return;

    const schema = await this.getDatabaseSchema(token, dbId);
    const statusProp = this.findProp(schema, settings.notionStatusProp, ['状态', 'Status']);
    const targetLocalStatus: TaskStatus =
      eventType === 'running'
        ? 'running'
        : eventType === 'review'
          ? 'review'
          : 'need_input';

    if (statusProp) {
      const optName = resolveOptionName(statusProp.schema, targetLocalStatus);
      const payload = optName ? buildPropWritePayload(statusProp.schema, optName) : null;
      if (payload) {
        await this.request(token, 'PATCH', `/pages/${task.sourceId}`, {
          properties: { [statusProp.name]: payload },
        });
      }
    }

    if (eventType === 'need_input' || eventType === 'blocked') {
      const lines: string[] = [
        `[AI] ${eventType === 'blocked' ? '执行受阻' : '待拍板确认'}：${summary}`,
      ];
      if (task.questions && task.questions.length > 0) {
        lines.push('');
        task.questions.forEach((q, idx) => {
          lines.push(`${idx + 1}. ${q.prompt}`);
          q.options.forEach((opt, oi) => {
            const letter = String.fromCharCode(65 + oi);
            lines.push(`   ${letter}) ${opt.label}${opt.recommended ? '（推荐）' : ''}`);
          });
        });
      }
      if (task.planLines && task.planLines.length > 0) {
        lines.push('', '预计方案：', ...task.planLines.map((l) => `- ${l}`));
      }
      lines.push('', '请直接在下方评论回复你的选择或补充说明，Baton 会自动续跑（无需手动拖回 AI Ready）。');

      const commentId = await this.postComment(token, task.sourceId, lines.join('\n'));
      if (commentId) {
        db.updateTask(task.id, { lastSourceCommentId: commentId });
      }
      return;
    }

    if (eventType === 'review') {
      const blocks: Record<string, unknown>[] = [
        {
          object: 'block',
          type: 'heading_2',
          heading_2: {
            rich_text: [{ type: 'text', text: { content: 'AI 交付摘要' } }],
          },
        },
        ...chunkText(task.deliverable?.summary || summary).map((chunk) => ({
          object: 'block',
          type: 'paragraph',
          paragraph: { rich_text: [{ type: 'text', text: { content: chunk } }] },
        })),
      ];

      if (task.deliverable?.files && task.deliverable.files.length > 0) {
        blocks.push({
          object: 'block',
          type: 'paragraph',
          paragraph: {
            rich_text: [
              {
                type: 'text',
                text: {
                  content: `涉及文件：${task.deliverable.files.slice(0, 20).join(', ')}`,
                },
              },
            ],
          },
        });
      }
      if (task.deliverable?.verification) {
        blocks.push({
          object: 'block',
          type: 'paragraph',
          paragraph: {
            rich_text: [
              {
                type: 'text',
                text: { content: `自验结论：${task.deliverable.verification.slice(0, 1500)}` },
              },
            ],
          },
        });
      }

      await this.request(token, 'PATCH', `/blocks/${task.sourceId}/children`, {
        children: blocks,
      });

      const commentId = await this.postComment(
        token,
        task.sourceId,
        `[AI] 已交付待验收：${summary.slice(0, 500)}\n满意可直接移入 Done，如需修改直接在下方评论补充即可自动返工。`,
      );
      if (commentId) {
        db.updateTask(task.id, { lastSourceCommentId: commentId });
      }
    }
  }

  async syncProjectOptions(
    settings: AppSettings,
    projectNames: string[],
  ): Promise<{ ok: boolean; detail: string; added?: string[] }> {
    const token = settings.notionToken.trim();
    const dbId = normalizeNotionId(settings.notionDatabaseId);
    if (!token || !dbId) {
      return { ok: false, detail: '尚未配置 Notion Integration Token 或 Database ID。' };
    }

    try {
      const schema = await this.getDatabaseSchema(token, dbId, true);
      const projectProp = this.findProp(schema, settings.notionProjectProp, ['项目', 'Project']);
      if (!projectProp) {
        return { ok: false, detail: `未在 Notion 数据库中找到项目列「${settings.notionProjectProp}」。` };
      }
      if (projectProp.schema.type !== 'select') {
        return {
          ok: true,
          detail: `Notion 列「${projectProp.name}」为 ${projectProp.schema.type} 类型，无需同步下拉选项。`,
          added: [],
        };
      }

      const existing = projectProp.schema.select?.options ?? [];
      const existingLower = new Set(existing.map((o) => o.name.toLowerCase()));
      const toAdd = projectNames
        .map((n) => n.trim())
        .filter((n) => n && !existingLower.has(n.toLowerCase()));

      if (toAdd.length === 0) {
        return { ok: true, detail: '所有已绑定项目均已存在于 Notion 下拉选项中。', added: [] };
      }

      const mergedOptions = [
        ...existing.map((o) => ({ name: o.name, ...(o.color ? { color: o.color } : {}) })),
        ...toAdd.map((name) => ({ name })),
      ];

      await this.request(token, 'PATCH', `/databases/${dbId}`, {
        properties: {
          [projectProp.name]: {
            select: { options: mergedOptions },
          },
        },
      });
      this.schemaCache = null;
      return {
        ok: true,
        detail: `已将 ${toAdd.length} 个项目同步到 Notion 下拉列表：${toAdd.join('、')}`,
        added: toAdd,
      };
    } catch (err) {
      return {
        ok: false,
        detail: `同步失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

export class SourcePoller {
  private readonly adapter: NotionSourceAdapter;
  private readonly db: InboxDatabase;
  private readonly engine: OrchestratorEngine;
  private readonly onPolled?: () => void;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(
    adapter: NotionSourceAdapter,
    db: InboxDatabase,
    engine: OrchestratorEngine,
    onPolled?: () => void,
  ) {
    this.adapter = adapter;
    this.db = db;
    this.engine = engine;
    this.onPolled = onPolled;
  }

  start(): void {
    this.stop();
    const settings = this.db.getSettings();
    if (!settings.notionEnabled) return;
    const intervalMs = Math.max(10, Math.min(300, settings.pollIntervalSeconds || 20)) * 1000;
    this.timer = setInterval(() => {
      void this.pollNow();
    }, intervalMs);
    this.timer.unref?.();
    void this.pollNow();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollNow(): Promise<SourcePollResult> {
    if (this.inFlight || this.db.isClosed) {
      return { polled: 0, started: 0, resumed: 0, skipped: true };
    }
    this.inFlight = true;
    try {
      const res = await this.adapter.pollOnce(this.db, this.engine);
      this.onPolled?.();
      return res;
    } finally {
      this.inFlight = false;
    }
  }
}
