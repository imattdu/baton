import type {
  AgentProfile,
  AgentRole,
  AgentRunRecord,
  AgyModelInfo,
  AntigravityDesktopProject,
  AppSettings,
  BotMessageRecord,
  BotStatus,
  EngineAvailability,
  EngineKind,
  ExecutionMode,
  PermissionPolicy,
  ProjectFileEntry,
  ProjectFilesResponse,
  ProjectRecord,
  RuntimeInfo,
  SourceStatus,
  SseMessage,
  Task,
  TaskAttachment,
  TaskEvent,
  TaskStatus,
} from '../shared/types.js';

export interface AdapterCatalogItem {
  kind: string;
  name: string;
  description: string;
  status: 'builtin' | 'planned';
}

export interface IntegrationsResponse {
  settings: AppSettings;
  sourceCatalog: AdapterCatalogItem[];
  botCatalog: AdapterCatalogItem[];
  sourceStatus: SourceStatus;
  botStatus: BotStatus;
}

export interface PickedFolder {
  path: string;
  name: string;
  isGitRepo: boolean;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : typeof data.detail === 'string' ? data.detail : `HTTP ${res.status}`);
  }
  return data as T;
}

// --- Auth & Health ---
export function fetchAuthStatus(): Promise<{ authRequired: boolean; authenticated: boolean }> {
  return request('/api/auth/status');
}

export function loginWithToken(token: string): Promise<{ ok: boolean }> {
  return request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
}

export function fetchHealth(): Promise<{ ok: boolean; runtime: RuntimeInfo }> {
  return request('/api/health');
}

// --- Tasks / Runs / Bot Log ---
export function fetchBotMessages(): Promise<{ messages: BotMessageRecord[] }> {
  return request('/api/bot-messages');
}

export function fetchTasks(): Promise<{ tasks: Task[] }> {
  return request('/api/tasks');
}

export function fetchTaskDetail(
  taskId: string,
): Promise<{ task: Task; events: TaskEvent[]; runs: AgentRunRecord[] }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}`);
}

export interface DeliverableTextPreview {
  filename: string;
  ext: string;
  size: number;
  truncated: boolean;
  content: string;
}

export function fetchDeliverableTextPreview(
  taskId: string,
  index: number,
): Promise<DeliverableTextPreview> {
  return request(
    `/api/tasks/${encodeURIComponent(taskId)}/deliverable-file?index=${index}&preview=text`,
  );
}

export function createTask(input: {
  title: string;
  description?: string;
  projectName?: string | null;
  executionMode?: ExecutionMode;
  coordinatorAgentId?: string | null;
  status?: 'todo' | 'ready';
  autoRun?: boolean;
  syncToNotion?: boolean;
}): Promise<{ task: Task; runId?: string; startWarning?: string }> {
  return request('/api/tasks', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function runTask(taskId: string): Promise<{ task: Task; runId: string }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/run`, { method: 'POST' });
}

export function cancelTask(taskId: string): Promise<{ cancelled: boolean; task: Task }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' });
}

