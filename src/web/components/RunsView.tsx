import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentProfile,
  AgentRunRecord,
  AppSettings,
  BotMessageRecord,
  ExecutionMode,
  ProjectRecord,
  RuntimeInfo,
  SourceKind,
  Task,
  TaskEvent,
  TaskStatus,
} from '../../shared/types.js';
import {
  type DeliverableTextPreview,
  buildTaskAttachmentUrl,
  cancelTask,
  createTask,
  deleteTask,
  fetchDeliverableTextPreview,
  fetchTaskDetail,
  respondTask,
  runTask,
  triggerNotionPoll,
  updateSettings,
  updateTask,
  uploadTaskAttachments,
} from '../api.js';
import { CustomSelect } from './CustomSelect.js';
import { DateRangePicker, type TimePreset } from './DateRangePicker.js';
import {
  ArchiveIcon,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  ColumnsIcon,
  CopyIcon,
  CpuIcon,
  DownloadIcon,
  ExpandIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FilmIcon,
  FilterIcon,
  FolderIcon,
  ImageIcon,
  ListIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  StatusDoneIcon,
  StatusNeedInputIcon,
  StatusReviewIcon,
  StatusRunningIcon,
  StatusTodoIcon,
  StopIcon,
  TrashIcon,
} from './Icons.js';
import { MarkdownContent, stripMarkdownPreview } from './MarkdownContent.js';
import { ProjectFilesView } from './ProjectFilesView.js';

export type MonitorSubView = 'tasks' | 'bot' | 'files';

interface RunsViewProps {
  subView: MonitorSubView;
  onChangeSubView: (next: MonitorSubView) => void;
  tasks: Task[];
  botMessages: BotMessageRecord[];
  agents: AgentProfile[];
  projects: ProjectRecord[];
  runtime: RuntimeInfo | null;
  settings: AppSettings | null;
  liveLogs: Record<string, string[]>;
  detailTick: number;
  selectedTaskId: string | null;
  filesRequest?: { projectName: string; seq: number } | null;
  onSelectTask: (id: string | null) => void;
  onNotify: (
    msg: string,
    tone?: 'ok' | 'error',
    action?: { label: string; onClick: () => void },
  ) => void;
  onGoTab: (tab: 'runs' | 'agents' | 'projects' | 'integrations') => void;
  onRefresh: () => Promise<void>;
}

type ViewLayout = 'board' | 'list';
type ColumnKey = 'todo' | 'running' | 'need_input' | 'review' | 'done';
type DropTargetKey = ColumnKey | 'archived';
type ArchiveViewMode = 'active' | 'archived' | 'all';
type OpenPopover = 'projects' | 'status' | 'time' | 'source' | 'archive' | null;

interface DraftImage {
  id: string;
  name: string;
  dataBase64: string;
  previewUrl: string;
  size: number;
}

const MAX_DRAFT_IMAGES = 6;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

async function readDraftImagesFromFiles(
  fileList: FileList | File[],
  existingCount: number,
  onError: (msg: string) => void,
): Promise<DraftImage[]> {
  const files = Array.from(fileList);
  const remaining = MAX_DRAFT_IMAGES - existingCount;
  if (remaining <= 0) {
    onError(`最多可添加 ${MAX_DRAFT_IMAGES} 张图片`);
    return [];
  }
  const picked: DraftImage[] = [];
  for (const file of files) {
    if (picked.length >= remaining) {
      onError(`单次最多保留 ${MAX_DRAFT_IMAGES} 张图片，超出部分已忽略`);
      break;
    }
    if (!ALLOWED_IMAGE_MIME.has(file.type)) {
      onError(`不支持的文件类型（${file.name || file.type || '未知'}），仅支持 PNG / JPG / WebP / GIF`);
      continue;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      onError(`图片「${file.name || '截图'}」超过 10 MB，请压缩后重试`);
      continue;
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    }).catch(() => '');
    if (!dataUrl) continue;
    const ext =
      file.type === 'image/png'
        ? 'png'
        : file.type === 'image/webp'
          ? 'webp'
          : file.type === 'image/gif'
            ? 'gif'
            : 'jpg';
    const fallbackName = `screenshot-${Date.now().toString(36)}.${ext}`;
    picked.push({
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name: file.name?.trim() || fallbackName,
      dataBase64: dataUrl,
      previewUrl: dataUrl,
      size: file.size,
    });
  }
  return picked;
}

type PreviewOverlayState =
  | { kind: 'image'; src: string; downloadUrl: string; filename: string }
  | { kind: 'video'; taskId: string; index: number; filename: string; fullPath: string }
  | {
      kind: 'file';
      taskId: string;
      index: number;
      filename: string;
      fullPath: string;
      loading: boolean;
      error?: string;
      data?: DeliverableTextPreview;
    };

const STATUS_META: Record<TaskStatus, { label: string; dot: string; pulse?: boolean }> = {
  todo: { label: '待执行', dot: 'var(--text-muted)' },
  ready: { label: '待执行', dot: 'var(--dot-running)' },
  running: { label: '进行中', dot: 'var(--dot-running)', pulse: true },
  need_input: { label: '待拍板', dot: 'var(--dot-warn)' },
  review: { label: '待验收', dot: 'var(--dot-ok)' },
  done: { label: '已完成', dot: 'var(--text-muted)' },
};

const BOARD_COLUMNS: {
  key: ColumnKey;
  label: string;
  color: string;
  statuses: TaskStatus[];
  dropStatus: TaskStatus;
  dropCue: string;
}[] = [
  {
    key: 'todo',
    label: '待执行',
    color: 'var(--text-muted)',
    statuses: ['todo', 'ready'],
    dropStatus: 'todo',
    dropCue: '移入待执行',
  },
  {
    key: 'running',
    label: '进行中',
    color: 'var(--text-primary)',
    statuses: ['running'],
    dropStatus: 'running',
    dropCue: '立即启动执行',
  },
  {
    key: 'need_input',
    label: '待拍板',
    color: 'var(--dot-warn)',
    statuses: ['need_input'],
    dropStatus: 'need_input',
    dropCue: '移入待拍板',
  },
  {
    key: 'review',
    label: '待验收',
    color: 'var(--dot-ok)',
    statuses: ['review'],
    dropStatus: 'review',
    dropCue: '移入待验收',
  },
  {
    key: 'done',
    label: '已完成',
    color: 'var(--text-muted)',
    statuses: ['done'],
    dropStatus: 'done',
    dropCue: '标记为已完成',
  },
];

const TIME_PRESET_LABEL: Record<TimePreset, string> = {
  all: '全部时间',
  today: '今天',
  '3d': '近 3 天',
  '7d': '近 7 天',
  '30d': '近 30 天',
  custom: '自定义日期',
};

const SOURCE_OPTIONS: { key: SourceKind; label: string }[] = [
  { key: 'notion', label: 'Notion' },
  { key: 'slack', label: 'Slack' },
  { key: 'local', label: '控制台' },
];

const SOURCE_LABEL: Record<string, string> = {
  notion: 'Notion',
  slack: 'Slack',
  feishu: '飞书',
  linear: 'Linear',
  local: '控制台',
};

const ROLE_LABEL: Record<string, string> = {
  coordinator: '主控编排',
  developer: '开发',
  tester: '测试',
  reviewer: '审查',
  researcher: '调研',
  custom: '自定义',
};

const RUN_STATUS_LABEL: Record<AgentRunRecord['status'], { label: string; dot: string }> = {
  running: { label: '执行中', dot: 'var(--dot-running)' },
  completed: { label: '已完成', dot: 'var(--dot-ok)' },
  need_input: { label: '待拍板', dot: 'var(--dot-warn)' },
  failed: { label: '受阻', dot: 'var(--dot-danger)' },
  cancelled: { label: '已停止', dot: 'var(--text-muted)' },
};

const INTENT_META: Record<BotMessageRecord['intent'], { label: string; dot: string }> = {
  quick_chat: { label: '轻量问答 · 未建卡', dot: 'var(--text-muted)' },
  status_query: { label: '进度查询', dot: 'var(--text-muted)' },
  create_requirement: { label: '已建需求', dot: 'var(--dot-ok)' },
  resume_task: { label: '线程续跑', dot: 'var(--dot-ok)' },
  unauthorized: { label: '白名单拦截', dot: 'var(--dot-danger)' },
};

function renderColumnStatusIcon(key: ColumnKey, isActiveRunning = false) {
  if (key === 'todo') {
    return <StatusTodoIcon className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--text-muted)' }} />;
  }
  if (key === 'running') {
    return (
      <StatusRunningIcon
        className={`w-[15px] h-[15px] shrink-0 ${isActiveRunning ? 'animate-spin' : ''}`}
        style={{ color: 'var(--text-primary)' }}
      />
    );
  }
  if (key === 'need_input') {
    return <StatusNeedInputIcon className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--dot-warn)' }} />;
  }
  if (key === 'review') {
    return <StatusReviewIcon className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--dot-ok)' }} />;
  }
  return <StatusDoneIcon className="w-[15px] h-[15px] shrink-0" style={{ color: 'var(--text-muted)' }} />;
}

