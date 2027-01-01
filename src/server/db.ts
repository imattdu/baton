import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentProfile,
  AgentQuestion,
  AgentRole,
  AgentRunRecord,
  AppSettings,
  BotMessageRecord,
  EngineKind,
  ExecutionMode,
  PermissionPolicy,
  ProjectRecord,
  SourceKind,
  Task,
  TaskAttachment,
  TaskDeliverable,
  TaskEvent,
  TaskStatus,
} from '../shared/types.js';

export interface CreateTaskInput {
  title: string;
  description?: string;
  status?: 'todo' | 'ready';
  projectName?: string | null;
  executionMode?: ExecutionMode;
  coordinatorAgentId?: string | null;
  sourceKind?: SourceKind;
  sourceId?: string | null;
  sourceUrl?: string | null;
  botChannelId?: string | null;
  botThreadTs?: string | null;
  priority?: 'high' | 'medium' | 'low';
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  status?: TaskStatus;
  projectName?: string | null;
  executionMode?: ExecutionMode;
  coordinatorAgentId?: string | null;
  sourceKind?: SourceKind;
  sourceId?: string | null;
  sourceUrl?: string | null;
  botChannelId?: string | null;
  botThreadTs?: string | null;
  lastSourceCommentId?: string | null;
  priority?: 'high' | 'medium' | 'low';
  conversationId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  questions?: AgentQuestion[] | null;
  planLines?: string[] | null;
  deliverable?: TaskDeliverable | null;
  attachments?: TaskAttachment[];
  lastError?: string | null;
  archivedAt?: string | null;
}

export interface UpsertAgentInput {
  id?: string;
  name: string;
  role: AgentRole;
  engine: EngineKind;
  binaryPath?: string;
  model?: string;
  permissionPolicy?: PermissionPolicy;
  sandbox?: boolean;
  systemPrompt?: string;
  rootDir?: string;
  isDefault?: boolean;
  enabled?: boolean;
}

const DEFAULT_ROOT = path.join(os.homedir(), 'Workspace');

const DEFAULT_SETTINGS: AppSettings = {
  maxConcurrency: 3,
  pollIntervalSeconds: 20,
  autoArchiveDays: 14,
  defaultProjectRoot: DEFAULT_ROOT,
  useWorktree: true,
  publicBaseUrl: 'http://127.0.0.1:3456',
  notionEnabled: false,
  notionToken: '',
  notionDatabaseId: '',
  notionStatusProp: '状态',
  notionProjectProp: '项目',
  notionAgentProp: '智能体',
  slackBotEnabled: false,
  slackAppToken: '',
  slackBotToken: '',
  slackDefaultChannelId: '',
  slackAllowedChannels: [],
  slackAllowedUsers: [],
  slackWebhookUrl: '',
  slackWebhookEnabled: false,
};

function nowIso(): string {
  return new Date().toISOString();
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function unwrapRawAgyDeliverable(
  deliverable: TaskDeliverable | null,
  conversationId: string | null,
): { deliverable: TaskDeliverable | null; conversationId: string | null } {
  if (!deliverable || typeof deliverable.summary !== 'string') {
    return { deliverable, conversationId };
  }
  const trimmed = deliverable.summary.trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('structured_output')) {
    return { deliverable, conversationId };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const nextConv =
      conversationId ||
      (typeof parsed.conversation_id === 'string' ? parsed.conversation_id : null);
    const so = parsed.structured_output;
    if (so && typeof so === 'object') {
      const obj = so as Record<string, unknown>;
      return {
        conversationId: nextConv,
        deliverable: {
          ...deliverable,
          summary:
            typeof obj.summary === 'string' && obj.summary.trim()
              ? obj.summary.trim()
              : deliverable.summary,
          files: Array.isArray(obj.files) ? obj.files.map(String) : deliverable.files,
          verification:
            typeof obj.verification === 'string' ? obj.verification : deliverable.verification,
          nextHint: typeof obj.nextHint === 'string' ? obj.nextHint : deliverable.nextHint,
        },
      };
    }
  } catch {
    // Keep original
  }
  return { deliverable, conversationId };
}

function resolveDefaultDbPath(): string {
  const batonDb = path.join(os.homedir(), '.config', 'baton', 'baton.db');
  const relayDb = path.join(os.homedir(), '.config', 'agent-relay', 'agent-relay.db');
  const legacyDb = path.join(os.homedir(), '.config', 'agent-inbox', 'agent-inbox.db');
  if (fs.existsSync(batonDb)) return batonDb;
  if (fs.existsSync(relayDb)) return relayDb;
  if (fs.existsSync(legacyDb)) return legacyDb;
  return batonDb;
}

export class InboxDatabase {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly dataDir: string;
  public isClosed = false;

