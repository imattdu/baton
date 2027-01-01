import { useCallback, useEffect, useState } from 'react';
import type {
  AgentProfile,
  AppSettings,
  BotMessageRecord,
  BotStatus,
  EngineAvailability,
  ProjectRecord,
  RuntimeInfo,
  SourceStatus,
  Task,
} from '../shared/types.js';
import {
  type AdapterCatalogItem,
  fetchAgents,
  fetchAuthStatus,
  fetchBotMessages,
  fetchHealth,
  fetchIntegrations,
  fetchProjects,
  fetchTasks,
  loginWithToken,
  subscribeEvents,
} from './api.js';
import { AgentsView } from './components/AgentsView.js';
import {
  BatonLogoMark,
  CloseIcon,
  ColumnsIcon,
  CpuIcon,
  FileTextIcon,
  FolderIcon,
  MenuIcon,
  MessageSquareIcon,
  MoonIcon,
  PlugIcon,
  SunIcon,
} from './components/Icons.js';
import { IntegrationsView } from './components/IntegrationsView.js';
import { ProjectsView } from './components/ProjectsView.js';
import { RunsView, type MonitorSubView } from './components/RunsView.js';

type TabKey = 'runs' | 'agents' | 'projects' | 'integrations';
type ThemeMode = 'light' | 'dark';

const TAB_META: Record<TabKey, { title: string; subtitle: string }> = {
  runs: {
    title: '工作台',
    subtitle: '多智能体编排任务流与项目文件',
  },
  agents: {
    title: '智能体',
    subtitle: '配置主控调度官与研发、测试、审查专项智能体',
  },
  projects: {
    title: '项目管理',
    subtitle: '管理本地仓库绑定、N:M 智能体分配与 Notion 同步',
  },
  integrations: {
    title: '集成与 Bot',
    subtitle: '配置 Notion REST 需求源、Slack Socket Mode 与安全白名单',
  },
};

