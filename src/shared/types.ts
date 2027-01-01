export type TaskStatus = 'todo' | 'ready' | 'running' | 'need_input' | 'review' | 'done';

export type ExecutionMode = 'auto' | 'direct' | 'design_doc';

export type EngineKind = 'agy' | 'antigravity-app' | 'claude' | 'codex' | 'mock';

export type AgentRole =
  | 'coordinator'
  | 'developer'
  | 'tester'
  | 'reviewer'
  | 'researcher'
  | 'custom';

export type PermissionPolicy = 'request-review' | 'auto' | 'yolo';

export type SourceKind = 'notion' | 'slack' | 'feishu' | 'linear' | 'local';

export interface AgentProfile {
  id: string;
  name: string;
  role: AgentRole;
  engine: EngineKind;
  binaryPath: string;
  model: string;
  permissionPolicy: PermissionPolicy;
  sandbox: boolean;
  systemPrompt: string;
  rootDir: string;
  isDefault: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRecord {
  name: string;
  path: string;
  isGitRepo: boolean;
  exists: boolean;
  useWorktree: boolean;
  engineProjectId: string | null;
  preferDesktop: boolean;
  agentIds: string[];
  createdAt: string;
}

export type ProjectFileMediaKind = 'image' | 'video' | 'audio' | 'markdown' | 'text' | 'binary';

export interface ProjectFileEntry {
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  size: number;
  mtime: string;
  ext: string;
  mediaKind: ProjectFileMediaKind;
}

export interface ProjectFilesResponse {
  projectName: string;
  rootPath: string;
  currentDir: string;
  entries: ProjectFileEntry[];
}

export interface AntigravityDesktopProject {
  projectId: string;
  conversationCount: number;
  archivedCount?: number;
  sampleTitles: string[];
  latestUpdateTime?: string;
}

export interface QuestionOption {
  id: string;
  label: string;
  recommended?: boolean;
}

export interface AgentQuestion {
  id: string;
  prompt: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

export interface DispatchStepSpec {
  agentId: string;
  objective: string;
  constraints?: string;
}

export interface AgentDispatchPlan {
  mode: 'serial' | 'parallel';
  steps: DispatchStepSpec[];
}

export interface AgentStructuredOutcome {
  outcome: 'need_input' | 'dispatch' | 'review' | 'blocked';
  summary: string;
  questions?: AgentQuestion[];
  plan?: string[];
  dispatch?: AgentDispatchPlan;
  files?: string[];
  verification?: string;
  nextHint?: string;
}

export interface TaskDeliverable {
  summary: string;
  files?: string[];
  verification?: string;
  nextHint?: string;
  diff?: string;
  branch?: string;
  worktreePath?: string;
}

export interface TaskAttachment {
  id: string;
  taskId: string;
  originalName: string;
  storedName: string;
  mimeType: string;
  size: number;
  path: string;
  createdAt: string;
}

export interface AgentRunRecord {
  id: string;
  taskId: string;
  parentRunId: string | null;
  agentId: string;
  agentName: string;
  role: AgentRole;
  engine: EngineKind;
  sessionId: string | null;
  objective: string;
  status: 'running' | 'completed' | 'need_input' | 'failed' | 'cancelled';
  summary: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface TaskEvent {
  id: number;
  taskId: string;
  runId: string | null;
  kind: 'system' | 'user' | 'agent_log' | 'questions' | 'dispatch' | 'deliverable' | 'error';
  content: string;
  payload: Record<string, unknown> | null;
  createdAt: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  projectName: string | null;
  executionMode: ExecutionMode;
  coordinatorAgentId: string | null;
  sourceKind: SourceKind;
  sourceId: string | null;
  sourceUrl: string | null;
  botChannelId: string | null;
  botThreadTs: string | null;
  lastSourceCommentId: string | null;
  priority: 'high' | 'medium' | 'low';
  activeRunId: string | null;
  lockPid: number | null;
  conversationId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  questions: AgentQuestion[] | null;
  planLines: string[] | null;
  deliverable: TaskDeliverable | null;
  attachments: TaskAttachment[];
  lastError: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AppSettings {
  maxConcurrency: number;
  pollIntervalSeconds: number;
  autoArchiveDays: number;
  defaultProjectRoot: string;
  useWorktree: boolean;
  publicBaseUrl: string;
  // Notion Source Adapter
  notionEnabled: boolean;
  notionToken: string;
  notionTokenConfigured?: boolean;
  notionDatabaseId: string;
  notionStatusProp: string;
  notionProjectProp: string;
  notionAgentProp: string;
  // Slack Bot Adapter (Socket Mode + optional Webhook fallback)
  slackBotEnabled: boolean;
  slackAppToken: string;
  slackAppTokenConfigured?: boolean;
  slackBotToken: string;
  slackBotTokenConfigured?: boolean;
  slackDefaultChannelId: string;
  slackAllowedChannels: string[];
  slackAllowedUsers: string[];
  slackWebhookUrl: string;
  slackWebhookConfigured?: boolean;
  slackWebhookEnabled: boolean;
}

export interface EngineAvailability {
  engine: EngineKind;
  label: string;
  available: boolean;
  binaryPath: string | null;
  version: string | null;
}

export interface SourceStatus {
  kind: SourceKind;
  enabled: boolean;
  configured: boolean;
  lastPollAt: string | null;
  lastError: string | null;
  syncedCount: number;
}

export interface BotStatus {
  kind: 'slack';
  enabled: boolean;
  configured: boolean;
  connected: boolean;
  botUserId: string | null;
  botName: string | null;
  lastEventAt: string | null;
  lastError: string | null;
}

export interface RuntimeInfo {
  nodeVersion: string;
  activeRuns: number;
  activeTaskIds: string[];
  engines: EngineAvailability[];
  source: SourceStatus;
  bot: BotStatus;
}

export interface AgyModelInfo {
  id: string;
  label: string;
  family: string;
}

export interface BotMessageRecord {
  id: number;
  botKind: 'slack' | 'feishu' | 'telegram';
  channelId: string;
  userId: string;
  threadTs: string;
  intent: 'quick_chat' | 'status_query' | 'create_requirement' | 'resume_task' | 'unauthorized';
  userText: string;
  botReply: string;
  taskId: string | null;
  createdAt: string;
}

export type SseMessage =
  | { type: 'connected'; timestamp: string }
  | { type: 'task_updated'; task: Task }
  | { type: 'task_deleted'; taskId: string }
  | { type: 'task_event'; event: TaskEvent }
  | { type: 'agent_run_updated'; run: AgentRunRecord }
  | { type: 'bot_message_created'; message: BotMessageRecord }
  | { type: 'log_chunk'; taskId: string; runId: string; text: string; stream: 'stdout' | 'stderr' | 'status' }
  | { type: 'agents_updated' }
  | { type: 'projects_updated' }
  | { type: 'settings_updated' }
  | { type: 'runtime_updated' };