  constructor(dbPath?: string) {
    const resolved = dbPath ?? resolveDefaultDbPath();
    this.dbPath = resolved;
    this.dataDir =
      resolved === ':memory:'
        ? path.join(os.tmpdir(), 'baton-mem')
        : path.dirname(resolved);

    if (resolved !== ':memory:') {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }

    this.db = new DatabaseSync(resolved);
    if (resolved !== ':memory:') {
      try {
        fs.chmodSync(resolved, 0o600);
      } catch {
        // Ignore on platforms where chmod is unsupported
      }
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.migrate();
    this.seedDefaultAgents();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'developer',
        engine TEXT NOT NULL DEFAULT 'agy',
        binary_path TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        permission_policy TEXT NOT NULL DEFAULT 'auto',
        sandbox INTEGER NOT NULL DEFAULT 1,
        system_prompt TEXT NOT NULL DEFAULT '',
        root_dir TEXT NOT NULL DEFAULT '',
        is_default INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        project_name TEXT,
        execution_mode TEXT NOT NULL DEFAULT 'auto',
        coordinator_agent_id TEXT,
        source_kind TEXT NOT NULL DEFAULT 'local',
        source_id TEXT,
        source_url TEXT,
        bot_channel_id TEXT,
        bot_thread_ts TEXT,
        last_source_comment_id TEXT,
        priority TEXT NOT NULL DEFAULT 'medium',
        active_run_id TEXT,
        lock_pid INTEGER,
        conversation_id TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        questions_json TEXT,
        plan_lines_json TEXT,
        deliverable_json TEXT,
        attachments_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        parent_run_id TEXT,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        role TEXT NOT NULL,
        engine TEXT NOT NULL,
        session_id TEXT,
        objective TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        summary TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id, started_at ASC);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        payload_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, id ASC);

      CREATE TABLE IF NOT EXISTS projects (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        path TEXT NOT NULL,
        use_worktree INTEGER NOT NULL DEFAULT 1,
        engine_project_id TEXT,
        prefer_desktop INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_agents (
        project_name TEXT NOT NULL COLLATE NOCASE,
        agent_id TEXT NOT NULL,
        PRIMARY KEY (project_name, agent_id),
        FOREIGN KEY (project_name) REFERENCES projects(name) ON DELETE CASCADE,
        FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_kind TEXT NOT NULL DEFAULT 'slack',
        channel_id TEXT NOT NULL DEFAULT '',
        user_id TEXT NOT NULL DEFAULT '',
        thread_ts TEXT NOT NULL DEFAULT '',
        intent TEXT NOT NULL,
        user_text TEXT NOT NULL DEFAULT '',
        bot_reply TEXT NOT NULL DEFAULT '',
        task_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bot_messages_created ON bot_messages(id DESC);
    `);

    // Safe additive column migrations for existing v0.1 databases
    const taskCols = new Set(
      (this.db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map((c) => c.name),
    );
    const addTaskCol = (name: string, ddl: string) => {
      if (!taskCols.has(name)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${ddl};`);
    };
    addTaskCol('attachments_json', 'TEXT');
    addTaskCol('coordinator_agent_id', 'TEXT');
    addTaskCol('source_kind', "TEXT NOT NULL DEFAULT 'local'");
    addTaskCol('source_id', 'TEXT');
    addTaskCol('source_url', 'TEXT');
    addTaskCol('bot_channel_id', 'TEXT');
    addTaskCol('bot_thread_ts', 'TEXT');
    addTaskCol('last_source_comment_id', 'TEXT');
    addTaskCol('archived_at', 'TEXT');