const MONITOR_SUB_META: Record<MonitorSubView, { title: string; subtitle: string }> = {
  tasks: {
    title: '任务看板',
    subtitle: '拖拽流转状态、多维筛选与归档管理',
  },
  bot: {
    title: 'Bot 对话',
    subtitle: 'Slack 闲聊问答、进度查询与需求指令记录',
  },
  files: {
    title: '项目文件',
    subtitle: '目录树浏览、在线编辑、新建上传与实时预览',
  },
};

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem('agent-inbox-theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // Ignore storage errors
  }
  return 'light';
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [tab, setTab] = useState<TabKey>('runs');
  const [monitorView, setMonitorView] = useState<MonitorSubView>('tasks');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Auth gate state
  const [authChecked, setAuthChecked] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  // Core data state
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [botMessages, setBotMessages] = useState<BotMessageRecord[]>([]);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [engines, setEngines] = useState<EngineAvailability[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [sourceCatalog, setSourceCatalog] = useState<AdapterCatalogItem[]>([]);
  const [botCatalog, setBotCatalog] = useState<AdapterCatalogItem[]>([]);
  const [sourceStatus, setSourceStatus] = useState<SourceStatus | null>(null);
  const [botStatus, setBotStatus] = useState<BotStatus | null>(null);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('task');
  });
  const [filesRequest, setFilesRequest] = useState<{ projectName: string; seq: number } | null>(null);
  const [liveLogs, setLiveLogs] = useState<Record<string, string[]>>({});
  const [detailTick, setDetailTick] = useState(0);
  const [sseConnected, setSseConnected] = useState(false);
  const [toast, setToast] = useState<{
    msg: string;
    tone: 'ok' | 'error';
    action?: { label: string; onClick: () => void };
  } | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('agent-inbox-theme', theme);
    } catch {
      // Ignore
    }
  }, [theme]);

  const notify = useCallback(
    (
      msg: string,
      tone: 'ok' | 'error' = 'ok',
      action?: { label: string; onClick: () => void },
    ) => {
      setToast({ msg, tone, action });
    },
    [],
  );

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.action ? 5500 : 3800);
    return () => clearTimeout(t);
  }, [toast]);

  const loadAll = useCallback(async () => {
    setLoadError(null);
    try {
      const [healthRes, tasksRes, botMsgRes, agentsRes, projRes, intRes] = await Promise.all([
        fetchHealth(),
        fetchTasks(),
        fetchBotMessages(),
        fetchAgents(),
        fetchProjects(),
        fetchIntegrations(),
      ]);
      setRuntime(healthRes.runtime);
      setTasks(tasksRes.tasks);
      setBotMessages(botMsgRes.messages);
      setAgents(agentsRes.agents);
      setEngines(agentsRes.engines);
      setProjects(projRes.projects);
      setSettings(intRes.settings);
      setSourceCatalog(intRes.sourceCatalog);
      setBotCatalog(intRes.botCatalog);
      setSourceStatus(intRes.sourceStatus);
      setBotStatus(intRes.botStatus);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '无法连接到本地编排服务');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAuthStatus()
      .then((res) => {
        if (res.authRequired && !res.authenticated) {
          setAuthRequired(true);
          setLoading(false);
        } else {
          setAuthRequired(false);
          void loadAll();
        }
      })
      .catch(() => {
        void loadAll();
      })
      .finally(() => setAuthChecked(true));
  }, [loadAll]);

  useEffect(() => {
    if (!authChecked || authRequired) return;
    const unsub = subscribeEvents((msg) => {
      if (msg.type === 'connected') {
        setSseConnected(true);
        return;
      }
      if (msg.type === 'task_updated') {
        setTasks((prev) => {
          const idx = prev.findIndex((t) => t.id === msg.task.id);
          if (idx === -1) return [msg.task, ...prev];
          const copy = [...prev];
          copy[idx] = msg.task;
          return copy;
        });
        void fetchHealth().then((r) => setRuntime(r.runtime)).catch(() => {});
        return;
      }
      if (msg.type === 'task_deleted') {
        setTasks((prev) => prev.filter((t) => t.id !== msg.taskId));
        return;
      }
      if (msg.type === 'bot_message_created') {
        setBotMessages((prev) => [msg.message, ...prev.filter((m) => m.id !== msg.message.id)].slice(0, 100));
        return;
      }
      if (msg.type === 'agent_run_updated' || msg.type === 'task_event') {
        setDetailTick((n) => n + 1);
        return;
      }
      if (msg.type === 'log_chunk') {
        setLiveLogs((prev) => {
          const existing = prev[msg.taskId] ?? [];
          return { ...prev, [msg.taskId]: [...existing, msg.text].slice(-120) };
        });
        return;
      }
      if (msg.type === 'agents_updated') {
        void fetchAgents()
          .then((r) => {
            setAgents(r.agents);
            setEngines(r.engines);
          })
          .catch(() => {});
        return;
      }
      if (msg.type === 'projects_updated') {
        void fetchProjects().then((r) => setProjects(r.projects)).catch(() => {});
        return;
      }
      if (msg.type === 'settings_updated') {
        void Promise.all([fetchHealth(), fetchIntegrations()])
          .then(([h, i]) => {
            setRuntime(h.runtime);
            setSettings(i.settings);
            setSourceStatus(i.sourceStatus);
            setBotStatus(i.botStatus);
          })
          .catch(() => {});
        return;
      }
      if (msg.type === 'runtime_updated') {
        void fetchHealth()
          .then((h) => {
            setRuntime(h.runtime);
            setSourceStatus(h.runtime.source);
            setBotStatus(h.runtime.bot);
          })
          .catch(() => {});
      }
    });
    return () => {
      setSseConnected(false);
      unsub();
    };
  }, [authChecked, authRequired]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    try {
      await loginWithToken(tokenInput);
      setAuthRequired(false);
      setTokenInput('');
      setLoading(true);
      await loadAll();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '认证失败');
    }
  }

  if (authChecked && authRequired) {
    return (
      <div className="min-h-screen flex items-center justify-center p-5" style={{ background: 'var(--bg)' }}>
        <form onSubmit={handleLogin} className="panel w-full max-w-sm p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <BatonLogoMark className="w-7 h-7 shrink-0" />
            <div>
              <h1 className="text-base font-semibold">Baton 控制台认证</h1>
              <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
                当前实例启用了访问口令保护（BATON_TOKEN）。
              </p>
            </div>
          </div>
          <div>
            <label htmlFor="auth-token-input" className="field-label">
              访问口令
            </label>
            <input
              id="auth-token-input"
              type="password"
              required
              autoFocus
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="输入口令…"
              className="field-input font-mono"
            />
          </div>
          {authError && (
            <p role="alert" className="text-xs" style={{ color: 'var(--danger-text)' }}>
              {authError}
            </p>
          )}
          <button type="submit" className="btn btn-primary w-full">
            登录控制台
          </button>
        </form>
      </div>
    );
  }

  const activeUnarchivedCount = tasks.filter((t) => !t.archivedAt).length;
  const existingProjectsCount = projects.filter((p) => p.exists).length;

  const workspaceNavItems: {
    key: MonitorSubView;
    label: string;
    icon: typeof ColumnsIcon;
    count?: string;
  }[] = [
    {
      key: 'tasks',
      label: '任务看板',
      icon: ColumnsIcon,
      count: String(activeUnarchivedCount),
    },
    {
      key: 'files',
      label: '项目文件',
      icon: FileTextIcon,
      count: String(existingProjectsCount),
    },
    {
      key: 'bot',
      label: 'Bot 对话',
      icon: MessageSquareIcon,
      count: String(botMessages.length),
    },
  ];

  const managementNavItems: {
    key: Exclude<TabKey, 'runs'>;
    label: string;
    icon: typeof CpuIcon;
    count?: string;
  }[] = [
    {
      key: 'projects',
      label: '项目管理',
      icon: FolderIcon,
      count: String(projects.length),
    },
    {
      key: 'agents',
      label: '智能体',
      icon: CpuIcon,
      count: String(agents.length),
    },
    {
      key: 'integrations',
      label: '集成与 Bot',
      icon: PlugIcon,
    },
  ];

  const currentHeaderMeta = tab === 'runs' ? MONITOR_SUB_META[monitorView] : TAB_META[tab];
  const isFullHeightWorkspace = tab === 'runs' && (monitorView === 'tasks' || monitorView === 'files');

  const sidebarContent = (
    <div className="flex flex-col h-full">
      {/* Brand: Baton · 多智能体协作台 */}
      <div
        className="h-[52px] px-4 flex items-center justify-between shrink-0"
        style={{ borderBottom: '1px solid var(--border)' }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <BatonLogoMark className="w-7 h-7 shrink-0" />
          <div className="min-w-0 leading-tight">
            <div className="text-[15px] font-semibold tracking-[-0.02em] truncate">Baton</div>
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              多智能体协作台
            </div>
          </div>
        </div>
        <button
          type="button"
          className="md:hidden btn btn-ghost btn-icon"
          aria-label="关闭导航栏"
          onClick={() => setMobileMenuOpen(false)}
        >
          <CloseIcon className="w-4 h-4" />
        </button>
      </div>

      {/* Linear-Style Two-Section Flat Sidebar: 工作台 + 管理 */}
      <nav aria-label="控制台主导航" className="flex-1 px-2.5 py-3 space-y-5 overflow-y-auto">
        <div className="space-y-0.5">
          <div
            className="px-2.5 pb-1.5 text-[11.5px] font-medium tracking-wide"
            style={{ color: 'var(--text-muted)' }}
          >
            工作台
          </div>
          {workspaceNavItems.map((item) => {
            const Icon = item.icon;
            const active = tab === 'runs' && monitorView === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setTab('runs');
                  setMonitorView(item.key);
                  setMobileMenuOpen(false);
                }}
                aria-current={active ? 'page' : undefined}
                className="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-[13.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                style={{
                  minHeight: 35,
                  background: active ? 'var(--nav-active-bg)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  border: 'none',
                }}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.count && (
                  <span
                    className="text-xs tabular-nums"
                    style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="pt-3 space-y-0.5" style={{ borderTop: '1px solid var(--border)' }}>
          <div
            className="px-2.5 pb-1.5 text-[11.5px] font-medium tracking-wide"
            style={{ color: 'var(--text-muted)' }}
          >
            管理
          </div>
          {managementNavItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setTab(item.key);
                  setMobileMenuOpen(false);
                }}
                aria-current={active ? 'page' : undefined}
                className="w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-[13.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-hover)]"
                style={{
                  minHeight: 35,
                  background: active ? 'var(--nav-active-bg)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                  border: 'none',
                }}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.count && (
                  <span
                    className="text-xs tabular-nums"
                    style={{ color: active ? 'var(--text-primary)' : 'var(--text-muted)' }}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </nav>

      {/* Bottom Quiet Status + Theme Switch */}
      <div
        className="p-3.5 space-y-3 shrink-0"
        style={{ borderTop: '1px solid var(--border)' }}
      >
        <div className="space-y-1.5 text-[12.5px] px-1">
          <div className="flex items-center justify-between gap-2">
            <span style={{ color: 'var(--text-muted)' }}>Notion</span>
            <span className="flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
              <span
                className="status-dot"
                style={{
                  background:
                    runtime?.source.enabled && runtime?.source.configured
                      ? runtime.source.lastError
                        ? 'var(--dot-danger)'
                        : 'var(--dot-ok)'
                      : 'var(--border-strong)',
                }}
              />
              <span className="tabular-nums">
                {runtime?.source.enabled ? `${settings?.pollIntervalSeconds ?? 20}s` : '未启用'}
              </span>
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span style={{ color: 'var(--text-muted)' }}>Slack</span>
            <span className="flex items-center gap-1.5 truncate" style={{ color: 'var(--text-secondary)' }}>
              <span
                className="status-dot"
                style={{
                  background: runtime?.bot.connected
                    ? 'var(--dot-ok)'
                    : runtime?.bot.enabled
                      ? 'var(--dot-warn)'
                      : 'var(--border-strong)',
                }}
              />
              <span className="truncate">
                {runtime?.bot.connected
                  ? runtime.bot.botName
                    ? `@${runtime.bot.botName}`
                    : '在线'
                  : runtime?.bot.enabled
                    ? '连接中'
                    : '未启用'}
              </span>
            </span>
          </div>
        </div>

        <button
          type="button"
          className="btn w-full justify-between"
          onClick={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
          aria-label="切换浅色或深色主题"
        >
          <span className="flex items-center gap-2 text-[13px]">
            {theme === 'light' ? <SunIcon className="w-4 h-4" /> : <MoonIcon className="w-4 h-4" />}
            <span>{theme === 'light' ? '浅色外观' : '深色外观'}</span>
          </span>
          <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
            切换
          </span>
        </button>
      </div>
    </div>
  );

  return (
    <div
      className={`flex ${isFullHeightWorkspace ? 'min-h-screen md:h-screen md:overflow-hidden' : 'min-h-screen'}`}
      style={{ background: 'var(--bg)' }}
    >
      {/* Desktop Fixed Sidebar */}
      <aside
        className="hidden md:flex flex-col w-[224px] shrink-0 sticky top-0 h-screen"
        style={{
          background: 'var(--sidebar-bg)',
          borderRight: '1px solid var(--border)',
        }}
      >
        {sidebarContent}
      </aside>

      {/* Mobile Slide-Over Sidebar */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 md:hidden flex modal-backdrop-anim"
          style={{ background: 'rgba(0, 0, 0, 0.45)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setMobileMenuOpen(false);
          }}
        >
          <aside
            className="w-[260px] max-w-[82vw] h-full"
            style={{
              background: 'var(--sidebar-bg)',
              borderRight: '1px solid var(--border)',
            }}
          >
            {sidebarContent}
          </aside>
        </div>
      )}

      {/* Main Content Workspace */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <header
          className="h-[52px] sticky top-0 z-20 px-5 md:px-6 flex items-center justify-between gap-3 shrink-0"
          style={{
            background: 'var(--surface)',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              className="md:hidden btn btn-ghost btn-icon shrink-0"
              aria-label="打开导航菜单"
              onClick={() => setMobileMenuOpen(true)}
            >
              <MenuIcon className="w-5 h-5" />
            </button>
            <div className="flex items-baseline gap-2.5 min-w-0">
              <h1 className="text-[15.5px] font-semibold tracking-tight leading-tight truncate">
                {currentHeaderMeta.title}
              </h1>
              <p className="hidden sm:block text-[12.5px] truncate" style={{ color: 'var(--text-muted)' }}>
                {currentHeaderMeta.subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 text-[12.5px] shrink-0" style={{ color: 'var(--text-secondary)' }} aria-live="polite">
            <span
              className="status-dot"
              style={{ background: sseConnected ? 'var(--dot-ok)' : 'var(--dot-warn)' }}
            />
            <span>{sseConnected ? '实时同步' : '重连中'}</span>
          </div>
        </header>

        <main
          className={
            isFullHeightWorkspace
              ? 'flex-1 min-h-0 flex flex-col overflow-hidden'
              : 'flex-1 w-full max-w-[1280px] px-5 md:px-7 py-5 md:py-6'
          }
        >
          {loading ? (
            <div className="p-6 space-y-4" aria-label="加载中">
              <div className="h-10 rounded-lg animate-pulse" style={{ background: 'var(--surface-subtle)' }} />
              <div className="h-64 rounded-lg animate-pulse" style={{ background: 'var(--surface-subtle)' }} />
            </div>
          ) : loadError ? (
            <div className="m-6 panel p-8 text-center space-y-3" role="alert">
              <p className="text-sm font-medium" style={{ color: 'var(--danger-text)' }}>
                加载失败：{loadError}
              </p>
              <button type="button" className="btn btn-primary" onClick={() => void loadAll()}>
                重试连接
              </button>
            </div>
          ) : (
            <>
              {tab === 'runs' && (
                <RunsView
                  subView={monitorView}
                  onChangeSubView={setMonitorView}
                  tasks={tasks}
                  botMessages={botMessages}
                  agents={agents}
                  projects={projects}
                  runtime={runtime}
                  settings={settings}
                  liveLogs={liveLogs}
                  detailTick={detailTick}
                  selectedTaskId={selectedTaskId}
                  filesRequest={filesRequest}
                  onSelectTask={setSelectedTaskId}
                  onNotify={notify}
                  onGoTab={setTab}
                  onRefresh={loadAll}
                />
              )}
              {tab === 'agents' && (
                <AgentsView
                  agents={agents}
                  engines={engines}
                  defaultProjectRoot={settings?.defaultProjectRoot ?? '~/Workspace'}
                  onNotify={notify}
                  onReload={loadAll}
                />
              )}
              {tab === 'projects' && (
                <ProjectsView
                  projects={projects}
                  agents={agents}
                  settings={settings}
                  onNotify={notify}
                  onReload={loadAll}
                  onBrowseFiles={(projName) => {
                    setFilesRequest({ projectName: projName, seq: Date.now() });
                    setMonitorView('files');
                    setTab('runs');
                  }}
                />
              )}
              {tab === 'integrations' && settings && (
                <IntegrationsView
                  settings={settings}
                  sourceCatalog={sourceCatalog}
                  botCatalog={botCatalog}
                  sourceStatus={sourceStatus}
                  botStatus={botStatus}
                  onNotify={notify}
                  onReload={loadAll}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Live Toast Notification with optional Undo Action */}
      {toast && (
        <div
          role={toast.tone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
          className="fixed bottom-5 right-5 z-50 max-w-md rounded-xl px-4 py-2.5 text-[13px] font-medium flex items-center gap-3 modal-sheet-anim"
          style={{
            background: toast.tone === 'error' ? 'var(--danger-text)' : 'var(--btn-primary-bg)',
            color: toast.tone === 'error' ? '#FFFFFF' : 'var(--btn-primary-fg)',
            boxShadow: 'var(--shadow-modal)',
          }}
        >
          <span className="break-words">{toast.msg}</span>
          {toast.action && (
            <button
              type="button"
              onClick={() => {
                const fn = toast.action?.onClick;
                setToast(null);
                fn?.();
              }}
              className="px-2 py-0.5 rounded-md text-xs font-semibold cursor-pointer shrink-0"
              style={{
                background: 'rgba(255, 255, 255, 0.16)',
                color: 'inherit',
                border: '1px solid rgba(255, 255, 255, 0.25)',
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label="关闭提示"
            style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 2 }}
          >
            <CloseIcon className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