function readInitialLayout(): ViewLayout {
  try {
    const saved = localStorage.getItem('agent-inbox-runs-layout');
    if (saved === 'list' || saved === 'board') return saved;
  } catch {
    // ignore storage error
  }
  return 'board';
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function formatCompactTime(iso: string | null): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    const now = new Date();
    const isToday =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (isToday) {
      return new Intl.DateTimeFormat('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(d);
    }
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch {
    return iso;
  }
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function shortFilename(raw: string): string {
  const parts = raw.split(/[/\\]/);
  return parts[parts.length - 1] || raw;
}

function isImagePath(raw: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(raw.trim());
}

function isVideoPath(raw: string): boolean {
  return /\.(mp4|webm|mov|m4v)$/i.test(raw.trim());
}

function isAudioPath(raw: string): boolean {
  return /\.(mp3|wav|m4a|ogg)$/i.test(raw.trim());
}

function cleanDisplayTitle(title: string, projectName: string | null): string {
  const t = title.trim();
  if (!projectName) return t;
  const escaped = projectName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stripped = t.replace(new RegExp(`^\\[${escaped}\\]\\s*`, 'i'), '').trim();
  return stripped || t;
}

function buildDeliverableUrl(taskId: string, index: number, download = false): string {
  const base = `/api/tasks/${encodeURIComponent(taskId)}/deliverable-file?index=${index}`;
  return download ? `${base}&download=1` : base;
}

function statusToColumnKey(status: TaskStatus): ColumnKey {
  if (status === 'todo' || status === 'ready') return 'todo';
  return status;
}

function matchesTimeRange(
  iso: string,
  preset: TimePreset,
  customStart: string,
  customEnd: string,
): boolean {
  if (preset === 'all') return true;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return true;
  const now = new Date();
  if (preset === 'today') {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return ts >= startOfToday;
  }
  if (preset === '3d') return ts >= Date.now() - 3 * 86_400_000;
  if (preset === '7d') return ts >= Date.now() - 7 * 86_400_000;
  if (preset === '30d') return ts >= Date.now() - 30 * 86_400_000;
  if (preset === 'custom') {
    if (customStart) {
      const s = new Date(`${customStart}T00:00:00`).getTime();
      if (!Number.isNaN(s) && ts < s) return false;
    }
    if (customEnd) {
      const e = new Date(`${customEnd}T23:59:59.999`).getTime();
      if (!Number.isNaN(e) && ts > e) return false;
    }
    return true;
  }
  return true;
}

function renderFormattedText(text: string) {
  const tokenRe = /(`[^`]+`|\/(?:Users|home|var|tmp|opt|Volumes)\/[A-Za-z0-9._~/-]+)/g;
  const parts = text.split(tokenRe);
  return parts.map((part, i) => {
    if (!part) return null;
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const inner = part.slice(1, -1);
      const isLongPath = inner.startsWith('/') && inner.length > 24;
      const display = isLongPath ? shortFilename(inner) : inner;
      return (
        <code key={i} title={isLongPath ? inner : undefined} className="md-inline-code">
          {display}
        </code>
      );
    }
    if (/^\/(?:Users|home|var|tmp|opt|Volumes)\//.test(part)) {
      const cleanPath = part.replace(/[.,;:)）\]。，；：]+$/, '');
      const trailing = part.slice(cleanPath.length);
      return (
        <span key={i}>
          <code title={cleanPath} className="md-inline-code">
            {shortFilename(cleanPath)}
          </code>
          {trailing}
        </span>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

function parseUserConfirmationPairs(raw: string): { question?: string; answer: string }[] {
  const lines = raw
    .split(/\r?\n|(?=\s-\s)/)
    .map((l) => l.replace(/^\s*-\s*/, '').trim())
    .filter(Boolean);
  return lines.map((line) => {
    const idx = line.indexOf('->');
    if (idx !== -1) {
      const q = line
        .slice(0, idx)
        .trim()
        .replace(/[（(][^）)]*[）)]/g, '')
        .replace(/[：:？?]+\s*$/, '')
        .trim();
      const a = line.slice(idx + 2).trim();
      return { question: q, answer: a };
    }
    return { answer: line };
  });
}

function splitVerificationPoints(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  const numbered = cleaned
    .split(/(?=(?:^|\s)\d+\.\s)/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (numbered.length > 1) return numbered;
  const semi = cleaned
    .split(/[；;]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  return semi.length > 1 ? semi : [cleaned];
}

function humanizeEvent(ev: TaskEvent): { title: string; detail?: string } | null {
  if (ev.kind === 'questions') return { title: '向你确认需求范围与方案细节', detail: ev.content };
  if (ev.kind === 'user') return { title: '收到你的确认回复并继续推进', detail: ev.content };
  if (ev.kind === 'dispatch') return { title: '主控拆分并派工给子智能体', detail: ev.content };
  if (ev.kind === 'deliverable') return { title: '完成执行与自验，等待验收', detail: ev.content };
  if (ev.kind === 'error') return { title: '执行遇到阻断', detail: ev.content };
  return null;
}

export function RunsView({
  subView,
  onChangeSubView,
  tasks,
  botMessages,
  agents,
  projects,
  settings,
  liveLogs,
  detailTick,
  selectedTaskId,
  filesRequest,
  onSelectTask,
  onNotify,
  onGoTab,
  onRefresh,
}: RunsViewProps) {
  const [layout, setLayout] = useState<ViewLayout>(readInitialLayout);

  // Rich Multi-Select & Range Filters
  const [openPopover, setOpenPopover] = useState<OpenPopover>(null);
  const [selectedProjects, setSelectedProjects] = useState<string[]>([]);
  const [projectSearch, setProjectSearch] = useState('');
  const [selectedStatuses, setSelectedStatuses] = useState<ColumnKey[]>([]);
  const [selectedSources, setSelectedSources] = useState<SourceKind[]>([]);
  const [timePreset, setTimePreset] = useState<TimePreset>('all');
  const [customStartDate, setCustomStartDate] = useState('');
  const [customEndDate, setCustomEndDate] = useState('');
  const [archiveMode, setArchiveMode] = useState<ArchiveViewMode>('active');
  const [query, setQuery] = useState('');

  // Project Files target
  const [filesProjectName, setFilesProjectName] = useState<string | null>(null);

  // Drag-and-Drop state + instant optimistic column / archive move
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const [dropTargetCol, setDropTargetCol] = useState<DropTargetKey | null>(null);
  const [optimisticStatuses, setOptimisticStatuses] = useState<Record<string, TaskStatus>>({});
  const [optimisticArchived, setOptimisticArchived] = useState<Record<string, string | null>>({});
  const [archiveColExpanded, setArchiveColExpanded] = useState(false);
  const dragEndedAtRef = useRef(0);

  const [polling, setPolling] = useState(false);
  const [savingAutoArchive, setSavingAutoArchive] = useState(false);

  // Batch Archive Confirmation Modal (with individual checkboxes so user can pick all or subset!)
  const [showArchiveModal, setShowArchiveModal] = useState(false);
  const [archivePickedIds, setArchivePickedIds] = useState<string[]>([]);
  const [archivingBatch, setArchivingBatch] = useState(false);

  // Selected task detail state
  const [detail, setDetail] = useState<{
    task: Task;
    events: TaskEvent[];
    runs: AgentRunRecord[];
  } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({});
  const [answersSig, setAnswersSig] = useState('');
  const [replyNote, setReplyNote] = useState('');
  const [replyImages, setReplyImages] = useState<DraftImage[]>([]);
  const [replyDragOver, setReplyDragOver] = useState(false);
  const replyFileInputRef = useRef<HTMLInputElement | null>(null);
  const [submittingReply, setSubmittingReply] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  // In-page Media Lightbox / Code File Preview overlay
  const [previewOverlay, setPreviewOverlay] = useState<PreviewOverlayState | null>(null);
  const [copiedFile, setCopiedFile] = useState(false);
  const [failedVideos, setFailedVideos] = useState<Record<string, boolean>>({});

  // Create Task modal state
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newProject, setNewProject] = useState('');
  const [newAgentId, setNewAgentId] = useState('');
  const [newMode, setNewMode] = useState<ExecutionMode>('auto');
  const [newSyncNotion, setNewSyncNotion] = useState(false);
  const [createImages, setCreateImages] = useState<DraftImage[]>([]);
  const [createDragOver, setCreateDragOver] = useState(false);
  const createFileInputRef = useRef<HTMLInputElement | null>(null);
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem('agent-inbox-runs-layout', layout);
    } catch {
      // ignore
    }
  }, [layout]);

  useEffect(() => {
    if (filesRequest?.projectName) {
      setFilesProjectName(filesRequest.projectName);
    }
  }, [filesRequest]);

  // Clear optimistic overrides once authoritative SSE task update arrives
  useEffect(() => {
    setOptimisticStatuses((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const [id, expected] of Object.entries(next)) {
        const real = tasks.find((t) => t.id === id);
        if (!real || real.status === expected) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setOptimisticArchived((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const [id, expected] of Object.entries(next)) {
        const real = tasks.find((t) => t.id === id);
        if (!real || Boolean(real.archivedAt) === Boolean(expected)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [tasks]);

  const effectiveTasks = useMemo(
    () =>
      tasks.map((t) => {
        const nextStatus = optimisticStatuses[t.id] ?? t.status;
        const hasOptArchive = Object.prototype.hasOwnProperty.call(optimisticArchived, t.id);
        const nextArchivedAt = hasOptArchive ? optimisticArchived[t.id] : t.archivedAt;
        if (nextStatus === t.status && nextArchivedAt === t.archivedAt) return t;
        return { ...t, status: nextStatus, archivedAt: nextArchivedAt };
      }),
    [tasks, optimisticStatuses, optimisticArchived],
  );

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const archivedCount = useMemo(
    () => effectiveTasks.filter((t) => Boolean(t.archivedAt)).length,
    [effectiveTasks],
  );
  const activeUnarchivedCount = effectiveTasks.length - archivedCount;

  // Archivable candidates: unarchived completed (done) tasks
  const archivableDoneTasks = useMemo(
    () => effectiveTasks.filter((t) => t.status === 'done' && !t.archivedAt),
    [effectiveTasks],
  );

  const archiveScopedTasks = useMemo(() => {
    if (archiveMode === 'active') return effectiveTasks.filter((t) => !t.archivedAt);
    if (archiveMode === 'archived') return effectiveTasks.filter((t) => Boolean(t.archivedAt));
    return effectiveTasks;
  }, [effectiveTasks, archiveMode]);

  const projectOptions = useMemo(() => {
    const counts = new Map<string, number>();
    let ungrouped = 0;
    for (const p of projects) counts.set(p.name, 0);
    for (const t of archiveScopedTasks) {
      if (t.projectName) {
        counts.set(t.projectName, (counts.get(t.projectName) ?? 0) + 1);
      } else {
        ungrouped += 1;
      }
    }
    const list = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => ({ key: name, label: name, count }));
    if (ungrouped > 0) {
      list.push({ key: '__none__', label: '未绑项目', count: ungrouped });
    }
    return list;
  }, [projects, archiveScopedTasks]);

  const filteredProjectOptions = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projectOptions;
    return projectOptions.filter((p) => p.label.toLowerCase().includes(q));
  }, [projectOptions, projectSearch]);

  const filteredTasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return archiveScopedTasks.filter((t) => {
      if (selectedProjects.length > 0) {
        const key = t.projectName ?? '__none__';
        if (!selectedProjects.includes(key)) return false;
      }
      if (selectedStatuses.length > 0) {
        if (!selectedStatuses.includes(statusToColumnKey(t.status))) return false;
      }
      if (selectedSources.length > 0) {
        if (!selectedSources.includes(t.sourceKind)) return false;
      }
      if (!matchesTimeRange(t.updatedAt, timePreset, customStartDate, customEndDate)) {
        return false;
      }
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        (t.projectName ?? '').toLowerCase().includes(q) ||
        (t.deliverable?.summary ?? '').toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q)
      );
    });
  }, [
    archiveScopedTasks,
    selectedProjects,
    selectedStatuses,
    selectedSources,
    timePreset,
    customStartDate,
    customEndDate,
    query,
  ]);

  const visibleColumns = useMemo(() => {
    if (selectedStatuses.length === 0) return BOARD_COLUMNS;
    return BOARD_COLUMNS.filter((c) => selectedStatuses.includes(c.key));
  }, [selectedStatuses]);

  // Archived tasks shown in the collapsible right-side `已归档` rail/column (respects project/source/time/query filters)
  const archivedRailTasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return effectiveTasks.filter((t) => {
      if (!t.archivedAt) return false;
      if (selectedProjects.length > 0) {
        const key = t.projectName ?? '__none__';
        if (!selectedProjects.includes(key)) return false;
      }
      if (selectedSources.length > 0) {
        if (!selectedSources.includes(t.sourceKind)) return false;
      }
      if (!matchesTimeRange(t.updatedAt, timePreset, customStartDate, customEndDate)) {
        return false;
      }
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        (t.projectName ?? '').toLowerCase().includes(q) ||
        (t.deliverable?.summary ?? '').toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q)
      );
    });
  }, [effectiveTasks, selectedProjects, selectedSources, timePreset, customStartDate, customEndDate, query]);

  const filteredBotMessages = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return botMessages;
    return botMessages.filter(
      (m) =>
        m.userText.toLowerCase().includes(q) ||
        m.botReply.toLowerCase().includes(q) ||
        m.userId.toLowerCase().includes(q),
    );
  }, [botMessages, query]);

  const hasAnyActiveFilter =
    selectedProjects.length > 0 ||
    selectedStatuses.length > 0 ||
    selectedSources.length > 0 ||
    timePreset !== 'all' ||
    archiveMode !== 'active' ||
    Boolean(query.trim());

  const selectedTaskFromList = useMemo(
    () => (selectedTaskId ? effectiveTasks.find((t) => t.id === selectedTaskId) ?? null : null),
    [effectiveTasks, selectedTaskId],
  );

  useEffect(() => {
    if (!selectedTaskId) {
      setDetail(null);
      setAnswers({});
      setAnswersSig('');
      setConfirmDelete(false);
      setPreviewOverlay(null);
      return;
    }
    let cancelled = false;
    setDetailLoading((prev) => prev || detail?.task.id !== selectedTaskId);
    fetchTaskDetail(selectedTaskId)
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        const nextSig = `${res.task.id}:${(res.task.questions ?? []).map((q) => q.id).join(',')}`;
        if (nextSig !== answersSig) {
          setAnswersSig(nextSig);
          const defaults: Record<string, string | string[]> = {};
          for (const q of res.task.questions ?? []) {
            const rec = q.options.find((o) => o.recommended) ?? q.options[0];
            if (rec) defaults[q.id] = q.multiSelect ? [rec.id] : rec.id;
          }
          setAnswers(defaults);
        }
      })
      .catch(() => {
        if (!cancelled) setDetail(null);
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedTaskId, selectedTaskFromList?.updatedAt, selectedTaskFromList?.archivedAt, detailTick]);

  useEffect(() => {
    setFailedVideos({});
    setReplyImages([]);
    setReplyDragOver(false);
  }, [selectedTaskId, selectedTaskFromList?.updatedAt]);

  // Layered Escape handling
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (previewOverlay) setPreviewOverlay(null);
      else if (showArchiveModal) setShowArchiveModal(false);
      else if (openPopover) setOpenPopover(null);
      else if (showCreateModal) setShowCreateModal(false);
      else if (selectedTaskId) onSelectTask(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewOverlay, showArchiveModal, openPopover, showCreateModal, selectedTaskId, onSelectTask]);

  function clearAllFilters() {
    setSelectedProjects([]);
    setSelectedStatuses([]);
    setSelectedSources([]);
    setTimePreset('all');
    setCustomStartDate('');
    setCustomEndDate('');
    setArchiveMode('active');
    setQuery('');
    setOpenPopover(null);
  }

  function toggleArrayItem<T>(list: T[], item: T): T[] {
    return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
  }

  function openBatchArchiveModal() {
    setOpenPopover(null);
    setArchivePickedIds(archivableDoneTasks.map((t) => t.id));
    setShowArchiveModal(true);
  }

  async function handleConfirmBatchArchive() {
    if (archivePickedIds.length === 0) return;
    setArchivingBatch(true);
    const idsToArchive = [...archivePickedIds];
    try {
      await Promise.all(idsToArchive.map((id) => updateTask(id, { archived: true })));
      setShowArchiveModal(false);
      setArchivePickedIds([]);
      await onRefresh();
      onNotify(`已归档 ${idsToArchive.length} 项任务`, 'ok', {
        label: '撤销',
        onClick: () => {
          void Promise.all(idsToArchive.map((id) => updateTask(id, { archived: false }))).then(() =>
            onRefresh(),
          );
        },
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '批量归档失败', 'error');
    } finally {
      setArchivingBatch(false);
    }
  }

  async function handleToggleArchive(task: Task, archived: boolean) {
    setOptimisticArchived((prev) => ({
      ...prev,
      [task.id]: archived ? new Date().toISOString() : null,
    }));
    try {
      await updateTask(task.id, { archived });
      await onRefresh();
      const label = cleanDisplayTitle(task.title, task.projectName);
      if (archived) {
        onNotify(`已归档「${label}」`, 'ok', {
          label: '撤销',
          onClick: () => {
            void updateTask(task.id, { archived: false }).then(() => onRefresh());
          },
        });
      } else {
        onNotify(`已移出归档：「${label}」`);
      }
    } catch (err) {
      setOptimisticArchived((prev) => {
        const next = { ...prev };
        delete next[task.id];
        return next;
      });
      onNotify(err instanceof Error ? err.message : '归档操作失败', 'error');
    }
  }

  async function handleDropOnArchiveRail(droppedTaskId: string) {
    setDropTargetCol(null);
    setDraggingTaskId(null);
    dragEndedAtRef.current = Date.now();
    const task = effectiveTasks.find((t) => t.id === droppedTaskId);
    if (!task || task.archivedAt) return;
    if (task.status === 'running') {
      onNotify('任务正在运行中，请先停止再归档', 'error');
      return;
    }
    await handleToggleArchive(task, true);
  }

  async function handleAutoArchiveDaysChange(days: number) {
    setSavingAutoArchive(true);
    try {
      await updateSettings({ autoArchiveDays: days });
      onNotify(days === 0 ? '已关闭自动归档' : `已设为已完成超过 ${days} 天自动归档`);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存自动归档规则失败', 'error');
    } finally {
      setSavingAutoArchive(false);
    }
  }

  async function handleDropOnColumn(col: (typeof BOARD_COLUMNS)[number], droppedTaskId: string) {
    setDropTargetCol(null);
    setDraggingTaskId(null);
    dragEndedAtRef.current = Date.now();

    const task = effectiveTasks.find((t) => t.id === droppedTaskId);
    if (!task) return;
    const wasArchived = Boolean(task.archivedAt);
    if (!wasArchived && col.statuses.includes(task.status)) return;

    const prevStatus = task.status;
    setOptimisticStatuses((prev) => ({ ...prev, [task.id]: col.dropStatus }));
    if (wasArchived) {
      setOptimisticArchived((prev) => ({ ...prev, [task.id]: null }));
    }

    try {
      if (col.key === 'running') {
        if (wasArchived) {
          await updateTask(task.id, { archived: false });
        }
        await runTask(task.id);
        onNotify(`已启动「${cleanDisplayTitle(task.title, task.projectName)}」`);
      } else {
        if (prevStatus === 'running') {
          await cancelTask(task.id);
        }
        await updateTask(task.id, {
          status: col.dropStatus,
          autoRun: false,
          ...(wasArchived ? { archived: false } : {}),
        });
        onNotify(wasArchived ? `已恢复并移至「${col.label}」` : `已移至「${col.label}」`);
      }
      await onRefresh();
    } catch (err) {
      setOptimisticStatuses((prev) => {
        const next = { ...prev };
        delete next[task.id];
        return next;
      });
      if (wasArchived) {
        setOptimisticArchived((prev) => {
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
      }
      onNotify(err instanceof Error ? err.message : '移动任务状态失败', 'error');
    }
  }

  async function handleOpenFilePreview(taskId: string, index: number, fullPath: string) {
    const filename = shortFilename(fullPath);
    if (isImagePath(fullPath)) {
      setPreviewOverlay({
        kind: 'image',
        src: buildDeliverableUrl(taskId, index),
        downloadUrl: buildDeliverableUrl(taskId, index, true),
        filename,
      });
      return;
    }
    if (isVideoPath(fullPath)) {
      setPreviewOverlay({ kind: 'video', taskId, index, filename, fullPath });
      return;
    }
    setCopiedFile(false);
    setPreviewOverlay({
      kind: 'file',
      taskId,
      index,
      filename,
      fullPath,
      loading: true,
    });
    try {
      const data = await fetchDeliverableTextPreview(taskId, index);
      setPreviewOverlay((cur) =>
        cur && cur.kind === 'file' && cur.taskId === taskId && cur.index === index
          ? { ...cur, loading: false, data }
          : cur,
      );
    } catch (err) {
      setPreviewOverlay((cur) =>
        cur && cur.kind === 'file' && cur.taskId === taskId && cur.index === index
          ? {
              ...cur,
              loading: false,
              error: err instanceof Error ? err.message : '无法加载文件预览',
            }
          : cur,
      );
    }
  }

  async function handleCopyPreviewText(content: string) {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedFile(true);
      setTimeout(() => setCopiedFile(false), 1800);
    } catch {
      onNotify('复制失败，请手动选中复制', 'error');
    }
  }

  async function handlePollNow() {
    setPolling(true);
    try {
      const res = await triggerNotionPoll();
      if (res.skipped) {
        onNotify('Notion 需求源尚未启用或未配置凭据，请先在「集成与 Bot」中开启。', 'error');
      } else {
        onNotify(`巡检完成：扫描 ${res.polled} 条，新派单 ${res.started} 条，续跑 ${res.resumed} 条`);
        await onRefresh();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '巡检失败', 'error');
    } finally {
      setPolling(false);
    }
  }

  async function handleStart(taskId: string) {
    try {
      await runTask(taskId);
      onNotify('已获取原子锁并启动运行');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '启动失败', 'error');
    }
  }

  async function handleStop(taskId: string) {
    try {
      await cancelTask(taskId);
      onNotify('已发送停止信号并释放运行锁');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '停止失败', 'error');
    }
  }

  async function handleAddCreateImages(files: FileList | File[]) {
    const added = await readDraftImagesFromFiles(files, createImages.length, (msg) =>
      onNotify(msg, 'error'),
    );
    if (added.length > 0) {
      setCreateImages((prev) => [...prev, ...added].slice(0, MAX_DRAFT_IMAGES));
    }
  }

  async function handleAddReplyImages(files: FileList | File[]) {
    const added = await readDraftImagesFromFiles(files, replyImages.length, (msg) =>
      onNotify(msg, 'error'),
    );
    if (added.length > 0) {
      setReplyImages((prev) => [...prev, ...added].slice(0, MAX_DRAFT_IMAGES));
    }
  }

  async function handleRespond(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    const hasQuestions = Boolean(detail.task.questions && Object.keys(answers).length > 0);
    if (!replyNote.trim() && !hasQuestions && replyImages.length === 0) return;
    setSubmittingReply(true);
    try {
      let attachmentHint = '';
      if (replyImages.length > 0) {
        const up = await uploadTaskAttachments(
          detail.task.id,
          replyImages.map((img) => ({ name: img.name, dataBase64: img.dataBase64 })),
        );
        attachmentHint = `（已补充 ${up.added.length} 张参考图片：${up.added
          .map((a) => a.originalName)
          .join('、')}）`;
      }
      const composedNote = [replyNote.trim(), attachmentHint].filter(Boolean).join(' ').trim();
      await respondTask(detail.task.id, {
        answers: detail.task.questions ? answers : undefined,
        note: composedNote || undefined,
      });
      setReplyNote('');
      setReplyImages([]);
      setAnswers({});
      setAnswersSig('');
      onNotify('已发送指令，正在续跑当前需求会话');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '提交失败', 'error');
    } finally {
      setSubmittingReply(false);
    }
  }

  async function handleDelete(taskId: string) {
    try {
      await deleteTask(taskId);
      onSelectTask(null);
      setConfirmDelete(false);
      onNotify('已删除运行记录');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '删除失败', 'error');
    }
  }

  async function submitNewTask(autoRun: boolean) {
    if (!newTitle.trim()) return;
    setCreating(true);
    try {
      const hasImages = createImages.length > 0;
      // When images are attached, upload them BEFORE starting the run so the agent sees attachment paths on turn 1
      const res = await createTask({
        title: newTitle.trim(),
        description: newDesc.trim(),
        projectName: newProject || null,
        coordinatorAgentId: newAgentId || null,
        executionMode: newMode,
        status: autoRun ? 'ready' : 'todo',
        autoRun: hasImages ? false : autoRun,
        syncToNotion: newSyncNotion,
      });
      if (hasImages) {
        await uploadTaskAttachments(
          res.task.id,
          createImages.map((img) => ({ name: img.name, dataBase64: img.dataBase64 })),
        );
        if (autoRun) {
          await runTask(res.task.id);
        }
      }
      setShowCreateModal(false);
      setNewTitle('');
      setNewDesc('');
      setCreateImages([]);
      onChangeSubView('tasks');
      if (autoRun) onSelectTask(res.task.id);
      onNotify(
        autoRun
          ? res.startWarning || (hasImages ? `已附 ${createImages.length} 张图并启动运行` : '已创建并启动运行')
          : '已加入「待执行」，需要时可直接拖入「进行中」启动',
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '创建任务失败', 'error');
    } finally {
      setCreating(false);
    }
  }

  const activeTask = detail?.task ?? selectedTaskFromList;
  const activeLogs = activeTask ? liveLogs[activeTask.id] ?? [] : [];
  const autoArchiveDays = settings?.autoArchiveDays ?? 14;

  const legacyTimeline = useMemo(() => {
    if (!detail || detail.runs.length > 0) return [];
    const items: { id: number; title: string; detail?: string; time: string }[] = [];
    for (const ev of detail.events) {
      const h = humanizeEvent(ev);
      if (h) items.push({ id: ev.id, ...h, time: formatTime(ev.createdAt) });
    }
    return items.slice(-6);
  }, [detail]);

  const projectTriggerLabel =
    selectedProjects.length === 0
      ? '项目'
      : selectedProjects.length === 1
        ? selectedProjects[0] === '__none__'
          ? '未绑项目'
          : selectedProjects[0]
        : `项目 (${selectedProjects.length})`;

  const statusTriggerLabel =
    selectedStatuses.length === 0
      ? '状态'
      : selectedStatuses.length === 1
        ? BOARD_COLUMNS.find((c) => c.key === selectedStatuses[0])?.label ?? '状态'
        : `状态 (${selectedStatuses.length})`;

  const timeTriggerLabel =
    timePreset === 'all'
      ? '时间'
      : timePreset === 'custom'
        ? customStartDate && customEndDate && customStartDate !== customEndDate
          ? `${customStartDate.slice(5)} ~ ${customEndDate.slice(5)}`
          : customStartDate
            ? customStartDate.slice(5)
            : '自定义'
        : TIME_PRESET_LABEL[timePreset];

  const sourceTriggerLabel =
    selectedSources.length === 0
      ? '来源'
      : selectedSources.length === 1
        ? SOURCE_LABEL[selectedSources[0]] ?? selectedSources[0]
        : `来源 (${selectedSources.length})`;

  const archiveTriggerLabel =
    archiveMode === 'active'
      ? archivedCount > 0
        ? `归档 (${archivedCount})`
        : '归档'
      : archiveMode === 'archived'
        ? `已归档 (${archivedCount})`
        : '含归档';

  // Sub-view 3: Full-height JetBrains/VS Code Project File Explorer
  if (subView === 'files') {
    return (
      <ProjectFilesView
        projects={projects}
        initialProjectName={
          filesProjectName ??
          (selectedProjects.length === 1 && selectedProjects[0] !== '__none__'
            ? selectedProjects[0]
            : null)
        }
        onNotify={(msg, tone) => onNotify(msg, tone)}
        onGoProjectsTab={() => onGoTab('projects')}
      />
    );
  }

  // Sub-view 2: Bot Conversation Log
  if (subView === 'bot') {
    return (
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <p className="text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
            Slack 闲聊问答与进度查询仅记录于此，不会污染 Notion 需求看板。
          </p>
          <div className="relative w-full sm:w-72 shrink-0 min-w-0">
            <SearchIcon
              className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索 Slack 对话内容…"
              aria-label="搜索 Bot 对话"
              className="field-input pl-9"
            />
          </div>
        </div>

        <section className="panel overflow-hidden" aria-label="Slack Bot 对话记录">
          {filteredBotMessages.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-[15px] font-medium">暂无 Bot 对话记录</p>
              <p
                className="mt-1.5 text-[13.5px] max-w-md mx-auto"
                style={{ color: 'var(--text-muted)' }}
              >
                你在 Slack 私信或 #ai-inbox 给 @ai_inbox 发出的每一条闲聊问答、进度查询与需求指令都会记录在这里。
              </p>
            </div>
          ) : (
            <div className="divide-y divide-theme">
              {filteredBotMessages.map((msg) => {
                const meta = INTENT_META[msg.intent] ?? {
                  label: msg.intent,
                  dot: 'var(--text-muted)',
                };
                const isDm = msg.channelId.startsWith('D');
                return (
                  <div key={msg.id} className="px-5 py-4 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <span className="status-dot" style={{ background: meta.dot }} />
                        <span className="text-[15px] font-medium break-words min-w-0 selectable-text">
                          {msg.userText || '（空消息）'}
                        </span>
                        <span className="chip shrink-0">{meta.label}</span>
                      </div>
                      <span
                        className="text-xs tabular-nums shrink-0"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {formatTime(msg.createdAt)}
                      </span>
                    </div>

                    {msg.botReply && (
                      <p
                        className="text-[13.5px] leading-relaxed whitespace-pre-wrap break-words pl-3.5 selectable-text"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        ↳ {msg.botReply}
                      </p>
                    )}

                    <div
                      className="pl-3.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span className="font-mono">
                        Slack · {isDm ? '私信 DM' : `频道 ${msg.channelId}`} · {msg.userId}
                      </span>
                      {msg.taskId && (
                        <button
                          type="button"
                          onClick={() => {
                            onChangeSubView('tasks');
                            onSelectTask(msg.taskId);
                          }}
                          className="inline-flex items-center gap-0.5 font-medium hover:underline cursor-pointer"
                          style={{
                            color: 'var(--text-primary)',
                            background: 'none',
                            border: 'none',
                            padding: 0,
                          }}
                        >
                          <span>查看关联任务</span>
                          <ChevronRightIcon className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    );
  }

  // Sub-view 1: Full-Height Linear-Grade Kanban Board & List Workspace
  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Single Unified Linear-Style Filter & Action Bar */}
      <div
        className="px-4 md:px-6 py-2.5 shrink-0 space-y-2 ui-chrome"
        style={{
          background: 'var(--surface)',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Left: Quiet Ghost Filter Triggers */}
          <div className="flex flex-wrap items-center gap-1">
            {openPopover && (
              <div
                className="fixed inset-0 z-20"
                onClick={() => setOpenPopover(null)}
                aria-hidden="true"
              />
            )}

            {/* 1. Project Multi-Select */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={openPopover === 'projects'}
                onClick={() => setOpenPopover((p) => (p === 'projects' ? null : 'projects'))}
                className={`filter-trigger ${selectedProjects.length > 0 ? 'filter-trigger-active' : ''}`}
              >
                <FolderIcon className="w-3.5 h-3.5 opacity-75" />
                <span>{projectTriggerLabel}</span>
                <ChevronDownIcon className="w-3 h-3 opacity-60" />
              </button>

              {openPopover === 'projects' && (
                <div className="filter-popover w-64 p-2.5 space-y-2">
                  <div className="relative">
                    <SearchIcon
                      className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                      style={{ color: 'var(--text-muted)' }}
                    />
                    <input
                      type="search"
                      autoFocus
                      value={projectSearch}
                      onChange={(e) => setProjectSearch(e.target.value)}
                      placeholder="搜索项目名…"
                      className="field-input pl-8"
                      style={{ minHeight: 32 }}
                    />
                  </div>
                  <div className="max-h-56 overflow-y-auto drawer-scroll space-y-0.5">
                    {filteredProjectOptions.length === 0 ? (
                      <p
                        className="px-2 py-4 text-center text-xs"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        没有匹配的项目
                      </p>
                    ) : (
                      filteredProjectOptions.map((opt) => {
                        const checked = selectedProjects.includes(opt.key);
                        return (
                          <label
                            key={opt.key}
                            className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[13px] cursor-pointer hover:bg-[var(--surface-hover)]"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setSelectedProjects((prev) => toggleArrayItem(prev, opt.key))
                                }
                              />
                              <span
                                className={`truncate ${opt.key === '__none__' ? '' : 'font-mono'}`}
                              >
                                {opt.label}
                              </span>
                            </span>
                            <span
                              className="text-xs tabular-nums shrink-0"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {opt.count}
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>
                  <div
                    className="pt-2 flex items-center justify-between text-xs"
                    style={{ borderTop: '1px solid var(--border)' }}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedProjects(projectOptions.map((p) => p.key))}
                      className="hover:underline cursor-pointer"
                      style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', padding: '2px 4px' }}
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedProjects([])}
                      className="hover:underline cursor-pointer"
                      style={{ background: 'none', border: 'none', color: 'var(--text-muted)', padding: '2px 4px' }}
                    >
                      清空
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* 2. Status Multi-Select */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={openPopover === 'status'}
                onClick={() => setOpenPopover((p) => (p === 'status' ? null : 'status'))}
                className={`filter-trigger ${selectedStatuses.length > 0 ? 'filter-trigger-active' : ''}`}
              >
                <FilterIcon className="w-3.5 h-3.5 opacity-75" />
                <span>{statusTriggerLabel}</span>
                <ChevronDownIcon className="w-3 h-3 opacity-60" />
              </button>

              {openPopover === 'status' && (
                <div className="filter-popover w-52 p-2.5 space-y-1">
                  {BOARD_COLUMNS.map((col) => {
                    const checked = selectedStatuses.includes(col.key);
                    const cnt = archiveScopedTasks.filter((t) =>
                      col.statuses.includes(t.status),
                    ).length;
                    return (
                      <label
                        key={col.key}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[13px] cursor-pointer hover:bg-[var(--surface-hover)]"
                      >
                        <span className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedStatuses((prev) => toggleArrayItem(prev, col.key))
                            }
                          />
                          {renderColumnStatusIcon(col.key)}
                          <span>{col.label}</span>
                        </span>
                        <span className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          {cnt}
                        </span>
                      </label>
                    );
                  })}
                  <div
                    className="pt-2 mt-1 flex items-center justify-between text-xs"
                    style={{ borderTop: '1px solid var(--border)' }}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedStatuses(['todo', 'running', 'need_input', 'review'])}
                      className="hover:underline cursor-pointer"
                      style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', padding: '2px 4px' }}
                    >
                      仅未完成
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedStatuses([])}
                      className="hover:underline cursor-pointer"
                      style={{ background: 'none', border: 'none', color: 'var(--text-muted)', padding: '2px 4px' }}
                    >
                      清空
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* 3. Custom Monochrome Calendar Date Range Picker */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={openPopover === 'time'}
                onClick={() => setOpenPopover((p) => (p === 'time' ? null : 'time'))}
                className={`filter-trigger ${timePreset !== 'all' ? 'filter-trigger-active' : ''}`}
              >
                <CalendarIcon className="w-3.5 h-3.5 opacity-75" />
                <span>{timeTriggerLabel}</span>
                <ChevronDownIcon className="w-3 h-3 opacity-60" />
              </button>

              {openPopover === 'time' && (
                <DateRangePicker
                  preset={timePreset}
                  startDate={customStartDate}
                  endDate={customEndDate}
                  onChange={({ preset, startDate, endDate }) => {
                    setTimePreset(preset);
                    setCustomStartDate(startDate);
                    setCustomEndDate(endDate);
                  }}
                  onClose={() => setOpenPopover(null)}
                />
              )}
            </div>

            {/* 4. Source Multi-Select */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={openPopover === 'source'}
                onClick={() => setOpenPopover((p) => (p === 'source' ? null : 'source'))}
                className={`filter-trigger ${selectedSources.length > 0 ? 'filter-trigger-active' : ''}`}
              >
                <span>{sourceTriggerLabel}</span>
                <ChevronDownIcon className="w-3 h-3 opacity-60" />
              </button>

              {openPopover === 'source' && (
                <div className="filter-popover w-44 p-2 space-y-0.5">
                  {SOURCE_OPTIONS.map((opt) => {
                    const checked = selectedSources.includes(opt.key);
                    return (
                      <label
                        key={opt.key}
                        className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[13px] cursor-pointer hover:bg-[var(--surface-hover)]"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedSources((prev) => toggleArrayItem(prev, opt.key))
                          }
                        />
                        <span>{opt.label}</span>
                      </label>
                    );
                  })}
                  {selectedSources.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setSelectedSources([])}
                      className="w-full mt-1 pt-1.5 text-center text-xs hover:underline cursor-pointer"
                      style={{
                        borderTop: '1px solid var(--border)',
                        background: 'none',
                        borderLeft: 'none',
                        borderRight: 'none',
                        borderBottom: 'none',
                        color: 'var(--text-muted)',
                      }}
                    >
                      清空来源
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* 5. Archive View, Auto-Archive Rules & Selective Batch Archive */}
            <div className="relative">
              <button
                type="button"
                aria-expanded={openPopover === 'archive'}
                onClick={() => setOpenPopover((p) => (p === 'archive' ? null : 'archive'))}
                className={`filter-trigger ${archiveMode !== 'active' ? 'filter-trigger-active' : ''}`}
              >
                <ArchiveIcon className="w-3.5 h-3.5 opacity-75" />
                <span>{archiveTriggerLabel}</span>
                <ChevronDownIcon className="w-3 h-3 opacity-60" />
              </button>

              {openPopover === 'archive' && (
                <div className="filter-popover w-72 p-3 space-y-3">
                  <div className="space-y-1">
                    <div className="text-[11.5px] font-medium px-1" style={{ color: 'var(--text-muted)' }}>
                      显示范围
                    </div>
                    {(
                      [
                        ['active', `未归档（${activeUnarchivedCount}）`],
                        ['archived', `仅已归档（${archivedCount}）`],
                        ['all', `全部（${effectiveTasks.length}）`],
                      ] as const
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => {
                          setArchiveMode(mode);
                          setOpenPopover(null);
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg text-left text-[13px] flex items-center justify-between cursor-pointer hover:bg-[var(--surface-hover)]"
                        style={{
                          background: archiveMode === mode ? 'var(--nav-active-bg)' : 'transparent',
                          border: 'none',
                          color: 'var(--text-primary)',
                        }}
                      >
                        <span>{label}</span>
                        {archiveMode === mode && <CheckIcon className="w-3.5 h-3.5" />}
                      </button>
                    ))}
                  </div>

                  <div
                    className="pt-2.5 space-y-2"
                    style={{ borderTop: '1px solid var(--border)' }}
                  >
                    <div className="text-[11.5px] font-medium px-1" style={{ color: 'var(--text-muted)' }}>
                      自动归档规则（已完成超过指定天数）
                    </div>
                    <div className="grid grid-cols-4 gap-1">
                      {[
                        { d: 7, label: '7 天' },
                        { d: 14, label: '14 天' },
                        { d: 30, label: '30 天' },
                        { d: 0, label: '关闭' },
                      ].map((opt) => (
                        <button
                          key={opt.d}
                          type="button"
                          disabled={savingAutoArchive}
                          onClick={() => void handleAutoArchiveDaysChange(opt.d)}
                          className={`btn btn-sm ${autoArchiveDays === opt.d ? 'btn-primary' : ''}`}
                          style={{ minHeight: 28, padding: '0 6px', fontSize: 12 }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="pt-2.5" style={{ borderTop: '1px solid var(--border)' }}>
                    <button
                      type="button"
                      className="btn btn-sm w-full"
                      disabled={archivableDoneTasks.length === 0}
                      onClick={openBatchArchiveModal}
                    >
                      <ArchiveIcon className="w-3.5 h-3.5" />
                      <span>
                        选择并归档已完成（{archivableDoneTasks.length}）
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right: Search + Layout Switcher + Poll + New */}
          <div className="flex flex-wrap items-center gap-2 ml-auto">
            <div className="relative w-44 sm:w-52 min-w-0">
              <SearchIcon
                className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                style={{ color: 'var(--text-muted)' }}
              />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索任务…"
                aria-label="搜索任务"
                className="field-input pl-8"
                style={{ minHeight: 30, padding: '4px 10px 4px 30px', fontSize: 13 }}
              />
            </div>

            <div
              className="inline-flex items-center p-0.5 rounded-lg"
              role="group"
              aria-label="切换看板或列表视图"
              style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border)' }}
            >
              <button
                type="button"
                aria-pressed={layout === 'board'}
                onClick={() => setLayout('board')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors"
                style={{
                  background: layout === 'board' ? 'var(--surface)' : 'transparent',
                  color: layout === 'board' ? 'var(--text-primary)' : 'var(--text-muted)',
                  boxShadow: layout === 'board' ? 'var(--shadow-card)' : 'none',
                  border: 'none',
                }}
                title="看板视图"
              >
                <ColumnsIcon className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">看板</span>
              </button>
              <button
                type="button"
                aria-pressed={layout === 'list'}
                onClick={() => setLayout('list')}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors"
                style={{
                  background: layout === 'list' ? 'var(--surface)' : 'transparent',
                  color: layout === 'list' ? 'var(--text-primary)' : 'var(--text-muted)',
                  boxShadow: layout === 'list' ? 'var(--shadow-card)' : 'none',
                  border: 'none',
                }}
                title="列表视图"
              >
                <ListIcon className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">列表</span>
              </button>
            </div>

            <button type="button" className="btn btn-sm" onClick={handlePollNow} disabled={polling}>
              <RefreshIcon className={`w-3.5 h-3.5 ${polling ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{polling ? '巡检中…' : '巡检'}</span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setShowCreateModal(true)}
            >
              <PlusIcon className="w-3.5 h-3.5" />
              <span>新建需求</span>
            </button>
          </div>
        </div>

        {/* Active Filter Chips Strip (only when active) */}
        {hasAnyActiveFilter && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs pt-0.5">
            <span style={{ color: 'var(--text-muted)' }}>
              已筛选 <strong style={{ color: 'var(--text-primary)' }}>{filteredTasks.length}</strong> 条
            </span>

            {selectedProjects.map((p) => (
              <button
                key={`fp-${p}`}
                type="button"
                onClick={() => setSelectedProjects((prev) => prev.filter((x) => x !== p))}
                className="chip cursor-pointer hover:opacity-80"
                style={{ border: '1px solid var(--border)' }}
              >
                <span>项目: {p === '__none__' ? '未绑项目' : p}</span>
                <CloseIcon className="w-3 h-3" />
              </button>
            ))}

            {selectedStatuses.map((s) => (
              <button
                key={`fs-${s}`}
                type="button"
                onClick={() => setSelectedStatuses((prev) => prev.filter((x) => x !== s))}
                className="chip cursor-pointer hover:opacity-80"
                style={{ border: '1px solid var(--border)' }}
              >
                <span>状态: {BOARD_COLUMNS.find((c) => c.key === s)?.label ?? s}</span>
                <CloseIcon className="w-3 h-3" />
              </button>
            ))}

            {timePreset !== 'all' && (
              <button
                type="button"
                onClick={() => {
                  setTimePreset('all');
                  setCustomStartDate('');
                  setCustomEndDate('');
                }}
                className="chip cursor-pointer hover:opacity-80"
                style={{ border: '1px solid var(--border)' }}
              >
                <span>时间: {timeTriggerLabel}</span>
                <CloseIcon className="w-3 h-3" />
              </button>
            )}

            {selectedSources.map((src) => (
              <button
                key={`fsrc-${src}`}
                type="button"
                onClick={() => setSelectedSources((prev) => prev.filter((x) => x !== src))}
                className="chip cursor-pointer hover:opacity-80"
                style={{ border: '1px solid var(--border)' }}
              >
                <span>来源: {SOURCE_LABEL[src] ?? src}</span>
                <CloseIcon className="w-3 h-3" />
              </button>
            ))}

            {archiveMode !== 'active' && (
              <button
                type="button"
                onClick={() => setArchiveMode('active')}
                className="chip cursor-pointer hover:opacity-80"
                style={{ border: '1px solid var(--border)' }}
              >
                <span>{archiveMode === 'archived' ? '仅已归档' : '全部（含归档）'}</span>
                <CloseIcon className="w-3 h-3" />
              </button>
            )}

            <button
              type="button"
              onClick={clearAllFilters}
              className="ml-1 text-xs hover:underline cursor-pointer"
              style={{ background: 'none', border: 'none', color: 'var(--text-muted)', padding: '2px 4px' }}
            >
              清空全部
            </button>
          </div>
        )}
      </div>

      {/* Main Workspace Canvas: Unified Smooth 2D-Scroll Notion/Linear Kanban (spacious 288px+ columns, ZERO per-column scrollbars!) */}
      {layout === 'board' ? (
        <div className="flex-1 min-h-0 overflow-auto board-scroll-canvas">
          <div className="flex flex-col md:inline-flex md:flex-row md:min-w-full md:min-h-full items-stretch gap-3.5 p-4 md:p-5">
            <section
              aria-label="可拖拽多列任务看板"
              className="flex flex-col md:flex-row md:flex-1 gap-3.5 items-stretch"
            >
              {visibleColumns.map((col) => {
                const colTasks = filteredTasks.filter((t) => col.statuses.includes(t.status));
                const isDropOver = dropTargetCol === col.key;
                const isDraggingAny = Boolean(draggingTaskId);

                return (
                  <div
                    key={col.key}
                    className={`kanban-col w-full md:w-[292px] md:min-w-[288px] md:flex-1 shrink-0 ${
                      isDropOver ? 'kanban-col-drop' : ''
                    }`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dropTargetCol !== col.key) setDropTargetCol(col.key);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        if (dropTargetCol === col.key) setDropTargetCol(null);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      const taskId = e.dataTransfer.getData('text/plain') || draggingTaskId;
                      if (taskId) void handleDropOnColumn(col, taskId);
                    }}
                  >
                    {/* Column Header */}
                    <div className="flex items-center justify-between px-1.5 pb-1 shrink-0 ui-chrome">
                      <div className="flex items-center gap-2 min-w-0">
                        {renderColumnStatusIcon(col.key, col.key === 'running' && colTasks.length > 0)}
                        <h2 className="text-[13.5px] font-semibold tracking-tight truncate">
                          {col.label}
                        </h2>
                        <span
                          className="text-xs font-medium tabular-nums"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {colTasks.length}
                        </span>
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {col.key === 'todo' && (
                          <button
                            type="button"
                            onClick={() => setShowCreateModal(true)}
                            className="btn btn-ghost btn-sm"
                            style={{ minHeight: 26, padding: '0 6px' }}
                            title="添加待执行需求"
                            aria-label="添加待执行需求"
                          >
                            <PlusIcon className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {col.key === 'done' && archivableDoneTasks.length > 0 && (
                          <button
                            type="button"
                            onClick={openBatchArchiveModal}
                            className="btn btn-ghost btn-sm"
                            style={{ minHeight: 26, padding: '0 7px', fontSize: 12 }}
                            title="勾选并归档已完成任务"
                          >
                            <ArchiveIcon className="w-3.5 h-3.5" />
                            <span>归档</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Unified Flow Card List (No nested vertical scrollbar — whole board glides cleanly!) */}
                    <div className="flex-1 space-y-2.5 pb-2">
                      {isDraggingAny && (
                        <div
                          className="rounded-lg px-3 py-2 text-center text-xs font-medium ui-chrome transition-colors"
                          style={{
                            background: isDropOver ? 'var(--btn-primary-bg)' : 'var(--surface)',
                            color: isDropOver ? 'var(--btn-primary-fg)' : 'var(--text-muted)',
                            border: `1px dashed ${isDropOver ? 'var(--btn-primary-bg)' : 'var(--border-strong)'}`,
                          }}
                        >
                          {isDropOver ? `松手 · ${col.dropCue}` : col.dropCue}
                        </div>
                      )}

                      {colTasks.map((task) => {
                        const coord = task.coordinatorAgentId
                          ? agentMap.get(task.coordinatorAgentId)
                          : null;
                        const files = task.deliverable?.files ?? [];
                        const firstImgIdx = files.findIndex((f) => isImagePath(f));
                        const firstVideoIdx = files.findIndex((f) => isVideoPath(f));
                        const firstAttachment = task.attachments[0] ?? null;
                        const cleanSummary = task.lastError
                          ? `受阻：${task.lastError}`
                          : task.deliverable?.summary
                            ? stripMarkdownPreview(task.deliverable.summary)
                            : task.status === 'running'
                              ? `${liveLogs[task.id]?.slice(-1)[0] || `${coord?.name ?? '主控调度官'} 正在处理中…`}`
                              : task.description.trim()
                                ? stripMarkdownPreview(task.description)
                                : `${coord?.name ?? '默认主控'} · #${task.id.slice(0, 6)}`;
                        const isSelected = selectedTaskId === task.id;
                        const isDragging = draggingTaskId === task.id;

                        return (
                          <article
                            key={task.id}
                            draggable
                            onDragStart={(e) => {
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', task.id);
                              setDraggingTaskId(task.id);
                            }}
                            onDragEnd={() => {
                              setDraggingTaskId(null);
                              setDropTargetCol(null);
                              dragEndedAtRef.current = Date.now();
                            }}
                            className={`group kanban-card overflow-hidden cursor-grab active:cursor-grabbing ${
                              isDragging ? 'kanban-card-dragging' : ''
                            }`}
                            style={{
                              borderColor: isSelected ? 'var(--text-primary)' : undefined,
                            }}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                if (Date.now() - dragEndedAtRef.current < 160) return;
                                onSelectTask(task.id);
                              }}
                              className="w-full text-left block cursor-pointer"
                              style={{ background: 'none', border: 'none', padding: 0 }}
                            >
                              {firstImgIdx !== -1 ? (
                                <div
                                  className="w-full overflow-hidden"
                                  style={{ background: 'var(--surface-subtle)' }}
                                >
                                  <img
                                    src={buildDeliverableUrl(task.id, firstImgIdx)}
                                    alt={shortFilename(files[firstImgIdx])}
                                    loading="lazy"
                                    draggable={false}
                                    className="w-full aspect-[16/9] max-h-[120px] object-cover block"
                                  />
                                </div>
                              ) : firstVideoIdx !== -1 ? (
                                <div
                                  className="px-3 py-2 flex items-center gap-1.5 text-xs font-mono min-w-0"
                                  style={{
                                    background: 'var(--code-bg)',
                                    color: 'var(--code-fg)',
                                  }}
                                >
                                  <FilmIcon className="w-3.5 h-3.5 shrink-0" />
                                  <span className="truncate min-w-0">
                                    {shortFilename(files[firstVideoIdx])}
                                  </span>
                                </div>
                              ) : firstAttachment ? (
                                <div
                                  className="relative w-full overflow-hidden"
                                  style={{ background: 'var(--surface-subtle)' }}
                                >
                                  <img
                                    src={buildTaskAttachmentUrl(task.id, firstAttachment.id)}
                                    alt={firstAttachment.originalName}
                                    loading="lazy"
                                    draggable={false}
                                    className="w-full aspect-[16/9] max-h-[120px] object-cover block"
                                  />
                                  {task.attachments.length > 1 && (
                                    <span
                                      className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded text-[11px] font-medium tabular-nums"
                                      style={{
                                        background: 'rgba(10, 10, 10, 0.7)',
                                        color: '#FAFAFA',
                                      }}
                                    >
                                      {task.attachments.length} 图
                                    </span>
                                  )}
                                </div>
                              ) : null}

                              <div className="px-3.5 pt-3 pb-2 space-y-1.5">
                                <div className="flex items-start justify-between gap-2">
                                  <h3
                                    className="text-[14.5px] font-semibold leading-snug line-clamp-2 break-words min-w-0"
                                    style={{ color: 'var(--text-primary)' }}
                                  >
                                    {cleanDisplayTitle(task.title, task.projectName)}
                                  </h3>
                                  {task.archivedAt && (
                                    <span className="chip shrink-0" style={{ fontSize: 11 }}>
                                      已归档
                                    </span>
                                  )}
                                </div>

                                <p
                                  className="text-[13px] leading-[1.55] line-clamp-2 break-words"
                                  style={{
                                    color: task.lastError
                                      ? 'var(--danger-text)'
                                      : 'var(--text-secondary)',
                                  }}
                                >
                                  {cleanSummary}
                                </p>
                              </div>
                            </button>

                            <div className="relative px-3.5 pb-3 pt-1 flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0 overflow-hidden">
                                {task.projectName && (
                                  <span className="chip font-mono shrink-0">{task.projectName}</span>
                                )}
                                <span
                                  className="text-[12px] tabular-nums whitespace-nowrap"
                                  style={{ color: 'var(--text-muted)' }}
                                  title={`${SOURCE_LABEL[task.sourceKind] ?? task.sourceKind} · ${formatTime(task.updatedAt)}`}
                                >
                                  {formatCompactTime(task.updatedAt)}
                                </span>
                                {task.attachments.length > 0 && (firstImgIdx !== -1 || firstVideoIdx !== -1) && (
                                  <span
                                    className="inline-flex items-center gap-0.5 text-[11px] tabular-nums shrink-0"
                                    style={{ color: 'var(--text-muted)' }}
                                    title={`附带 ${task.attachments.length} 张参考图片`}
                                  >
                                    <ImageIcon className="w-3 h-3" />
                                    <span>{task.attachments.length}</span>
                                  </span>
                                )}
                              </div>

                              {task.status === 'running' ? (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-danger shrink-0"
                                  style={{ minHeight: 26, padding: '0 8px' }}
                                  onClick={() => void handleStop(task.id)}
                                  aria-label={`停止 ${task.title}`}
                                >
                                  <StopIcon className="w-3 h-3" />
                                  <span>停止</span>
                                </button>
                              ) : task.archivedAt ? (
                                <button
                                  type="button"
                                  className="btn btn-sm shrink-0"
                                  style={{ minHeight: 26, padding: '0 8px', fontSize: 12 }}
                                  onClick={() => void handleToggleArchive(task, false)}
                                >
                                  恢复
                                </button>
                              ) : (
                                <div
                                  className="flex items-center gap-0.5 shrink-0 sm:absolute sm:right-2.5 sm:bottom-2.5 sm:px-1 sm:py-0.5 sm:rounded-lg sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 transition-opacity"
                                  style={{ background: 'var(--surface)' }}
                                >
                                  {task.status === 'done' && (
                                    <button
                                      type="button"
                                      className="btn btn-ghost btn-sm"
                                      style={{ minHeight: 26, padding: '0 6px' }}
                                      onClick={() => void handleToggleArchive(task, true)}
                                      aria-label={`归档 ${task.title}`}
                                      title="归档（可撤销）"
                                    >
                                      <ArchiveIcon className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    style={{ minHeight: 26, padding: '0 6px' }}
                                    onClick={() => void handleStart(task.id)}
                                    aria-label={`运行 ${task.title}`}
                                    title={task.status === 'todo' ? '立即执行' : '重新运行'}
                                  >
                                    <PlayIcon className="w-3 h-3" />
                                  </button>
                                </div>
                              )}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </section>

            {/* Notion-Style Collapsible 6th Column: 已归档 (same spacious 292px width, zero nested scrollbar!) */}
            {archiveMode === 'active' && (
              archiveColExpanded ? (
                <aside
                  aria-label="已归档任务列"
                  className={`kanban-col w-full md:w-[292px] md:min-w-[288px] shrink-0 ${
                    dropTargetCol === 'archived' ? 'kanban-col-drop' : ''
                  }`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dropTargetCol !== 'archived') setDropTargetCol('archived');
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      if (dropTargetCol === 'archived') setDropTargetCol(null);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const taskId = e.dataTransfer.getData('text/plain') || draggingTaskId;
                    if (taskId) void handleDropOnArchiveRail(taskId);
                  }}
                >
                  <div className="flex items-center justify-between px-1.5 pb-1 shrink-0 ui-chrome">
                    <div className="flex items-center gap-2 min-w-0">
                      <ArchiveIcon
                        className="w-[15px] h-[15px] shrink-0"
                        style={{ color: 'var(--text-muted)' }}
                      />
                      <h2 className="text-[13.5px] font-semibold tracking-tight truncate">
                        已归档
                      </h2>
                      <span
                        className="text-xs font-medium tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {archivedRailTasks.length}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => setArchiveColExpanded(false)}
                      className="btn btn-ghost btn-sm shrink-0"
                      style={{ minHeight: 26, padding: '0 7px', fontSize: 12 }}
                      title="收起已归档列"
                    >
                      <span>收起</span>
                      <ChevronRightIcon className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="flex-1 space-y-2.5 pb-2">
                    {Boolean(draggingTaskId) && (
                      <div
                        className="rounded-lg px-3 py-2 text-center text-xs font-medium ui-chrome transition-colors"
                        style={{
                          background:
                            dropTargetCol === 'archived'
                              ? 'var(--btn-primary-bg)'
                              : 'var(--surface)',
                          color:
                            dropTargetCol === 'archived'
                              ? 'var(--btn-primary-fg)'
                              : 'var(--text-muted)',
                          border: `1px dashed ${
                            dropTargetCol === 'archived'
                              ? 'var(--btn-primary-bg)'
                              : 'var(--border-strong)'
                          }`,
                        }}
                      >
                        {dropTargetCol === 'archived' ? '松手 · 归档此任务' : '拖到此处归档'}
                      </div>
                    )}

                    {archivedRailTasks.length === 0 ? (
                      <div
                        className="px-3 py-10 text-center space-y-1 text-xs"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <p className="font-medium">暂无已归档任务</p>
                        <p>拖入任意卡片即可快速归档</p>
                      </div>
                    ) : (
                      archivedRailTasks.map((task) => {
                        const isSelected = selectedTaskId === task.id;
                        const isDragging = draggingTaskId === task.id;
                        const sm = STATUS_META[task.status];
                        const cleanSummary = task.deliverable?.summary
                          ? stripMarkdownPreview(task.deliverable.summary)
                          : task.description.trim()
                            ? stripMarkdownPreview(task.description)
                            : `#${task.id.slice(0, 6)}`;

                        return (
                          <article
                            key={task.id}
                            draggable
                            onDragStart={(e) => {
                              e.dataTransfer.effectAllowed = 'move';
                              e.dataTransfer.setData('text/plain', task.id);
                              setDraggingTaskId(task.id);
                            }}
                            onDragEnd={() => {
                              setDraggingTaskId(null);
                              setDropTargetCol(null);
                              dragEndedAtRef.current = Date.now();
                            }}
                            className={`kanban-card overflow-hidden cursor-grab active:cursor-grabbing ${
                              isDragging ? 'kanban-card-dragging' : ''
                            }`}
                            style={{
                              opacity: isDragging ? 0.42 : 0.88,
                              borderColor: isSelected ? 'var(--text-primary)' : undefined,
                            }}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                if (Date.now() - dragEndedAtRef.current < 160) return;
                                onSelectTask(task.id);
                              }}
                              className="w-full text-left block cursor-pointer px-3.5 pt-3 pb-2 space-y-1.5"
                              style={{ background: 'none', border: 'none' }}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <h3
                                  className="text-[14px] font-semibold leading-snug line-clamp-2 break-words min-w-0"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {cleanDisplayTitle(task.title, task.projectName)}
                                </h3>
                                <span className="chip shrink-0" style={{ fontSize: 11 }}>
                                  {sm.label}
                                </span>
                              </div>
                              <p
                                className="text-[12.5px] leading-[1.5] line-clamp-2 break-words"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                {cleanSummary}
                              </p>
                            </button>

                            <div className="px-3.5 pb-2.5 pt-0.5 flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0 overflow-hidden">
                                {task.projectName && (
                                  <span className="chip font-mono shrink-0">{task.projectName}</span>
                                )}
                                <span
                                  className="text-[11.5px] tabular-nums whitespace-nowrap"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  {formatCompactTime(task.archivedAt || task.updatedAt)}
                                </span>
                              </div>
                              <button
                                type="button"
                                className="btn btn-sm shrink-0"
                                style={{ minHeight: 25, padding: '0 8px', fontSize: 12 }}
                                onClick={() => void handleToggleArchive(task, false)}
                              >
                                恢复
                              </button>
                            </div>
                          </article>
                        );
                      })
                    )}
                  </div>
                </aside>
              ) : (
                /* Collapsed Vertical Rail on Desktop + Compact Bar on Mobile (accepts drops to archive!) */
                <button
                  type="button"
                  onClick={() => setArchiveColExpanded(true)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dropTargetCol !== 'archived') setDropTargetCol('archived');
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      if (dropTargetCol === 'archived') setDropTargetCol(null);
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    const taskId = e.dataTransfer.getData('text/plain') || draggingTaskId;
                    if (taskId) void handleDropOnArchiveRail(taskId);
                  }}
                  aria-label={`展开已归档列（${archivedRailTasks.length} 条）`}
                  title="点击展开已归档列，或拖入卡片快速归档"
                  className={`archive-rail shrink-0 cursor-pointer flex md:flex-col items-center justify-between md:justify-start gap-2.5 px-4 py-3 md:px-0 md:py-3.5 w-full md:w-[46px] ui-chrome ${
                    dropTargetCol === 'archived' ? 'archive-rail-drop' : ''
                  }`}
                >
                  <div className="flex md:flex-col items-center justify-between md:justify-start gap-2.5 w-full md:sticky md:top-5">
                    <span className="flex md:flex-col items-center gap-2">
                      <ChevronLeftIcon className="w-3.5 h-3.5 hidden md:block opacity-60" />
                      <ArchiveIcon className="w-4 h-4 shrink-0" />
                      <span className="archive-rail-label">
                        {dropTargetCol === 'archived' ? '松手归档' : '已归档'}
                      </span>
                    </span>
                    <span
                      className="px-1.5 py-0.5 rounded-md text-xs font-semibold tabular-nums"
                      style={{
                        background:
                          dropTargetCol === 'archived'
                            ? 'var(--btn-primary-bg)'
                            : 'var(--chip-bg)',
                        color:
                          dropTargetCol === 'archived'
                            ? 'var(--btn-primary-fg)'
                            : 'var(--text-secondary)',
                      }}
                    >
                      {archivedRailTasks.length}
                    </span>
                  </div>
                </button>
              )
            )}
          </div>
        </div>
      ) : (
        /* Scrollable List View */
        <div className="flex-1 min-h-0 overflow-y-auto p-4 md:p-6">
          <section className="panel overflow-hidden max-w-[1280px]" aria-label="任务编排列表">
            {filteredTasks.length === 0 ? (
              <div className="px-6 py-12 text-center">
                <p className="text-[15px] font-medium">
                  {tasks.length === 0 ? '暂无编排任务' : '没有匹配当前筛选的任务'}
                </p>
                <p
                  className="mt-1.5 text-[13.5px] max-w-md mx-auto"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {tasks.length === 0
                    ? '在 Notion 拖一张卡片到 AI Ready、在 Slack 群里 @ai_inbox 提需求，或点击右上角「新建需求」开始。'
                    : '调整筛选条件或清空搜索词查看。'}
                </p>
              </div>
            ) : (
              <div className="divide-y divide-theme">
                {filteredTasks.map((task) => {
                  const sm = STATUS_META[task.status];
                  const coord = task.coordinatorAgentId
                    ? agentMap.get(task.coordinatorAgentId)
                    : null;
                  const isSelected = selectedTaskId === task.id;
                  return (
                    <div
                      key={task.id}
                      className="px-4 sm:px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-colors"
                      style={{ background: isSelected ? 'var(--surface-hover)' : undefined }}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          {renderColumnStatusIcon(
                            statusToColumnKey(task.status),
                            task.status === 'running',
                          )}
                          <button
                            type="button"
                            onClick={() => onSelectTask(task.id)}
                            className="text-left text-[15px] font-semibold truncate hover:underline cursor-pointer min-w-0"
                            style={{
                              color: 'var(--text-primary)',
                              background: 'none',
                              border: 'none',
                              padding: 0,
                            }}
                          >
                            {cleanDisplayTitle(task.title, task.projectName)}
                          </button>
                          {task.projectName && (
                            <span className="chip font-mono shrink-0">{task.projectName}</span>
                          )}
                          {task.archivedAt && <span className="chip shrink-0">已归档</span>}
                          <span className="text-xs shrink-0" style={{ color: 'var(--text-muted)' }}>
                            {SOURCE_LABEL[task.sourceKind] ?? task.sourceKind}
                          </span>
                        </div>

                        <p
                          className="text-[13.5px] truncate pl-5"
                          style={{
                            color: task.lastError
                              ? 'var(--danger-text)'
                              : 'var(--text-secondary)',
                          }}
                        >
                          {task.lastError
                            ? `受阻：${task.lastError}`
                            : task.deliverable?.summary
                              ? stripMarkdownPreview(task.deliverable.summary)
                              : `${coord?.name ?? '默认主控'} · #${task.id.slice(0, 6)}`}
                        </p>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-3 pl-5 sm:pl-0 shrink-0">
                        <div className="text-left sm:text-right">
                          <div className="text-[13px] font-medium" style={{ color: 'var(--text-primary)' }}>
                            {sm.label}
                          </div>
                          <div className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                            {formatTime(task.updatedAt)}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onSelectTask(task.id)}
                          >
                            查看
                          </button>
                          {task.status === 'running' ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => void handleStop(task.id)}
                              aria-label={`停止 ${task.title}`}
                            >
                              <StopIcon className="w-3 h-3" />
                              <span>停止</span>
                            </button>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() =>
                                  void handleToggleArchive(task, !Boolean(task.archivedAt))
                                }
                                aria-label={task.archivedAt ? '取消归档' : '归档任务'}
                                title={task.archivedAt ? '取消归档' : '归档'}
                              >
                                <ArchiveIcon className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={() => void handleStart(task.id)}
                                aria-label={`运行 ${task.title}`}
                                title="运行"
                              >
                                <PlayIcon className="w-3 h-3" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Batch Archive Selective Confirmation Modal (Check individual items + confirm!) */}
      {showArchiveModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop-anim"
          style={{
            background: 'rgba(0, 0, 0, 0.42)',
            backdropFilter: 'blur(4px)',
            WebkitBackdropFilter: 'blur(4px)',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowArchiveModal(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="选择并确认归档已完成任务"
            className="w-full max-w-lg rounded-2xl overflow-hidden flex flex-col max-h-[82vh] modal-sheet-anim"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div
              className="px-6 py-4 flex items-center justify-between gap-3 ui-chrome"
              style={{ borderBottom: '1px solid var(--border)' }}
            >
              <div>
                <h2 className="text-[16px] font-semibold">归档已完成任务</h2>
                <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  勾选要归档的卡片；归档后可在顶部「归档」视图随时恢复，不会删除本地文件。
                </p>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon shrink-0"
                aria-label="关闭归档弹窗"
                onClick={() => setShowArchiveModal(false)}
              >
                <CloseIcon className="w-4 h-4" />
              </button>
            </div>

            <div className="px-6 py-3 flex items-center justify-between text-xs ui-chrome" style={{ background: 'var(--surface-subtle)', borderBottom: '1px solid var(--border)' }}>
              <span style={{ color: 'var(--text-secondary)' }}>
                已选 <strong style={{ color: 'var(--text-primary)' }}>{archivePickedIds.length}</strong> / {archivableDoneTasks.length} 项
              </span>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setArchivePickedIds(archivableDoneTasks.map((t) => t.id))}
                  className="hover:underline cursor-pointer"
                  style={{ background: 'none', border: 'none', color: 'var(--text-primary)', padding: 0 }}
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={() => setArchivePickedIds([])}
                  className="hover:underline cursor-pointer"
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', padding: 0 }}
                >
                  取消全选
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto drawer-scroll divide-y divide-theme">
              {archivableDoneTasks.length === 0 ? (
                <div className="px-6 py-10 text-center text-[13.5px]" style={{ color: 'var(--text-muted)' }}>
                  当前没有待归档的已完成任务
                </div>
              ) : (
                archivableDoneTasks.map((task) => {
                  const checked = archivePickedIds.includes(task.id);
                  return (
                    <label
                      key={task.id}
                      className="px-6 py-3.5 flex items-start gap-3 cursor-pointer hover:bg-[var(--surface-hover)] transition-colors"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setArchivePickedIds((prev) => toggleArrayItem(prev, task.id))
                        }
                        className="mt-1"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[14px] font-medium truncate">
                            {cleanDisplayTitle(task.title, task.projectName)}
                          </span>
                          <span className="text-xs tabular-nums shrink-0" style={{ color: 'var(--text-muted)' }}>
                            {formatTime(task.updatedAt)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
                          {task.projectName && <span className="chip font-mono">{task.projectName}</span>}
                          <span>{SOURCE_LABEL[task.sourceKind] ?? task.sourceKind}</span>
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>

            <div
              className="px-6 py-3.5 flex items-center justify-end gap-2 shrink-0 ui-chrome"
              style={{ borderTop: '1px solid var(--border)' }}
            >
              <button type="button" className="btn btn-sm" onClick={() => setShowArchiveModal(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={archivingBatch || archivePickedIds.length === 0}
                onClick={() => void handleConfirmBatchArchive()}
              >
                <ArchiveIcon className="w-3.5 h-3.5" />
                <span>
                  {archivingBatch ? '归档中…' : `确认归档（${archivePickedIds.length} 项）`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Centered Editorial Task Detail Sheet */}
      {selectedTaskId && activeTask && (() => {
        const runs = detail?.runs ?? [];
        const hasMultiAgent = runs.some((r) => Boolean(r.parentRunId));
        const latestRun = runs[runs.length - 1];
        const userEvents = (detail?.events ?? []).filter((e) => e.kind === 'user');
        const latestUserEvent = userEvents.length > 0 ? userEvents[userEvents.length - 1] : null;
        const lastUserPairs = latestUserEvent ? parseUserConfirmationPairs(latestUserEvent.content) : [];

        const allFiles = (activeTask.deliverable?.files ?? [])
          .slice(0, 20)
          .map((f, index) => ({ file: f, index }));
        const videoFiles = allFiles.filter((x) => isVideoPath(x.file));
        const audioFiles = allFiles.filter((x) => isAudioPath(x.file));
        const imageFiles = allFiles.filter((x) => isImagePath(x.file));
        const docFiles = allFiles.filter(
          (x) => !isImagePath(x.file) && !isVideoPath(x.file) && !isAudioPath(x.file),
        );
        const verifyPoints = activeTask.deliverable?.verification
          ? splitVerificationPoints(activeTask.deliverable.verification)
          : [];
        const showDescription =
          Boolean(activeTask.description.trim()) &&
          activeTask.description.trim() !== activeTask.title.trim() &&
          activeTask.description.trim() !==
            cleanDisplayTitle(activeTask.title, activeTask.projectName);

        const meaningfulEvents = (detail?.events ?? []).filter((ev) => {
          if (
            ev.kind === 'system' &&
            !ev.content.includes('失败') &&
            !ev.content.includes('停止') &&
            !ev.content.includes('恢复')
          ) {
            return false;
          }
          if (latestUserEvent && ev.id === latestUserEvent.id && lastUserPairs.length > 0) {
            return false;
          }
          if (
            ev.kind === 'deliverable' &&
            activeTask.deliverable &&
            (ev.content.trim() === activeTask.deliverable.summary.trim() ||
              ev.content.trim().startsWith('反重力桌面客户端已完成执行（对话'))
          ) {
            return false;
          }
          return true;
        });

        const latestLogLine = activeLogs.length > 0 ? activeLogs[activeLogs.length - 1] : null;

        return (
          <div
            className="fixed inset-0 z-40 flex items-center justify-center p-3 sm:p-6 modal-backdrop-anim"
            style={{
              background: 'rgba(0, 0, 0, 0.38)',
              backdropFilter: 'blur(5px)',
              WebkitBackdropFilter: 'blur(5px)',
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) onSelectTask(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="任务详情弹窗"
              className="w-full max-w-[820px] max-h-[88vh] rounded-2xl overflow-hidden flex flex-col modal-sheet-anim"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                boxShadow: 'var(--shadow-modal)',
              }}
            >
              {/* Header */}
              <div
                className="px-6 sm:px-8 pt-5 pb-4 space-y-2.5 shrink-0 ui-chrome"
                style={{ borderBottom: '1px solid var(--border)' }}
              >
                <div className="flex items-center justify-between gap-3">
                  <div
                    className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] min-w-0"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <span className="status-inline">
                      {renderColumnStatusIcon(
                        statusToColumnKey(activeTask.status),
                        activeTask.status === 'running',
                      )}
                      {STATUS_META[activeTask.status].label}
                    </span>
                    {activeTask.archivedAt && <span className="chip">已归档</span>}
                    {activeTask.projectName && (
                      <>
                        <span>·</span>
                        <button
                          type="button"
                          onClick={() => {
                            const proj = activeTask.projectName!;
                            onSelectTask(null);
                            setFilesProjectName(proj);
                            onChangeSubView('files');
                          }}
                          className="font-mono hover:underline cursor-pointer"
                          style={{
                            color: 'var(--text-secondary)',
                            background: 'none',
                            border: 'none',
                            padding: 0,
                          }}
                          title="点击查看该项目文件树"
                        >
                          {activeTask.projectName}
                        </button>
                      </>
                    )}
                    <span>·</span>
                    <span>{SOURCE_LABEL[activeTask.sourceKind] ?? activeTask.sourceKind}</span>
                    {latestRun && (
                      <>
                        <span className="hidden sm:inline">·</span>
                        <span className="hidden sm:inline font-mono text-xs">
                          {latestRun.engine}
                        </span>
                      </>
                    )}
                    <span className="hidden sm:inline">·</span>
                    <span className="hidden sm:inline tabular-nums text-xs">
                      {formatTime(latestRun?.startedAt ?? activeTask.updatedAt)}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {activeTask.status === 'running' ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => void handleStop(activeTask.id)}
                      >
                        <StopIcon className="w-3 h-3" />
                        <span>停止</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleStart(activeTask.id)}
                        >
                          {activeTask.status === 'todo' ? '执行' : '重跑'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-icon"
                          aria-label={activeTask.archivedAt ? '取消归档' : '归档此任务'}
                          title={activeTask.archivedAt ? '取消归档' : '归档（可撤销）'}
                          onClick={() =>
                            void handleToggleArchive(activeTask, !Boolean(activeTask.archivedAt))
                          }
                        >
                          <ArchiveIcon className="w-4 h-4" />
                        </button>
                      </>
                    )}

                    {activeTask.sourceUrl && (
                      <a
                        href={activeTask.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="btn btn-ghost btn-icon"
                        aria-label="在 Notion 中打开原卡片"
                        title="在 Notion 中打开原卡片"
                      >
                        <ExternalLinkIcon className="w-4 h-4" />
                      </a>
                    )}

                    {confirmDelete ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => void handleDelete(activeTask.id)}
                      >
                        确认删除
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost btn-icon"
                        aria-label="删除任务记录"
                        title="删除记录"
                        onClick={() => setConfirmDelete(true)}
                      >
                        <TrashIcon className="w-4 h-4" />
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn btn-ghost btn-icon"
                      aria-label="关闭详情弹窗"
                      onClick={() => onSelectTask(null)}
                    >
                      <CloseIcon className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                <h2 className="text-[20px] sm:text-[22px] font-semibold tracking-[-0.015em] leading-snug break-words selectable-text">
                  {cleanDisplayTitle(activeTask.title, activeTask.projectName)}
                </h2>
              </div>

              {/* Airy Editorial Document Body */}
              <div className="flex-1 overflow-y-auto drawer-scroll px-6 sm:px-8 py-6 space-y-5">
                {showDescription && (
                  <div
                    className="rounded-xl px-4 py-3.5 text-[14px] leading-relaxed"
                    style={{
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <div className="text-xs font-medium mb-1.5 ui-chrome" style={{ color: 'var(--text-muted)' }}>
                      需求说明
                    </div>
                    <MarkdownContent
                      text={activeTask.description}
                      taskId={activeTask.id}
                      taskFiles={activeTask.deliverable?.files}
                      onPreviewFile={(idx, fp) => void handleOpenFilePreview(activeTask.id, idx, fp)}
                    />
                  </div>
                )}

                {activeTask.attachments.length > 0 && (
                  <section className="space-y-2">
                    <div
                      className="flex items-center gap-1.5 text-xs font-medium ui-chrome"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>参考图片（{activeTask.attachments.length}）</span>
                    </div>
                    <div className="flex flex-wrap gap-2.5">
                      {activeTask.attachments.map((att) => {
                        const url = buildTaskAttachmentUrl(activeTask.id, att.id);
                        return (
                          <button
                            key={att.id}
                            type="button"
                            onClick={() =>
                              setPreviewOverlay({
                                kind: 'image',
                                src: url,
                                downloadUrl: buildTaskAttachmentUrl(activeTask.id, att.id, true),
                                filename: att.originalName,
                              })
                            }
                            className="group relative w-28 h-20 rounded-xl overflow-hidden cursor-zoom-in shrink-0"
                            style={{
                              border: '1px solid var(--border)',
                              background: 'var(--surface-subtle)',
                              padding: 0,
                            }}
                            title={`查看大图：${att.originalName}`}
                          >
                            <img
                              src={url}
                              alt={att.originalName}
                              loading="lazy"
                              className="w-full h-full object-cover block"
                            />
                            <span
                              className="absolute inset-x-0 bottom-0 px-1.5 py-0.5 text-[10px] font-mono truncate opacity-0 group-hover:opacity-100 transition-opacity"
                              style={{ background: 'rgba(0,0,0,0.68)', color: '#FAFAFA' }}
                            >
                              {att.originalName}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}

                {activeTask.lastError && (
                  <div
                    role="alert"
                    className="rounded-xl px-4 py-3.5 text-[13.5px] break-words selectable-text"
                    style={{
                      background: 'var(--danger-soft)',
                      color: 'var(--danger-text)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    {activeTask.lastError}
                  </div>
                )}

                {activeTask.status === 'running' && (
                  <div
                    className="rounded-xl px-4 py-3.5 space-y-1.5"
                    style={{
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-2 text-[14px] font-medium">
                        {renderColumnStatusIcon('running', true)}
                        <span>正在执行当前需求</span>
                      </span>
                      {latestRun && (
                        <span className="chip font-mono">
                          {latestRun.agentName} · {latestRun.engine}
                        </span>
                      )}
                    </div>
                    <p
                      className="text-[13.5px] truncate pl-5"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {latestLogLine || '完成后会自动在此展示结果，无需手动刷新。'}
                    </p>
                  </div>
                )}

                {activeTask.deliverable ? (
                  <section className="space-y-4">
                    {videoFiles.length > 0 && (
                      <div className="space-y-3">
                        {videoFiles.map(({ file, index }) => {
                          const url = buildDeliverableUrl(activeTask.id, index);
                          const videoKey = `${activeTask.id}:${index}:${activeTask.updatedAt}`;
                          const loadFailed = Boolean(failedVideos[videoKey]);
                          return (
                            <div
                              key={`${file}-${index}`}
                              className="rounded-xl overflow-hidden"
                              style={{
                                border: '1px solid var(--border)',
                                background: loadFailed ? 'var(--surface-subtle)' : '#0B0B0D',
                              }}
                            >
                              {loadFailed ? (
                                <div className="px-5 py-10 text-center space-y-1.5">
                                  <FilmIcon
                                    className="w-6 h-6 mx-auto opacity-60"
                                    style={{ color: 'var(--text-muted)' }}
                                  />
                                  <p
                                    className="text-[13.5px] font-medium"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    {activeTask.status === 'running'
                                      ? '视频正在重新生成中，完成后将自动刷新预览'
                                      : '本地视频文件已移动或暂不可用'}
                                  </p>
                                  <p className="text-xs font-mono" style={{ color: 'var(--text-muted)' }}>
                                    {shortFilename(file)}
                                  </p>
                                </div>
                              ) : (
                                <>
                                  <video
                                    src={url}
                                    controls
                                    playsInline
                                    preload="metadata"
                                    onError={() =>
                                      setFailedVideos((prev) => ({ ...prev, [videoKey]: true }))
                                    }
                                    className="w-full max-h-[460px] mx-auto block"
                                  />
                                  <div
                                    className="px-4 py-2.5 flex items-center justify-between gap-2"
                                    style={{
                                      background: 'var(--surface-subtle)',
                                      borderTop: '1px solid var(--border)',
                                    }}
                                  >
                                    <span className="text-[13px] font-mono truncate">
                                      {shortFilename(file)}
                                    </span>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      <button
                                        type="button"
                                        className="btn btn-sm"
                                        onClick={() =>
                                          void handleOpenFilePreview(activeTask.id, index, file)
                                        }
                                      >
                                        <ExpandIcon className="w-3.5 h-3.5" />
                                        <span>放大查看</span>
                                      </button>
                                      <a
                                        href={buildDeliverableUrl(activeTask.id, index, true)}
                                        download={shortFilename(file)}
                                        className="btn btn-sm"
                                      >
                                        <DownloadIcon className="w-3.5 h-3.5" />
                                        <span>下载</span>
                                      </a>
                                    </div>
                                  </div>
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {audioFiles.length > 0 && (
                      <div className="space-y-2">
                        {audioFiles.map(({ file, index }) => (
                          <div
                            key={`${file}-${index}`}
                            className="rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3"
                            style={{
                              background: 'var(--surface-subtle)',
                              border: '1px solid var(--border)',
                            }}
                          >
                            <span className="text-[13px] font-mono truncate">{shortFilename(file)}</span>
                            <audio
                              src={buildDeliverableUrl(activeTask.id, index)}
                              controls
                              className="flex-1 h-9"
                            />
                          </div>
                        ))}
                      </div>
                    )}

                    {imageFiles.length > 0 && (
                      <div
                        className={
                          imageFiles.length === 1
                            ? 'block'
                            : 'grid grid-cols-1 sm:grid-cols-2 gap-3'
                        }
                      >
                        {imageFiles.map(({ file, index }) => {
                          const url = buildDeliverableUrl(activeTask.id, index);
                          return (
                            <button
                              key={`${file}-${index}`}
                              type="button"
                              onClick={() => void handleOpenFilePreview(activeTask.id, index, file)}
                              className="group relative block w-full rounded-xl overflow-hidden text-left cursor-zoom-in"
                              style={{
                                border: '1px solid var(--border)',
                                background: 'var(--surface-subtle)',
                                padding: 0,
                              }}
                              title={`点击在当前页查看大图：${shortFilename(file)}`}
                            >
                              <img
                                src={url}
                                alt={shortFilename(file)}
                                loading="lazy"
                                className={`w-full block object-cover ${
                                  imageFiles.length === 1
                                    ? 'aspect-video max-h-[400px]'
                                    : 'aspect-video'
                                }`}
                              />
                              <span
                                className="absolute bottom-3 right-3 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-mono"
                                style={{
                                  background: 'rgba(10, 10, 10, 0.74)',
                                  backdropFilter: 'blur(8px)',
                                  WebkitBackdropFilter: 'blur(8px)',
                                  color: '#FAFAFA',
                                }}
                              >
                                <span>{shortFilename(file)}</span>
                                <ExpandIcon className="w-3.5 h-3.5 opacity-85" />
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <MarkdownContent
                      text={activeTask.deliverable.summary}
                      taskId={activeTask.id}
                      taskFiles={activeTask.deliverable.files}
                      highlightLeadConclusion
                      onPreviewFile={(idx, fp) => void handleOpenFilePreview(activeTask.id, idx, fp)}
                    />

                    {docFiles.length > 0 && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {docFiles.map(({ file, index }) => (
                          <button
                            key={`${file}-${index}`}
                            type="button"
                            onClick={() => void handleOpenFilePreview(activeTask.id, index, file)}
                            className="md-file-pill cursor-pointer"
                            title={`在当前页预览：${file}`}
                          >
                            <FileTextIcon className="w-3.5 h-3.5 opacity-75" />
                            <span>{shortFilename(file)}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </section>
                ) : activeTask.status !== 'running' && !activeTask.questions?.length ? (
                  <p className="text-[14.5px]" style={{ color: 'var(--text-muted)' }}>
                    {activeTask.status === 'todo'
                      ? '任务正在待执行队列中，点击右上角「执行」或在看板中拖入「进行中」即可立即启动。'
                      : '尚未生成交付结果，点击右上角「重跑」即可开始执行。'}
                  </p>
                ) : null}

                {lastUserPairs.length > 0 && (
                  <section
                    className="rounded-xl overflow-hidden"
                    style={{
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div
                      className="px-4 py-2.5 text-[12.5px] font-semibold ui-chrome"
                      style={{
                        color: 'var(--text-secondary)',
                        borderBottom: '1px solid var(--border)',
                      }}
                    >
                      已确认要点
                    </div>
                    <div className="divide-y divide-theme selectable-text">
                      {lastUserPairs.map((pair, idx) => (
                        <div key={idx} className="px-4 py-3 space-y-1">
                          {pair.question && (
                            <div className="text-[12.5px]" style={{ color: 'var(--text-muted)' }}>
                              {pair.question}
                            </div>
                          )}
                          <div
                            className="text-[14.5px] font-medium leading-relaxed break-words"
                            style={{ color: 'var(--text-primary)' }}
                          >
                            {renderFormattedText(pair.answer)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {hasMultiAgent && (
                  <section
                    className="rounded-xl p-4 space-y-3"
                    style={{
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div className="flex items-center justify-between text-[13px] ui-chrome">
                      <span className="font-semibold" style={{ color: 'var(--text-secondary)' }}>
                        多智能体协作链路
                      </span>
                      <span className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        共 {runs.length} 步
                      </span>
                    </div>
                    <div
                      className="space-y-3.5 pl-4"
                      style={{ borderLeft: '1.5px solid var(--border-strong)' }}
                    >
                      {runs.map((run) => {
                        const rm = RUN_STATUS_LABEL[run.status];
                        const isSameAsDeliverable =
                          Boolean(activeTask.deliverable) &&
                          run.summary.trim() === activeTask.deliverable?.summary.trim();
                        return (
                          <div
                            key={run.id}
                            className="space-y-1"
                            style={{ paddingLeft: run.parentRunId ? 14 : 0 }}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="status-dot" style={{ background: rm.dot }} />
                                <span className="text-[14px] font-medium truncate">
                                  {run.agentName}
                                </span>
                                <span className="chip">{ROLE_LABEL[run.role] ?? run.role}</span>
                                <span className="text-xs font-mono" style={{ color: 'var(--text-muted)' }}>
                                  {run.engine}
                                </span>
                              </div>
                              <span className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                                {rm.label} · {formatTime(run.startedAt)}
                              </span>
                            </div>
                            {run.objective && run.objective.trim() !== activeTask.title.trim() && (
                              <p className="text-[13.5px] break-words pl-3.5" style={{ color: 'var(--text-secondary)' }}>
                                {run.objective}
                              </p>
                            )}
                            {run.summary && !isSameAsDeliverable && (
                              <div className="pl-3.5">
                                <MarkdownContent
                                  text={run.summary}
                                  taskId={activeTask.id}
                                  taskFiles={activeTask.deliverable?.files}
                                  onPreviewFile={(idx, fp) => void handleOpenFilePreview(activeTask.id, idx, fp)}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                <div className="space-y-2.5 pt-1">
                  {verifyPoints.length > 0 && (
                    <details className="quiet-disclosure">
                      <summary>
                        <span className="inline-flex items-center gap-2 font-medium" style={{ color: 'var(--text-primary)' }}>
                          <span className="status-dot" style={{ background: 'var(--dot-ok)' }} />
                          <span>自验通过</span>
                          <span className="font-normal" style={{ color: 'var(--text-muted)' }}>
                            · {verifyPoints.length} 项校验
                          </span>
                        </span>
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          展开
                        </span>
                      </summary>
                      <ul
                        className="px-4 pb-4 pt-1 space-y-2 pl-8 list-disc text-[13.5px] leading-relaxed selectable-text"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        {verifyPoints.map((pt, idx) => (
                          <li key={idx} className="break-words">
                            {renderFormattedText(pt.replace(/^\d+\.\s*/, ''))}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}

                  {activeTask.deliverable?.diff && (
                    <details className="quiet-disclosure">
                      <summary>
                        <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                          代码变更 Diff
                        </span>
                        <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                          展开
                        </span>
                      </summary>
                      <div className="px-4 pb-4">
                        <pre
                          className="p-3.5 rounded-lg overflow-x-auto text-xs font-mono leading-relaxed max-h-64"
                          style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
                        >
                          {activeTask.deliverable.diff}
                        </pre>
                      </div>
                    </details>
                  )}

                  <details open={activeTask.status === 'running'} className="quiet-disclosure">
                    <summary>
                      <span className="inline-flex items-center gap-2">
                        <span>对话过程与技术信息</span>
                        {activeTask.conversationId && (
                          <span className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>
                            {activeTask.conversationId.slice(0, 8)}
                          </span>
                        )}
                      </span>
                      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        {activeTask.status === 'running' ? '实时' : '展开'}
                      </span>
                    </summary>

                    <div className="px-4 pb-4 pt-1 space-y-4 selectable-text">
                      {detailLoading && !detail && (
                        <div
                          className="h-9 rounded-md animate-pulse"
                          style={{ background: 'var(--surface-hover)' }}
                        />
                      )}

                      {activeLogs.length > 0 && (
                        <pre
                          className="p-3.5 rounded-lg overflow-x-auto text-xs font-mono leading-relaxed max-h-48"
                          style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
                        >
                          {activeLogs.slice(-80).join('\n')}
                        </pre>
                      )}

                      {meaningfulEvents.length > 0 && (
                        <div
                          className="space-y-3.5 pl-4"
                          style={{ borderLeft: '1.5px solid var(--border-strong)' }}
                        >
                          {meaningfulEvents.slice(-15).map((ev) => {
                            const kindLabel: Record<TaskEvent['kind'], string> = {
                              questions: 'AI 澄清提问',
                              user: '你的回复',
                              dispatch: '派工调度',
                              deliverable: '交付归档',
                              error: '执行异常',
                              system: '系统提醒',
                              agent_log: '日志',
                            };
                            return (
                              <div key={ev.id} className="space-y-1 text-[13.5px]">
                                <div className="flex items-center justify-between gap-2">
                                  <span
                                    className="font-medium"
                                    style={{
                                      color:
                                        ev.kind === 'error'
                                          ? 'var(--danger-text)'
                                          : 'var(--text-primary)',
                                    }}
                                  >
                                    {kindLabel[ev.kind] ?? ev.kind}
                                  </span>
                                  <span
                                    className="text-xs tabular-nums shrink-0"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    {formatTime(ev.createdAt)}
                                  </span>
                                </div>
                                {ev.kind === 'user' ? (
                                  <div className="space-y-1" style={{ color: 'var(--text-secondary)' }}>
                                    {parseUserConfirmationPairs(ev.content).map((p, idx) => (
                                      <div key={idx} className="break-words">
                                        {p.question ? `${p.question}：` : ''}
                                        {renderFormattedText(p.answer)}
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <p
                                    className="leading-relaxed break-words"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    {renderFormattedText(ev.content)}
                                  </p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {legacyTimeline.length > 0 && meaningfulEvents.length === 0 && (
                        <div className="text-[13.5px]" style={{ color: 'var(--text-secondary)' }}>
                          {legacyTimeline[legacyTimeline.length - 1].title}
                        </div>
                      )}

                      <div
                        className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-2.5 text-xs font-mono"
                        style={{ borderTop: '1px solid var(--border)', color: 'var(--text-muted)' }}
                      >
                        <span>任务 #{activeTask.id.slice(0, 6)}</span>
                        <span>会话 {activeTask.conversationId || '未创建'}</span>
                        <span>分支 {activeTask.branchName || '默认工作目录'}</span>
                        {activeTask.botThreadTs && (
                          <span>
                            Slack {activeTask.botChannelId}/{activeTask.botThreadTs}
                          </span>
                        )}
                      </div>
                    </div>
                  </details>
                </div>
              </div>

              {/* Sleek Recessed Bottom Composer */}
              {(activeTask.status === 'need_input' || activeTask.status === 'review') && (
                <form
                  onSubmit={handleRespond}
                  className="px-6 sm:px-8 py-4 space-y-3 shrink-0"
                  style={{
                    borderTop: '1px solid var(--border)',
                    background: 'var(--surface)',
                  }}
                >
                  {activeTask.questions && activeTask.questions.length > 0 && (
                    <div className="space-y-3 max-h-60 overflow-y-auto drawer-scroll pr-1">
                      {activeTask.questions.map((q) => (
                        <fieldset key={q.id} className="space-y-1.5 border-0 p-0 m-0">
                          <legend className="text-[13.5px] font-medium mb-1">{q.prompt}</legend>
                          <div className="space-y-1.5">
                            {q.options.map((opt) => {
                              const current = answers[q.id];
                              const checked = Array.isArray(current)
                                ? current.includes(opt.id)
                                : current === opt.id;
                              return (
                                <label
                                  key={opt.id}
                                  className="flex items-start gap-2.5 rounded-lg px-3.5 py-2 text-[13.5px] cursor-pointer transition-colors"
                                  style={{
                                    border: `1px solid ${checked ? 'var(--text-primary)' : 'var(--border)'}`,
                                    background: checked ? 'var(--surface-subtle)' : 'transparent',
                                  }}
                                >
                                  <input
                                    type={q.multiSelect ? 'checkbox' : 'radio'}
                                    name={`q-${q.id}`}
                                    checked={checked}
                                    onChange={() => {
                                      setAnswers((prev) => {
                                        if (q.multiSelect) {
                                          const arr = Array.isArray(prev[q.id])
                                            ? [...(prev[q.id] as string[])]
                                            : [];
                                          const next = arr.includes(opt.id)
                                            ? arr.filter((x) => x !== opt.id)
                                            : [...arr, opt.id];
                                          return { ...prev, [q.id]: next };
                                        }
                                        return { ...prev, [q.id]: opt.id };
                                      });
                                    }}
                                    className="mt-1"
                                  />
                                  <span className="min-w-0 flex-1">
                                    {opt.label}
                                    {opt.recommended && <span className="ml-2 chip">推荐</span>}
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </fieldset>
                      ))}
                    </div>
                  )}

                  {replyImages.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {replyImages.map((img) => (
                        <div
                          key={img.id}
                          className="relative group w-14 h-14 rounded-lg overflow-hidden shrink-0"
                          style={{
                            border: '1px solid var(--border)',
                            background: 'var(--surface-subtle)',
                          }}
                        >
                          <img
                            src={img.previewUrl}
                            alt={img.name}
                            className="w-full h-full object-cover block"
                          />
                          <button
                            type="button"
                            aria-label={`移除图片 ${img.name}`}
                            onClick={() =>
                              setReplyImages((prev) => prev.filter((x) => x.id !== img.id))
                            }
                            className="absolute top-0.5 right-0.5 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                            style={{
                              background: 'rgba(10, 10, 10, 0.78)',
                              color: '#FFFFFF',
                              border: 'none',
                              padding: 0,
                            }}
                          >
                            <CloseIcon className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes('Files')) {
                        e.preventDefault();
                        setReplyDragOver(true);
                      }
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setReplyDragOver(false);
                      }
                    }}
                    onDrop={(e) => {
                      if (e.dataTransfer.files?.length) {
                        e.preventDefault();
                        setReplyDragOver(false);
                        void handleAddReplyImages(e.dataTransfer.files);
                      }
                    }}
                    className="flex items-center gap-2 px-3 py-2 rounded-xl transition-colors"
                    style={{
                      background: 'var(--surface-subtle)',
                      border: `1px solid ${replyDragOver ? 'var(--text-primary)' : 'var(--border)'}`,
                    }}
                  >
                    <input
                      ref={replyFileInputRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files?.length) {
                          void handleAddReplyImages(e.target.files);
                          e.target.value = '';
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-icon shrink-0"
                      style={{ width: 32, height: 32 }}
                      onClick={() => replyFileInputRef.current?.click()}
                      aria-label="上传或粘贴参考图片"
                      title="上传参考图片（也支持 ⌘V 粘贴截图或拖拽）"
                    >
                      <ImageIcon className="w-4 h-4" />
                    </button>
                    <label htmlFor="reply-note-input" className="sr-only">
                      补充要求或返工意见
                    </label>
                    <textarea
                      id="reply-note-input"
                      rows={1}
                      value={replyNote}
                      onChange={(e) => setReplyNote(e.target.value)}
                      onPaste={(e) => {
                        const files = Array.from(e.clipboardData?.items ?? [])
                          .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
                          .map((item) => item.getAsFile())
                          .filter((f): f is File => f !== null);
                        if (files.length > 0) {
                          e.preventDefault();
                          void handleAddReplyImages(files);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          e.currentTarget.form?.requestSubmit();
                        }
                      }}
                      placeholder={
                        activeTask.status === 'need_input'
                          ? '补充说明，支持 ⌘V 粘贴截图，回车续跑…'
                          : '追问或提修改意见，支持 ⌘V 粘贴截图，回车续跑…'
                      }
                      className="flex-1 bg-transparent border-0 text-[14px] leading-relaxed min-w-0 resize-none py-1 focus:outline-none focus:shadow-none"
                      style={{ color: 'var(--text-primary)', boxShadow: 'none' }}
                    />
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm shrink-0"
                      disabled={submittingReply}
                    >
                      {submittingReply ? '发送中…' : '发送'}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        );
      })()}

      {/* In-Page Media Lightbox & Code/Text File Viewer */}
      {previewOverlay && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-8 modal-backdrop-anim"
          style={{
            background:
              previewOverlay.kind === 'file' ? 'rgba(0, 0, 0, 0.52)' : 'rgba(9, 9, 11, 0.86)',
            backdropFilter: 'blur(8px)',
            WebkitBackdropFilter: 'blur(8px)',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewOverlay(null);
          }}
        >
          {previewOverlay.kind === 'image' ? (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`图片预览 ${previewOverlay.filename}`}
              className="w-full max-w-5xl flex flex-col items-center gap-4 modal-sheet-anim"
            >
              <div className="w-full flex items-center justify-between gap-3 text-white ui-chrome">
                <span className="font-mono text-[13.5px] truncate opacity-90">
                  {previewOverlay.filename}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={previewOverlay.downloadUrl}
                    download={previewOverlay.filename}
                    className="btn btn-sm"
                  >
                    <DownloadIcon className="w-3.5 h-3.5" />
                    <span>下载原图</span>
                  </a>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setPreviewOverlay(null)}
                    aria-label="关闭图片预览"
                  >
                    <CloseIcon className="w-4 h-4" />
                    <span>关闭</span>
                  </button>
                </div>
              </div>

              <img
                src={previewOverlay.src}
                alt={previewOverlay.filename}
                className="max-w-full max-h-[80vh] rounded-xl object-contain"
                style={{ boxShadow: '0 24px 64px rgba(0, 0, 0, 0.6)' }}
              />
            </div>
          ) : previewOverlay.kind === 'video' ? (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`视频预览 ${previewOverlay.filename}`}
              className="w-full max-w-4xl flex flex-col items-center gap-4 modal-sheet-anim"
            >
              <div className="w-full flex items-center justify-between gap-3 text-white ui-chrome">
                <span className="font-mono text-[13.5px] truncate opacity-90">
                  {previewOverlay.filename}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={buildDeliverableUrl(previewOverlay.taskId, previewOverlay.index, true)}
                    download={previewOverlay.filename}
                    className="btn btn-sm"
                  >
                    <DownloadIcon className="w-3.5 h-3.5" />
                    <span>下载视频</span>
                  </a>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setPreviewOverlay(null)}
                    aria-label="关闭视频预览"
                  >
                    <CloseIcon className="w-4 h-4" />
                    <span>关闭</span>
                  </button>
                </div>
              </div>

              <video
                src={buildDeliverableUrl(previewOverlay.taskId, previewOverlay.index)}
                controls
                autoPlay
                playsInline
                className="max-w-full max-h-[80vh] rounded-xl bg-black"
                style={{ boxShadow: '0 24px 64px rgba(0, 0, 0, 0.6)' }}
              />
            </div>
          ) : (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`文件预览 ${previewOverlay.filename}`}
              className="w-full max-w-3xl max-h-[84vh] rounded-2xl overflow-hidden flex flex-col modal-sheet-anim"
              style={{
                background: 'var(--surface)',
                border: '1px solid var(--border)',
                boxShadow: 'var(--shadow-modal)',
              }}
            >
              <div
                className="px-5 py-3.5 flex items-center justify-between gap-3 shrink-0 ui-chrome"
                style={{ borderBottom: '1px solid var(--border)' }}
              >
                <div className="min-w-0 flex items-center gap-2.5">
                  <FileTextIcon className="w-4 h-4 shrink-0" style={{ color: 'var(--text-muted)' }} />
                  <span className="font-mono text-[14px] font-medium truncate">
                    {previewOverlay.filename}
                  </span>
                  {previewOverlay.data && (
                    <span className="chip tabular-nums">
                      {formatBytes(previewOverlay.data.size)}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {previewOverlay.data && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleCopyPreviewText(previewOverlay.data!.content)}
                    >
                      {copiedFile ? (
                        <>
                          <CheckIcon className="w-3.5 h-3.5" />
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <CopyIcon className="w-3.5 h-3.5" />
                          <span>复制</span>
                        </>
                      )}
                    </button>
                  )}
                  <a
                    href={buildDeliverableUrl(previewOverlay.taskId, previewOverlay.index, true)}
                    download={previewOverlay.filename}
                    className="btn btn-sm"
                  >
                    <DownloadIcon className="w-3.5 h-3.5" />
                    <span>下载</span>
                  </a>
                  <button
                    type="button"
                    className="btn btn-ghost btn-icon"
                    aria-label="关闭文件预览"
                    onClick={() => setPreviewOverlay(null)}
                  >
                    <CloseIcon className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-auto drawer-scroll p-5">
                {previewOverlay.loading ? (
                  <div
                    className="h-48 rounded-xl animate-pulse"
                    style={{ background: 'var(--surface-subtle)' }}
                  />
                ) : previewOverlay.error ? (
                  <div className="py-10 text-center space-y-3">
                    <p className="text-[14px]" style={{ color: 'var(--text-secondary)' }}>
                      {previewOverlay.error}
                    </p>
                    <a
                      href={buildDeliverableUrl(previewOverlay.taskId, previewOverlay.index, true)}
                      download={previewOverlay.filename}
                      className="btn btn-primary btn-sm"
                    >
                      <DownloadIcon className="w-3.5 h-3.5" />
                      <span>直接下载到本地查看</span>
                    </a>
                  </div>
                ) : previewOverlay.data ? (
                  <div className="space-y-2.5">
                    {previewOverlay.data.truncated && (
                      <p className="text-xs" style={{ color: 'var(--warn-text)' }}>
                        文件超过 256 KB，仅预览前半部分；完整内容请点击右上角「下载」。
                      </p>
                    )}
                    {previewOverlay.data.ext === 'md' || previewOverlay.data.ext === 'markdown' ? (
                      <MarkdownContent text={previewOverlay.data.content} />
                    ) : (
                      <pre
                        className="p-4 rounded-xl overflow-x-auto text-[13px] font-mono leading-[1.65]"
                        style={{ background: 'var(--code-bg)', color: 'var(--code-fg)' }}
                      >
                        <code>{previewOverlay.data.content}</code>
                      </pre>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Linear / Notion / Apple Editorial Create Requirement Modal */}
      {showCreateModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop-anim"
          style={{
            background: 'rgba(0, 0, 0, 0.42)',
            backdropFilter: 'blur(6px)',
            WebkitBackdropFilter: 'blur(6px)',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowCreateModal(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="新建需求"
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('Files')) {
                e.preventDefault();
                setCreateDragOver(true);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setCreateDragOver(false);
              }
            }}
            onDrop={(e) => {
              if (e.dataTransfer.files?.length) {
                e.preventDefault();
                setCreateDragOver(false);
                void handleAddCreateImages(e.dataTransfer.files);
              }
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.items ?? [])
                .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
                .map((item) => item.getAsFile())
                .filter((f): f is File => f !== null);
              if (files.length > 0) {
                e.preventDefault();
                void handleAddCreateImages(files);
              }
            }}
            className="w-full max-w-[640px] rounded-2xl overflow-hidden modal-sheet-anim relative"
            style={{
              background: 'var(--surface)',
              border: `1px solid ${createDragOver ? 'var(--text-primary)' : 'var(--border-strong)'}`,
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            {/* Quiet Minimal Top Bar */}
            <div className="px-6 pt-4 pb-2 flex items-center justify-between ui-chrome">
              <div className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--text-muted)' }}>
                <span className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                  新建需求
                </span>
                {newProject && (
                  <>
                    <span>/</span>
                    <span className="font-mono" style={{ color: 'var(--text-secondary)' }}>
                      {newProject}
                    </span>
                  </>
                )}
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="关闭弹窗"
                onClick={() => setShowCreateModal(false)}
              >
                <CloseIcon className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void submitNewTask(true);
              }}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && newTitle.trim() && !creating) {
                  e.preventDefault();
                  void submitNewTask(true);
                }
              }}
            >
              {/* Borderless Document-Style Title & Description */}
              <div className="px-6 pt-1 pb-4 space-y-2.5">
                <label htmlFor="test-run-title" className="sr-only">
                  需求标题
                </label>
                <input
                  id="test-run-title"
                  type="text"
                  required
                  autoFocus
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="需求标题，例如：优化登录页交互与暗色模式"
                  className="w-full bg-transparent border-0 text-[19px] font-semibold tracking-[-0.015em] leading-snug py-1 focus:outline-none focus:shadow-none"
                  style={{ color: 'var(--text-primary)', boxShadow: 'none' }}
                />

                <label htmlFor="test-run-desc" className="sr-only">
                  需求说明
                </label>
                <textarea
                  id="test-run-desc"
                  rows={4}
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="补充背景、验收标准或参考约束… 支持 ⌘V 粘贴截图或拖拽图片到此处"
                  className="w-full bg-transparent border-0 text-[14.5px] leading-relaxed resize-none py-1 focus:outline-none focus:shadow-none"
                  style={{ color: 'var(--text-secondary)', boxShadow: 'none' }}
                />

                {/* Hidden File Input for Image Upload */}
                <input
                  ref={createFileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) {
                      void handleAddCreateImages(e.target.files);
                      e.target.value = '';
                    }
                  }}
                />

                {/* Attached Reference Images Strip */}
                {createImages.length > 0 && (
                  <div className="pt-1 flex flex-wrap items-center gap-2.5">
                    {createImages.map((img) => (
                      <div
                        key={img.id}
                        className="relative group w-16 h-16 rounded-xl overflow-hidden shrink-0"
                        style={{
                          border: '1px solid var(--border)',
                          background: 'var(--surface-subtle)',
                        }}
                        title={`${img.name} (${formatBytes(img.size)})`}
                      >
                        <img
                          src={img.previewUrl}
                          alt={img.name}
                          className="w-full h-full object-cover block"
                        />
                        <button
                          type="button"
                          aria-label={`移除图片 ${img.name}`}
                          onClick={() =>
                            setCreateImages((prev) => prev.filter((x) => x.id !== img.id))
                          }
                          className="absolute top-1 right-1 w-5 h-5 rounded-full flex items-center justify-center cursor-pointer"
                          style={{
                            background: 'rgba(10, 10, 10, 0.78)',
                            color: '#FFFFFF',
                            border: 'none',
                            padding: 0,
                          }}
                        >
                          <CloseIcon className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                    {createImages.length < MAX_DRAFT_IMAGES && (
                      <button
                        type="button"
                        onClick={() => createFileInputRef.current?.click()}
                        className="w-16 h-16 rounded-xl flex flex-col items-center justify-center gap-1 text-[11px] cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                        style={{
                          border: '1px dashed var(--border-strong)',
                          background: 'var(--surface-subtle)',
                          color: 'var(--text-muted)',
                        }}
                        title="继续添加图片"
                      >
                        <PlusIcon className="w-4 h-4" />
                        <span>加图</span>
                      </button>
                    )}
                  </div>
                )}

                {createDragOver && (
                  <div
                    className="rounded-xl px-4 py-3 text-center text-xs font-medium"
                    style={{
                      background: 'var(--surface-subtle)',
                      border: '1px dashed var(--text-primary)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    松手添加参考图片（PNG / JPG / WebP / GIF）
                  </div>
                )}
              </div>

              {/* Compact Linear / Notion Property Pill Bar (Zero Native <select>!) */}
              <div
                className="px-6 py-3 flex flex-wrap items-center gap-2 ui-chrome"
                style={{ borderTop: '1px solid var(--border)' }}
              >
                <CustomSelect
                  id="test-run-project"
                  ariaLabel="目标项目"
                  variant="pill"
                  searchable
                  searchPlaceholder="搜索项目名…"
                  menuWidth={260}
                  icon={<FolderIcon className="w-3.5 h-3.5" />}
                  value={newProject}
                  onChange={setNewProject}
                  options={[
                    {
                      value: '',
                      label: '不绑项目',
                      description: '在临时工作区运行，不关联本地仓库',
                    },
                    ...projects.map((p) => ({
                      value: p.name,
                      label: p.name,
                      mono: true,
                      description: p.path,
                      badge: p.preferDesktop ? '桌面客户端' : p.isGitRepo ? 'Git' : undefined,
                    })),
                  ]}
                />

                <CustomSelect
                  id="test-run-agent"
                  ariaLabel="主控智能体"
                  variant="pill"
                  menuWidth={260}
                  icon={<CpuIcon className="w-3.5 h-3.5" />}
                  value={newAgentId}
                  onChange={setNewAgentId}
                  options={[
                    {
                      value: '',
                      label: '自动路由',
                      description: '按项目默认主控调度官执行',
                    },
                    ...agents
                      .filter((a) => a.enabled)
                      .map((a) => ({
                        value: a.id,
                        label: a.name,
                        badge: a.engine,
                        description: a.model || ROLE_LABEL[a.role] || a.role,
                      })),
                  ]}
                />

                <CustomSelect
                  id="test-run-mode"
                  ariaLabel="执行模式"
                  variant="pill"
                  menuWidth={240}
                  value={newMode}
                  onChange={(v) => setNewMode(v as ExecutionMode)}
                  options={[
                    {
                      value: 'auto',
                      label: '智能判断',
                      description: '明确直接做，关键取舍先提问确认',
                    },
                    {
                      value: 'direct',
                      label: '直接做完',
                      description: '不中断提问，按合理默认直接交付',
                    },
                    {
                      value: 'design_doc',
                      label: '先出方案',
                      description: '先输出设计方案等你拍板后再改代码',
                    },
                  ]}
                />

                <button
                  type="button"
                  onClick={() => createFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-2.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                  style={{
                    minHeight: 30,
                    background: createImages.length > 0 ? 'var(--nav-active-bg)' : 'var(--surface-subtle)',
                    border: `1px solid ${createImages.length > 0 ? 'var(--border-strong)' : 'var(--border)'}`,
                    color: createImages.length > 0 ? 'var(--text-primary)' : 'var(--text-secondary)',
                  }}
                  title="上传参考图片（也支持 ⌘V 粘贴截图或拖拽）"
                >
                  <ImageIcon className="w-3.5 h-3.5 opacity-80" />
                  <span>{createImages.length > 0 ? `图片 (${createImages.length})` : '添加图片'}</span>
                </button>

                {settings?.notionEnabled && (
                  <button
                    type="button"
                    aria-pressed={newSyncNotion}
                    onClick={() => setNewSyncNotion((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-2.5 rounded-lg text-[12.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                    style={{
                      minHeight: 30,
                      background: newSyncNotion ? 'var(--btn-primary-bg)' : 'var(--surface-subtle)',
                      border: `1px solid ${newSyncNotion ? 'var(--btn-primary-bg)' : 'var(--border)'}`,
                      color: newSyncNotion ? 'var(--btn-primary-fg)' : 'var(--text-secondary)',
                    }}
                  >
                    {newSyncNotion && <CheckIcon className="w-3 h-3" />}
                    <span>同步 Notion</span>
                  </button>
                )}
              </div>

              {/* Clean Footer */}
              <div
                className="px-6 py-3.5 flex flex-wrap items-center justify-between gap-2 ui-chrome"
                style={{
                  background: 'var(--surface-subtle)',
                  borderTop: '1px solid var(--border)',
                }}
              >
                <span className="hidden sm:inline text-xs" style={{ color: 'var(--text-muted)' }}>
                  支持 ⌘V 贴图 · ⌘↵ 立即启动
                </span>
                <div className="flex items-center gap-2 ml-auto">
                  <button type="button" className="btn btn-sm" onClick={() => setShowCreateModal(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={creating || !newTitle.trim()}
                    onClick={() => void submitNewTask(false)}
                  >
                    放入待执行
                  </button>
                  <button type="submit" className="btn btn-primary btn-sm" disabled={creating || !newTitle.trim()}>
                    {creating ? '处理中…' : '立即启动'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