    const projCols = new Set(
      (this.db.prepare('PRAGMA table_info(projects)').all() as { name: string }[]).map((c) => c.name),
    );
    if (!projCols.has('use_worktree')) {
      this.db.exec('ALTER TABLE projects ADD COLUMN use_worktree INTEGER NOT NULL DEFAULT 1;');
    }
    if (!projCols.has('engine_project_id')) {
      this.db.exec('ALTER TABLE projects ADD COLUMN engine_project_id TEXT;');
    }
    if (!projCols.has('prefer_desktop')) {
      this.db.exec('ALTER TABLE projects ADD COLUMN prefer_desktop INTEGER NOT NULL DEFAULT 0;');
    }

    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_source_unique
        ON tasks(source_kind, source_id) WHERE source_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_tasks_bot_thread
        ON tasks(bot_channel_id, bot_thread_ts) WHERE bot_thread_ts IS NOT NULL;
    `);
  }

  private detectInitialEngine(): EngineKind {
    const home = os.homedir();
    const probes: { engine: EngineKind; paths: string[] }[] = [
      {
        engine: 'agy',
        paths: [path.join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'],
      },
      {
        engine: 'claude',
        paths: [
          path.join(home, '.local', 'bin', 'claude'),
          '/opt/homebrew/bin/claude',
          '/usr/local/bin/claude',
        ],
      },
      {
        engine: 'codex',
        paths: [
          path.join(home, '.local', 'bin', 'codex'),
          '/opt/homebrew/bin/codex',
          '/usr/local/bin/codex',
        ],
      },
    ];
    for (const p of probes) {
      if (p.paths.some((bin) => fs.existsSync(bin))) {
        return p.engine;
      }
    }
    return 'mock';
  }

  private seedDefaultAgents(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as cnt FROM agents').get() as { cnt: number };
    if (countRow.cnt > 0) return;

    const now = nowIso();
    const defaultEngine = this.detectInitialEngine();
    const defaults: Omit<AgentProfile, 'createdAt' | 'updatedAt'>[] = [
      {
        id: 'coordinator',
        name: '主控调度官',
        role: 'coordinator',
        engine: defaultEngine,
        binaryPath: '',
        model: '',
        permissionPolicy: 'auto',
        sandbox: true,
        systemPrompt:
          '你是主控编排智能体：先澄清需求边界（模糊处返回 need_input 选择题）；简单任务可直接完成；涉及多环节（如实现 + 测试/审查）时使用 dispatch 拆派给合适的专项智能体，并在回收结果后汇总验证结论。',
        rootDir: DEFAULT_ROOT,
        isDefault: true,
        enabled: true,
      },
      {
        id: 'developer',
        name: '全栈开发',
        role: 'developer',
        engine: defaultEngine,
        binaryPath: '',
        model: '',
        permissionPolicy: 'auto',
        sandbox: true,
        systemPrompt:
          '你是专注实现与工程质量的研发智能体：遵循仓库既有规范，保持改动克制可维护，完成后运行构建与类型检查并汇报涉及文件与自测结果。',
        rootDir: DEFAULT_ROOT,
        isDefault: false,
        enabled: true,
      },
      {
        id: 'qa-reviewer',
        name: '测试与审查',
        role: 'reviewer',
        engine: defaultEngine,
        binaryPath: '',
        model: '',
        permissionPolicy: 'request-review',
        sandbox: true,
        systemPrompt:
          '你是独立的测试与代码审查智能体：不盲信实现说明，运行自动化测试并核查边界条件、并发锁、安全风险与验收标准缺口，发现阻断问题如实汇报。',
        rootDir: DEFAULT_ROOT,
        isDefault: false,
        enabled: true,
      },
    ];

    const stmt = this.db.prepare(
      `INSERT INTO agents (
        id, name, role, engine, binary_path, model, permission_policy, sandbox, system_prompt, root_dir, is_default, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const a of defaults) {
      stmt.run(
        a.id,
        a.name,
        a.role,
        a.engine,
        a.binaryPath,
        a.model,
        a.permissionPolicy,
        a.sandbox ? 1 : 0,
        a.systemPrompt,
        a.rootDir,
        a.isDefault ? 1 : 0,
        a.enabled ? 1 : 0,
        now,
        now,
      );
    }
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.db.close();
  }

  // --- Agents CRUD ---
  private rowToAgent(row: Record<string, unknown>): AgentProfile {
    return {
      id: String(row.id),
      name: String(row.name),
      role: String(row.role) as AgentRole,
      engine: String(row.engine) as EngineKind,
      binaryPath: String(row.binary_path ?? ''),
      model: String(row.model ?? ''),
      permissionPolicy: (String(row.permission_policy || 'auto')) as PermissionPolicy,
      sandbox: Boolean(row.sandbox),
      systemPrompt: String(row.system_prompt ?? ''),
      rootDir: String(row.root_dir ?? ''),
      isDefault: Boolean(row.is_default),
      enabled: Boolean(row.enabled),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listAgents(): AgentProfile[] {
    const rows = this.db
      .prepare('SELECT * FROM agents ORDER BY is_default DESC, created_at ASC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToAgent(r));
  }

  getAgent(id: string): AgentProfile | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToAgent(row) : null;
  }

  getAgentByNameOrId(query: string): AgentProfile | null {
    const q = query.trim();
    if (!q) return null;
    const row = this.db
      .prepare('SELECT * FROM agents WHERE lower(id) = lower(?) OR lower(name) = lower(?) LIMIT 1')
      .get(q, q) as Record<string, unknown> | undefined;
    return row ? this.rowToAgent(row) : null;
  }

  getDefaultCoordinator(): AgentProfile {
    const all = this.listAgents().filter((a) => a.enabled);
    return (
      all.find((a) => a.isDefault) ??
      all.find((a) => a.role === 'coordinator') ??
      all[0] ??
      this.listAgents()[0]!
    );
  }

  upsertAgent(input: UpsertAgentInput): AgentProfile {
    const now = nowIso();
    const id =
      input.id?.trim() ||
      input.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') ||
      `agent-${crypto.randomBytes(3).toString('hex')}`;

    const existing = this.getAgent(id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (input.isDefault) {
        this.db.prepare('UPDATE agents SET is_default = 0').run();
      }
      if (existing) {
        this.db
          .prepare(
            `UPDATE agents SET
              name = ?, role = ?, engine = ?, binary_path = ?, model = ?,
              permission_policy = ?, sandbox = ?, system_prompt = ?, root_dir = ?,
              is_default = ?, enabled = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.name.trim(),
            input.role,
            input.engine,
            (input.binaryPath ?? existing.binaryPath).trim(),
            (input.model ?? existing.model).trim(),
            input.permissionPolicy ?? existing.permissionPolicy,
            (input.sandbox ?? existing.sandbox) ? 1 : 0,
            input.systemPrompt ?? existing.systemPrompt,
            (input.rootDir ?? existing.rootDir).trim(),
            (input.isDefault ?? existing.isDefault) ? 1 : 0,
            (input.enabled ?? existing.enabled) ? 1 : 0,
            now,
            id,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO agents (
              id, name, role, engine, binary_path, model, permission_policy, sandbox,
              system_prompt, root_dir, is_default, enabled, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            input.name.trim(),
            input.role,
            input.engine,
            (input.binaryPath ?? '').trim(),
            (input.model ?? '').trim(),
            input.permissionPolicy ?? 'auto',
            (input.sandbox ?? true) ? 1 : 0,
            input.systemPrompt ?? '',
            (input.rootDir ?? this.getSettings().defaultProjectRoot).trim(),
            input.isDefault ? 1 : 0,
            (input.enabled ?? true) ? 1 : 0,
            now,
            now,
          );
      }
      this.db.exec('COMMIT');
      return this.getAgent(id)!;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteAgent(id: string): boolean {
    const all = this.listAgents();
    if (all.length <= 1) {
      throw new Error('至少需要保留 1 个智能体');
    }
    const res = this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  // --- Tasks CRUD & Atomic Lock ---
  private rowToTask(row: Record<string, unknown>): Task {
    const rawConvId = row.conversation_id ? String(row.conversation_id) : null;
    const rawDeliverable = safeJsonParse<TaskDeliverable | null>(row.deliverable_json, null);
    const repaired = unwrapRawAgyDeliverable(rawDeliverable, rawConvId);
    return {
      id: String(row.id),
      title: String(row.title),
      description: String(row.description ?? ''),
      status: String(row.status) as TaskStatus,
      projectName: row.project_name ? String(row.project_name) : null,
      executionMode: (row.execution_mode ? String(row.execution_mode) : 'auto') as ExecutionMode,
      coordinatorAgentId: row.coordinator_agent_id ? String(row.coordinator_agent_id) : null,
      sourceKind: (row.source_kind ? String(row.source_kind) : 'local') as SourceKind,
      sourceId: row.source_id ? String(row.source_id) : null,
      sourceUrl: row.source_url ? String(row.source_url) : null,
      botChannelId: row.bot_channel_id ? String(row.bot_channel_id) : null,
      botThreadTs: row.bot_thread_ts ? String(row.bot_thread_ts) : null,
      lastSourceCommentId: row.last_source_comment_id ? String(row.last_source_comment_id) : null,
      priority: (row.priority ? String(row.priority) : 'medium') as Task['priority'],
      activeRunId: row.active_run_id ? String(row.active_run_id) : null,
      lockPid: typeof row.lock_pid === 'number' ? row.lock_pid : null,
      conversationId: repaired.conversationId,
      worktreePath: row.worktree_path ? String(row.worktree_path) : null,
      branchName: row.branch_name ? String(row.branch_name) : null,
      questions: safeJsonParse<AgentQuestion[] | null>(row.questions_json, null),
      planLines: safeJsonParse<string[] | null>(row.plan_lines_json, null),
      deliverable: repaired.deliverable,
      attachments: safeJsonParse<TaskAttachment[]>(row.attachments_json, []),
      lastError: row.last_error ? String(row.last_error) : null,
      archivedAt: row.archived_at ? String(row.archived_at) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listTasks(): Task[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC, created_at DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToTask(r));
  }

  getTask(id: string): Task | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToTask(row) : null;
  }

  getTaskBySource(sourceKind: SourceKind, sourceId: string): Task | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE source_kind = ? AND source_id = ? LIMIT 1')
      .get(sourceKind, sourceId) as Record<string, unknown> | undefined;
    return row ? this.rowToTask(row) : null;
  }

  getTaskByBotThread(channelId: string, threadTs: string): Task | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE bot_channel_id = ? AND bot_thread_ts = ?
         ORDER BY CASE WHEN status != 'done' THEN 0 ELSE 1 END, created_at DESC
         LIMIT 1`,
      )
      .get(channelId, threadTs) as Record<string, unknown> | undefined;
    return row ? this.rowToTask(row) : null;
  }

  getNextReadyTask(): Task | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE status = 'ready' AND active_run_id IS NULL
         ORDER BY updated_at ASC, created_at ASC
         LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined;
    return row ? this.rowToTask(row) : null;
  }

  createTask(input: CreateTaskInput): Task {
    const id = crypto.randomBytes(6).toString('hex');
    const now = nowIso();
    const status = input.status ?? 'todo';
    const projectName = input.projectName?.trim() || null;

    this.db
      .prepare(
        `INSERT INTO tasks (
          id, title, description, status, project_name, execution_mode, coordinator_agent_id,
          source_kind, source_id, source_url, bot_channel_id, bot_thread_ts, priority, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title.trim(),
        (input.description ?? '').trim(),
        status,
        projectName,
        input.executionMode ?? 'auto',
        input.coordinatorAgentId ?? null,
        input.sourceKind ?? 'local',
        input.sourceId ?? null,
        input.sourceUrl ?? null,
        input.botChannelId ?? null,
        input.botThreadTs ?? null,
        input.priority ?? 'medium',
        now,
        now,
      );

    this.addEvent(id, null, 'system', `任务已登记（来源：${input.sourceKind ?? 'local'}，初始状态：${status}）`, null);
    return this.getTask(id)!;
  }

  /**
   * Atomically finds an existing external-sourced task or creates it in one transaction,
   * preventing UNIQUE(source_kind, source_id) races between Slack Bot, Notion Poller, and REST API.
   */
  findOrCreateSourceTask(input: CreateTaskInput): { task: Task; created: boolean } {
    if (!input.sourceKind || !input.sourceId) {
      return { task: this.createTask(input), created: true };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getTaskBySource(input.sourceKind, input.sourceId);
      if (existing) {
        const sets: string[] = [];
        const params: (string | null)[] = [];
        if (input.botChannelId && !existing.botChannelId) {
          sets.push('bot_channel_id = ?');
          params.push(input.botChannelId);
        }
        if (input.botThreadTs && !existing.botThreadTs) {
          sets.push('bot_thread_ts = ?');
          params.push(input.botThreadTs);
        }
        if (input.sourceUrl && !existing.sourceUrl) {
          sets.push('source_url = ?');
          params.push(input.sourceUrl);
        }
        if (sets.length > 0) {
          sets.push('updated_at = ?');
          params.push(nowIso(), existing.id);
          this.db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        }
        this.db.exec('COMMIT');
        return { task: this.getTask(existing.id)!, created: false };
      }

      const id = crypto.randomBytes(6).toString('hex');
      const now = nowIso();
      const status = input.status ?? 'todo';
      this.db
        .prepare(
          `INSERT INTO tasks (
            id, title, description, status, project_name, execution_mode, coordinator_agent_id,
            source_kind, source_id, source_url, bot_channel_id, bot_thread_ts, priority, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.title.trim(),
          (input.description ?? '').trim(),
          status,
          input.projectName?.trim() || null,
          input.executionMode ?? 'auto',
          input.coordinatorAgentId ?? null,
          input.sourceKind,
          input.sourceId,
          input.sourceUrl ?? null,
          input.botChannelId ?? null,
          input.botThreadTs ?? null,
          input.priority ?? 'medium',
          now,
          now,
        );
      this.db
        .prepare(
          `INSERT INTO task_events (task_id, run_id, kind, content, payload_json, created_at)
           VALUES (?, NULL, 'system', ?, NULL, ?)`,
        )
        .run(id, `任务已登记（来源：${input.sourceKind}，初始状态：${status}）`, now);
      this.db.exec('COMMIT');
      return { task: this.getTask(id)!, created: true };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  updateTask(
    id: string,
    patch: UpdateTaskInput,
    options: { requireUnlocked?: boolean } = {},
  ): { task: Task | null; locked?: boolean } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getTask(id);
      if (!existing) {
        this.db.exec('ROLLBACK');
        return { task: null };
      }

      if (options.requireUnlocked && (existing.status === 'running' || existing.activeRunId !== null)) {
        this.db.exec('ROLLBACK');
        return { task: existing, locked: true };
      }

      const sets: string[] = [];
      const params: (string | number | null)[] = [];

      if (patch.title !== undefined) {
        sets.push('title = ?');
        params.push(patch.title.trim());
      }
      if (patch.description !== undefined) {
        sets.push('description = ?');
        params.push(patch.description.trim());
      }
      if (patch.status !== undefined) {
        sets.push('status = ?');
        params.push(patch.status);
      }
      if (patch.projectName !== undefined) {
        const nextProject = patch.projectName?.trim() || null;
        sets.push('project_name = ?');
        params.push(nextProject);
        if (nextProject !== existing.projectName) {
          sets.push('worktree_path = NULL', 'branch_name = NULL', 'conversation_id = NULL');
        }
      }
      if (patch.executionMode !== undefined) {
        sets.push('execution_mode = ?');
        params.push(patch.executionMode);
      }
      if (patch.coordinatorAgentId !== undefined) {
        sets.push('coordinator_agent_id = ?');
        params.push(patch.coordinatorAgentId);
      }
      if (patch.sourceKind !== undefined) {
        sets.push('source_kind = ?');
        params.push(patch.sourceKind);
      }
      if (patch.sourceId !== undefined) {
        sets.push('source_id = ?');
        params.push(patch.sourceId);
      }
      if (patch.sourceUrl !== undefined) {
        sets.push('source_url = ?');
        params.push(patch.sourceUrl);
      }
      if (patch.botChannelId !== undefined) {
        sets.push('bot_channel_id = ?');
        params.push(patch.botChannelId);
      }
      if (patch.botThreadTs !== undefined) {
        sets.push('bot_thread_ts = ?');
        params.push(patch.botThreadTs);
      }
      if (patch.lastSourceCommentId !== undefined) {
        sets.push('last_source_comment_id = ?');
        params.push(patch.lastSourceCommentId);
      }
      if (patch.priority !== undefined) {
        sets.push('priority = ?');
        params.push(patch.priority);
      }
      if (patch.conversationId !== undefined) {
        sets.push('conversation_id = ?');
        params.push(patch.conversationId);
      }
      if (patch.worktreePath !== undefined) {
        sets.push('worktree_path = ?');
        params.push(patch.worktreePath);
      }
      if (patch.branchName !== undefined) {
        sets.push('branch_name = ?');
        params.push(patch.branchName);
      }
      if (patch.questions !== undefined) {
        sets.push('questions_json = ?');
        params.push(patch.questions ? JSON.stringify(patch.questions) : null);
      }
      if (patch.planLines !== undefined) {
        sets.push('plan_lines_json = ?');
        params.push(patch.planLines ? JSON.stringify(patch.planLines) : null);
      }
      if (patch.deliverable !== undefined) {
        sets.push('deliverable_json = ?');
        params.push(patch.deliverable ? JSON.stringify(patch.deliverable) : null);
      }
      if (patch.attachments !== undefined) {
        sets.push('attachments_json = ?');
        params.push(JSON.stringify(patch.attachments));
      }
      if (patch.lastError !== undefined) {
        sets.push('last_error = ?');
        params.push(patch.lastError);
      }
      if (patch.archivedAt !== undefined) {
        sets.push('archived_at = ?');
        params.push(patch.archivedAt);
      }

      if (sets.length === 0) {
        this.db.exec('COMMIT');
        return { task: existing };
      }

      sets.push('updated_at = ?');
      params.push(nowIso());
      params.push(id);

      const guard = options.requireUnlocked
        ? " AND active_run_id IS NULL AND status != 'running'"
        : '';
      const res = this.db
        .prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?${guard}`)
        .run(...params);

      if (Number(res.changes) === 0 && options.requireUnlocked) {
        this.db.exec('ROLLBACK');
        return { task: this.getTask(id), locked: true };
      }

      this.db.exec('COMMIT');
      return { task: this.getTask(id) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteTask(id: string): boolean {
    const res = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /**
   * Auto-archives completed (`done`) unlocked tasks whose `updated_at` is older than `days` days
   * (or all unarchived `done` tasks when `days === 0` and `archiveAllDone === true`).
   */
  autoArchiveOldTasks(days: number, options: { archiveAllDone?: boolean } = {}): Task[] {
    if (!options.archiveAllDone && (!Number.isFinite(days) || days <= 0)) {
      return [];
    }
    const now = nowIso();
    const cutoff = options.archiveAllDone
      ? now
      : new Date(Date.now() - days * 86_400_000).toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidates = (
        options.archiveAllDone
          ? this.db
              .prepare(
                `SELECT id FROM tasks
                 WHERE status = 'done' AND archived_at IS NULL AND active_run_id IS NULL`,
              )
              .all()
          : this.db
              .prepare(
                `SELECT id FROM tasks
                 WHERE status = 'done' AND archived_at IS NULL AND active_run_id IS NULL AND updated_at <= ?`,
              )
              .all(cutoff)
      ) as { id: string }[];

      if (candidates.length === 0) {
        this.db.exec('COMMIT');
        return [];
      }

      const stmt = this.db.prepare('UPDATE tasks SET archived_at = ? WHERE id = ?');
      for (const row of candidates) {
        stmt.run(now, row.id);
      }
      this.db.exec('COMMIT');
      return candidates.map((r) => this.getTask(r.id)).filter((t): t is Task => t !== null);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  claimTask(taskId: string, runId: string, pid: number | null = null): Task | null {
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(
          `UPDATE tasks
           SET status = 'running',
               active_run_id = ?,
               lock_pid = ?,
               questions_json = NULL,
               last_error = NULL,
               archived_at = NULL,
               updated_at = ?
           WHERE id = ?
             AND active_run_id IS NULL
             AND status != 'running'`,
        )
        .run(runId, pid, now, taskId);

      if (Number(res.changes) !== 1) {
        this.db.exec('ROLLBACK');
        return null;
      }
      this.db.exec('COMMIT');
      return this.getTask(taskId);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  setTaskLockPid(taskId: string, runId: string, pid: number): void {
    this.db
      .prepare('UPDATE tasks SET lock_pid = ?, updated_at = ? WHERE id = ? AND active_run_id = ?')
      .run(pid, nowIso(), taskId, runId);
  }

  setTaskWorktree(taskId: string, runId: string, worktreePath: string, branchName: string): void {
    this.db
      .prepare(
        'UPDATE tasks SET worktree_path = ?, branch_name = ?, updated_at = ? WHERE id = ? AND active_run_id = ?',
      )
      .run(worktreePath, branchName, nowIso(), taskId, runId);
  }

  releaseTask(
    taskId: string,
    runId: string,
    nextStatus: Exclude<TaskStatus, 'running'>,
    patch: Omit<UpdateTaskInput, 'status'> = {},
  ): Task | null {
    const now = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT active_run_id FROM tasks WHERE id = ?')
        .get(taskId) as { active_run_id: string | null } | undefined;

      if (!row || row.active_run_id !== runId) {
        this.db.exec('ROLLBACK');
        return null;
      }

      const sets = ['status = ?', 'active_run_id = NULL', 'lock_pid = NULL', 'updated_at = ?'];
      const params: (string | number | null)[] = [nextStatus, now];

      if (patch.projectName !== undefined) {
        sets.push('project_name = ?');
        params.push(patch.projectName?.trim() || null);
      }
      if (patch.coordinatorAgentId !== undefined) {
        sets.push('coordinator_agent_id = ?');
        params.push(patch.coordinatorAgentId);
      }
      if (patch.conversationId !== undefined) {
        sets.push('conversation_id = ?');
        params.push(patch.conversationId);
      }
      if (patch.worktreePath !== undefined) {
        sets.push('worktree_path = ?');
        params.push(patch.worktreePath);
      }
      if (patch.branchName !== undefined) {
        sets.push('branch_name = ?');
        params.push(patch.branchName);
      }
      if (patch.questions !== undefined) {
        sets.push('questions_json = ?');
        params.push(patch.questions ? JSON.stringify(patch.questions) : null);
      }
      if (patch.planLines !== undefined) {
        sets.push('plan_lines_json = ?');
        params.push(patch.planLines ? JSON.stringify(patch.planLines) : null);
      }
      if (patch.deliverable !== undefined) {
        sets.push('deliverable_json = ?');
        params.push(patch.deliverable ? JSON.stringify(patch.deliverable) : null);
      }
      if (patch.lastError !== undefined) {
        sets.push('last_error = ?');
        params.push(patch.lastError);
      }
      if (patch.archivedAt !== undefined) {
        sets.push('archived_at = ?');
        params.push(patch.archivedAt);
      }

      params.push(taskId, runId);
      this.db
        .prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND active_run_id = ?`)
        .run(...params);

      this.db.exec('COMMIT');
      return this.getTask(taskId);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  recoverStaleRuns(): number {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stale = this.db
        .prepare(
          "SELECT id, active_run_id, lock_pid FROM tasks WHERE status = 'running' OR active_run_id IS NOT NULL",
        )
        .all() as { id: string; active_run_id: string | null; lock_pid: number | null }[];

      const now = nowIso();
      let recovered = 0;
      for (const item of stale) {
        // On startup activeRuns in memory is always empty, so any DB running lock belongs to a dead server instance.
        this.db
          .prepare(
            `UPDATE tasks
             SET status = 'need_input',
                 active_run_id = NULL,
                 lock_pid = NULL,
                 questions_json = NULL,
                 last_error = '上次执行因服务重启中断，单任务锁已自动释放。',
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(now, item.id);
        this.db
          .prepare(
            `UPDATE agent_runs SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status = 'running'`,
          )
          .run(now, item.id);
        this.db
          .prepare(
            `INSERT INTO task_events (task_id, run_id, kind, content, payload_json, created_at)
             VALUES (?, ?, 'system', ?, NULL, ?)`,
          )
          .run(item.id, item.active_run_id, '服务重启检测到遗留运行锁，已安全释放。', now);
        recovered += 1;
      }
      this.db.exec('COMMIT');
      return recovered;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // --- Agent Runs (Multi-Agent Dispatch Audit) ---
  createAgentRun(input: {
    id?: string;
    taskId: string;
    parentRunId?: string | null;
    agent: AgentProfile;
    objective: string;
    sessionId?: string | null;
  }): AgentRunRecord {
    const id = input.id ?? crypto.randomBytes(6).toString('hex');
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO agent_runs (
          id, task_id, parent_run_id, agent_id, agent_name, role, engine, session_id, objective, status, summary, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', '', ?)`,
      )
      .run(
        id,
        input.taskId,
        input.parentRunId ?? null,
        input.agent.id,
        input.agent.name,
        input.agent.role,
        input.agent.engine,
        input.sessionId ?? null,
        input.objective,
        now,
      );
    return this.getAgentRun(id)!;
  }

  finishAgentRun(
    runId: string,
    status: Exclude<AgentRunRecord['status'], 'running'>,
    summary: string,
    sessionId?: string | null,
  ): AgentRunRecord | null {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE agent_runs
         SET status = ?, summary = ?, session_id = COALESCE(?, session_id), finished_at = ?
         WHERE id = ?`,
      )
      .run(status, summary, sessionId ?? null, now, runId);
    return this.getAgentRun(runId);
  }

  cancelRunningAgentRuns(taskId: string, summary = '运行已停止'): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE agent_runs
         SET status = 'cancelled', summary = CASE WHEN summary = '' THEN ? ELSE summary END, finished_at = ?
         WHERE task_id = ? AND status = 'running'`,
      )
      .run(summary, now, taskId);
  }

  getAgentRun(id: string): AgentRunRecord | null {
    const row = this.db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      taskId: String(row.task_id),
      parentRunId: row.parent_run_id ? String(row.parent_run_id) : null,
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      role: String(row.role) as AgentRole,
      engine: String(row.engine) as EngineKind,
      sessionId: row.session_id ? String(row.session_id) : null,
      objective: String(row.objective ?? ''),
      status: String(row.status) as AgentRunRecord['status'],
      summary: String(row.summary ?? ''),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
    };
  }

  listAgentRuns(taskId: string): AgentRunRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_runs WHERE task_id = ? ORDER BY started_at ASC')
      .all(taskId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      taskId: String(row.task_id),
      parentRunId: row.parent_run_id ? String(row.parent_run_id) : null,
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      role: String(row.role) as AgentRole,
      engine: String(row.engine) as EngineKind,
      sessionId: row.session_id ? String(row.session_id) : null,
      objective: String(row.objective ?? ''),
      status: String(row.status) as AgentRunRecord['status'],
      summary: String(row.summary ?? ''),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
    }));
  }

  // --- Task Events ---
  addEvent(
    taskId: string,
    runId: string | null,
    kind: TaskEvent['kind'],
    content: string,
    payload: Record<string, unknown> | null = null,
  ): TaskEvent {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO task_events (task_id, run_id, kind, content, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(taskId, runId, kind, content, payload ? JSON.stringify(payload) : null, now);

    return {
      id: Number(res.lastInsertRowid),
      taskId,
      runId,
      kind,
      content,
      payload,
      createdAt: now,
    };
  }

  listEvents(taskId: string, limit = 150): TaskEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`,
      )
      .all(taskId, limit) as Record<string, unknown>[];

    return rows.map((row) => {
      let content = String(row.content);
      const kind = String(row.kind) as TaskEvent['kind'];
      if (kind === 'deliverable' && content.trim().startsWith('{') && content.includes('structured_output')) {
        const unwrapped = unwrapRawAgyDeliverable({ summary: content }, null);
        if (unwrapped.deliverable?.summary) content = unwrapped.deliverable.summary;
      }
      return {
        id: Number(row.id),
        taskId: String(row.task_id),
        runId: row.run_id ? String(row.run_id) : null,
        kind,
        content,
        payload: safeJsonParse<Record<string, unknown> | null>(row.payload_json, null),
        createdAt: String(row.created_at),
      };
    });
  }

  // --- Projects & N:M Agent Routing ---
  private getProjectAgentIds(projectName: string): string[] {
    const rows = this.db
      .prepare('SELECT agent_id FROM project_agents WHERE lower(project_name) = lower(?)')
      .all(projectName) as { agent_id: string }[];
    return rows.map((r) => r.agent_id);
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare(
        'SELECT name, path, use_worktree, engine_project_id, prefer_desktop, created_at FROM projects ORDER BY name ASC',
      )
      .all() as {
      name: string;
      path: string;
      use_worktree: number;
      engine_project_id: string | null;
      prefer_desktop: number;
      created_at: string;
    }[];

    return rows.map((r) => {
      const exists = fs.existsSync(r.path);
      return {
        name: r.name,
        path: r.path,
        exists,
        isGitRepo: exists && fs.existsSync(path.join(r.path, '.git')),
        useWorktree: Boolean(r.use_worktree),
        engineProjectId: r.engine_project_id,
        preferDesktop: Boolean(r.prefer_desktop),
        agentIds: this.getProjectAgentIds(r.name),
        createdAt: r.created_at,
      };
    });
  }

  getProject(name: string): ProjectRecord | null {
    const row = this.db
      .prepare(
        'SELECT name, path, use_worktree, engine_project_id, prefer_desktop, created_at FROM projects WHERE lower(name) = lower(?)',
      )
      .get(name.trim()) as
      | {
          name: string;
          path: string;
          use_worktree: number;
          engine_project_id: string | null;
          prefer_desktop: number;
          created_at: string;
        }
      | undefined;

    if (!row) return null;
    const exists = fs.existsSync(row.path);
    return {
      name: row.name,
      path: row.path,
      exists,
      isGitRepo: exists && fs.existsSync(path.join(row.path, '.git')),
      useWorktree: Boolean(row.use_worktree),
      engineProjectId: row.engine_project_id,
      preferDesktop: Boolean(row.prefer_desktop),
      agentIds: this.getProjectAgentIds(row.name),
      createdAt: row.created_at,
    };
  }

  upsertProject(
    name: string,
    projectPath: string,
    options: {
      allowPathOverwrite?: boolean;
      useWorktree?: boolean;
      engineProjectId?: string | null;
      preferDesktop?: boolean;
      agentIds?: string[];
    } = {},
  ): ProjectRecord {
    const cleanName = name.trim();
    const resolvedPath = path.resolve(projectPath.replace(/^~(?=$|\/)/, os.homedir()));
    const now = nowIso();
    const existing = this.getProject(cleanName);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      let storedName = cleanName;
      if (existing) {
        if (options.allowPathOverwrite === false && path.resolve(existing.path) !== resolvedPath) {
          this.db.exec('ROLLBACK');
          throw new Error(
            `已存在同名项目「${existing.name}」（指向 ${existing.path}），请先移除旧绑定或修改名称。`,
          );
        }
        storedName = existing.name;
        this.db
          .prepare(
            'UPDATE projects SET path = ?, use_worktree = ?, engine_project_id = ?, prefer_desktop = ? WHERE name = ?',
          )
          .run(
            resolvedPath,
            (options.useWorktree ?? existing.useWorktree) ? 1 : 0,
            options.engineProjectId !== undefined ? options.engineProjectId : existing.engineProjectId,
            (options.preferDesktop ?? existing.preferDesktop) ? 1 : 0,
            storedName,
          );
      } else {
        this.db
          .prepare(
            'INSERT INTO projects (name, path, use_worktree, engine_project_id, prefer_desktop, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            storedName,
            resolvedPath,
            (options.useWorktree ?? true) ? 1 : 0,
            options.engineProjectId ?? null,
            options.preferDesktop ? 1 : 0,
            now,
          );
      }

      if (Array.isArray(options.agentIds)) {
        this.db
          .prepare('DELETE FROM project_agents WHERE lower(project_name) = lower(?)')
          .run(storedName);
        const ins = this.db.prepare(
          'INSERT OR IGNORE INTO project_agents (project_name, agent_id) VALUES (?, ?)',
        );
        for (const aid of options.agentIds) {
          if (this.getAgent(aid)) ins.run(storedName, aid);
        }
      }

      this.db.exec('COMMIT');
      return this.getProject(storedName)!;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteProject(name: string): boolean {
    const res = this.db
      .prepare('DELETE FROM projects WHERE lower(name) = lower(?)')
      .run(name.trim());
    return Number(res.changes) > 0;
  }

  getProjectAgents(projectName: string | null): AgentProfile[] {
    const enabled = this.listAgents().filter((a) => a.enabled);
    if (!projectName) return enabled;
    const proj = this.getProject(projectName);
    if (!proj || proj.agentIds.length === 0) return enabled;
    const idSet = new Set(proj.agentIds);
    const assigned = enabled.filter((a) => idSet.has(a.id));
    return assigned.length > 0 ? assigned : enabled;
  }

  // --- Bot Conversation Log (lightweight observability without polluting Notion) ---
  addBotMessage(input: Omit<BotMessageRecord, 'id' | 'createdAt'>): BotMessageRecord {
    const now = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO bot_messages (
          bot_kind, channel_id, user_id, thread_ts, intent, user_text, bot_reply, task_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.botKind,
        input.channelId,
        input.userId,
        input.threadTs,
        input.intent,
        input.userText,
        input.botReply,
        input.taskId ?? null,
        now,
      );
    return {
      id: Number(res.lastInsertRowid),
      ...input,
      createdAt: now,
    };
  }

  listBotMessages(limit = 100): BotMessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM bot_messages ORDER BY id DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      botKind: String(r.bot_kind) as BotMessageRecord['botKind'],
      channelId: String(r.channel_id ?? ''),
      userId: String(r.user_id ?? ''),
      threadTs: String(r.thread_ts ?? ''),
      intent: String(r.intent) as BotMessageRecord['intent'],
      userText: String(r.user_text ?? ''),
      botReply: String(r.bot_reply ?? ''),
      taskId: r.task_id ? String(r.task_id) : null,
      createdAt: String(r.created_at),
    }));
  }

  // --- Settings ---
  hasSetting(key: keyof AppSettings): boolean {
    const row = this.db.prepare('SELECT 1 FROM settings WHERE key = ?').get(key);
    return Boolean(row);
  }

  getSettings(): AppSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as {
      key: string;
      value: string;
    }[];
    const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    for (const row of rows) {
      merged[row.key] = safeJsonParse(row.value, row.value);
    }
    // Migrate legacy v0.1 key `newProjectRoot` smoothly
    if (!this.hasSetting('defaultProjectRoot') && typeof merged.newProjectRoot === 'string') {
      merged.defaultProjectRoot = merged.newProjectRoot;
    }
    if (!this.hasSetting('slackWebhookEnabled') && typeof merged.slackEnabled === 'boolean') {
      merged.slackWebhookEnabled = merged.slackEnabled;
    }
    return merged as unknown as AppSettings;
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const skip = new Set([
      'notionTokenConfigured',
      'slackAppTokenConfigured',
      'slackBotTokenConfigured',
      'slackWebhookConfigured',
    ]);
    const stmt = this.db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    for (const [key, val] of Object.entries(patch)) {
      if (val === undefined || skip.has(key)) continue;
      stmt.run(key, JSON.stringify(val));
    }
    return this.getSettings();
  }
}