export function respondTask(
  taskId: string,
  payload: { answers?: Record<string, string | string[]>; note?: string },
): Promise<{ task: Task; runId: string }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/respond`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function deleteTask(taskId: string): Promise<{ deleted: boolean }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
}

export function updateTask(
  taskId: string,
  patch: {
    title?: string;
    description?: string;
    status?: TaskStatus;
    projectName?: string | null;
    executionMode?: ExecutionMode;
    coordinatorAgentId?: string | null;
    autoRun?: boolean;
    archived?: boolean;
  },
): Promise<{ task: Task; runId?: string; startWarning?: string }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function uploadTaskAttachments(
  taskId: string,
  images: { name: string; dataBase64: string }[],
): Promise<{ task: Task; added: TaskAttachment[] }> {
  return request(`/api/tasks/${encodeURIComponent(taskId)}/attachments`, {
    method: 'POST',
    body: JSON.stringify({ images }),
  });
}

export function buildTaskAttachmentUrl(
  taskId: string,
  attId: string,
  download = false,
): string {
  const base = `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attId)}`;
  return download ? `${base}?download=1` : base;
}

export function archiveOldTasks(options?: {
  days?: number;
  includeAllDone?: boolean;
}): Promise<{ archivedCount: number; days: number; includeAllDone: boolean; tasks: Task[] }> {
  return request('/api/tasks/archive-old', {
    method: 'POST',
    body: JSON.stringify(options ?? {}),
  });
}

// --- Project File Explorer ---
export function fetchProjectFiles(
  projectName: string,
  dir = '',
): Promise<ProjectFilesResponse> {
  const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
  return request(`/api/projects/${encodeURIComponent(projectName)}/files${qs}`);
}

export function fetchProjectFileTextPreview(
  projectName: string,
  relPath: string,
): Promise<DeliverableTextPreview> {
  return request(
    `/api/projects/${encodeURIComponent(projectName)}/file?path=${encodeURIComponent(relPath)}&preview=text`,
  );
}

export function buildProjectFileUrl(
  projectName: string,
  relPath: string,
  download = false,
): string {
  const base = `/api/projects/${encodeURIComponent(projectName)}/file?path=${encodeURIComponent(relPath)}`;
  return download ? `${base}&download=1` : base;
}

export function createProjectEntry(
  projectName: string,
  relPath: string,
  kind: 'file' | 'dir',
  content = '',
): Promise<{ entry: ProjectFileEntry }> {
  return request(`/api/projects/${encodeURIComponent(projectName)}/files`, {
    method: 'POST',
    body: JSON.stringify({ path: relPath, kind, content }),
  });
}

export function saveProjectFile(
  projectName: string,
  relPath: string,
  content: string,
): Promise<{ entry: ProjectFileEntry }> {
  return request(`/api/projects/${encodeURIComponent(projectName)}/file`, {
    method: 'PUT',
    body: JSON.stringify({ path: relPath, content }),
  });
}

export function renameProjectEntry(
  projectName: string,
  oldPath: string,
  newPath: string,
): Promise<{ entry: ProjectFileEntry }> {
  return request(`/api/projects/${encodeURIComponent(projectName)}/file`, {
    method: 'PATCH',
    body: JSON.stringify({ path: oldPath, newPath }),
  });
}

export function deleteProjectEntry(
  projectName: string,
  relPath: string,
): Promise<{ deleted: boolean; path: string }> {
  return request(
    `/api/projects/${encodeURIComponent(projectName)}/file?path=${encodeURIComponent(relPath)}`,
    { method: 'DELETE' },
  );
}

export function uploadProjectFiles(
  projectName: string,
  dir: string,
  files: { name: string; dataBase64: string }[],
): Promise<{ entries: ProjectFileEntry[] }> {
  return request(`/api/projects/${encodeURIComponent(projectName)}/upload`, {
    method: 'POST',
    body: JSON.stringify({ dir, files }),
  });
}

// --- Agents ---
export function fetchAgents(): Promise<{ agents: AgentProfile[]; engines: EngineAvailability[] }> {
  return request('/api/agents');
}

export function fetchEngineModels(
  refresh = false,
): Promise<{ models: AgyModelInfo[]; source: 'live' | 'fallback' }> {
  return request(`/api/engines/models${refresh ? '?refresh=1' : ''}`);
}

export function fetchAntigravityDesktopProjects(): Promise<{
  available: boolean;
  projects: AntigravityDesktopProject[];
  error?: string;
}> {
  return request('/api/engines/antigravity-projects');
}

export function createAgent(input: {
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
}): Promise<{ agent: AgentProfile }> {
  return request('/api/agents', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateAgent(
  id: string,
  patch: Partial<Omit<AgentProfile, 'id' | 'createdAt' | 'updatedAt'>>,
): Promise<{ agent: AgentProfile }> {
  return request(`/api/agents/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteAgent(id: string): Promise<{ deleted: boolean }> {
  return request(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// --- Projects ---
export function fetchProjects(): Promise<{ projects: ProjectRecord[] }> {
  return request('/api/projects');
}

export function createOrBindProject(input: {
  name: string;
  path?: string;
  createDir?: boolean;
  rootDir?: string;
  agentIds?: string[];
  useWorktree?: boolean;
  engineProjectId?: string | null;
  preferDesktop?: boolean;
  overwrite?: boolean;
  syncNotion?: boolean;
}): Promise<{ project: ProjectRecord; notionSync?: { ok: boolean; detail: string } }> {
  return request('/api/projects', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateProject(
  name: string,
  patch: {
    path?: string;
    useWorktree?: boolean;
    engineProjectId?: string | null;
    preferDesktop?: boolean;
    agentIds?: string[];
  },
): Promise<{ project: ProjectRecord }> {
  return request(`/api/projects/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteProject(name: string): Promise<{ deleted: boolean }> {
  return request(`/api/projects/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

export function syncProjectsToNotion(): Promise<{ ok: boolean; detail: string; added?: string[] }> {
  return request('/api/projects/sync-notion', { method: 'POST' });
}

export function pickFolderNative(): Promise<{
  supported: boolean;
  cancelled?: boolean;
  folders?: PickedFolder[];
}> {
  return request('/api/system/pick-folder', { method: 'POST' });
}

// --- Integrations & Settings ---
export function fetchIntegrations(): Promise<IntegrationsResponse> {
  return request('/api/integrations');
}

export function updateSettings(
  patch: Partial<AppSettings>,
): Promise<{ settings: AppSettings }> {
  return request('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function testNotionConnection(draft?: {
  notionToken?: string;
  notionDatabaseId?: string;
  notionStatusProp?: string;
}): Promise<{ ok: boolean; title?: string; detail: string; properties?: string[] }> {
  return request('/api/sources/notion/test', {
    method: 'POST',
    body: JSON.stringify(draft ?? {}),
  });
}

export function triggerNotionPoll(): Promise<{
  polled: number;
  started: number;
  resumed: number;
  skipped?: boolean;
  error?: string;
}> {
  return request('/api/sources/notion/poll', { method: 'POST' });
}

export function testSlackBot(
  mode: 'socket' | 'webhook' = 'socket',
  draft?: { slackAppToken?: string; slackBotToken?: string; slackWebhookUrl?: string },
): Promise<{ ok: boolean; detail: string; botUserId?: string; botName?: string }> {
  return request('/api/bots/slack/test', {
    method: 'POST',
    body: JSON.stringify({ mode, ...(draft ?? {}) }),
  });
}

// --- Live SSE ---
export function subscribeEvents(onMessage: (msg: SseMessage) => void): () => void {
  const es = new EventSource('/api/events');
  const types: SseMessage['type'][] = [
    'connected',
    'task_updated',
    'task_deleted',
    'task_event',
    'agent_run_updated',
    'bot_message_created',
    'log_chunk',
    'agents_updated',
    'projects_updated',
    'settings_updated',
    'runtime_updated',
  ];

  const handler = (ev: MessageEvent) => {
    try {
      onMessage(JSON.parse(ev.data) as SseMessage);
    } catch {
      // Ignore malformed SSE payload
    }
  };

  for (const t of types) es.addEventListener(t, handler);
  return () => {
    for (const t of types) es.removeEventListener(t, handler);
    es.close();
  };
}
