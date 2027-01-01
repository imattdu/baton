import { useEffect, useState } from 'react';
import type {
  AgentProfile,
  AntigravityDesktopProject,
  AppSettings,
  ProjectRecord,
} from '../../shared/types.js';
import {
  createOrBindProject,
  deleteProject,
  fetchAntigravityDesktopProjects,
  pickFolderNative,
  syncProjectsToNotion,
  updateProject,
} from '../api.js';
import { CustomSelect, type CustomSelectOption } from './CustomSelect.js';
import {
  CheckIcon,
  CloseIcon,
  FolderIcon,
  GitBranchIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
} from './Icons.js';

interface ProjectsViewProps {
  projects: ProjectRecord[];
  agents: AgentProfile[];
  settings: AppSettings | null;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
  onReload: () => Promise<void>;
  onBrowseFiles?: (projectName: string) => void;
}

export function ProjectsView({
  projects,
  agents,
  settings,
  onNotify,
  onReload,
  onBrowseFiles,
}: ProjectsViewProps) {
  const [picking, setPicking] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const [mode, setMode] = useState<'create' | 'bind'>('create');
  const [name, setName] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [useWorktree, setUseWorktree] = useState(true);
  const [preferDesktop, setPreferDesktop] = useState(false);
  const [engineProjectId, setEngineProjectId] = useState('');
  const [syncNotion, setSyncNotion] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const [desktopAvailable, setDesktopAvailable] = useState(false);
  const [desktopProjects, setDesktopProjects] = useState<AntigravityDesktopProject[]>([]);
  const [refreshingDesktop, setRefreshingDesktop] = useState(false);

  function loadDesktopProjects() {
    setRefreshingDesktop(true);
    fetchAntigravityDesktopProjects()
      .then((res) => {
        setDesktopAvailable(res.available);
        setDesktopProjects(res.projects);
      })
      .catch(() => {
        setDesktopAvailable(false);
      })
      .finally(() => {
        setRefreshingDesktop(false);
      });
  }

  useEffect(() => {
    loadDesktopProjects();
  }, []);

  function buildDesktopProjectOptions(currentBoundId?: string | null): CustomSelectOption[] {
    const opts: CustomSelectOption[] = [
      {
        value: '',
        label: desktopAvailable ? '未关联（落入底部对话栏）' : '未连上客户端服务',
        description: desktopAvailable
          ? '新会话将出现在反重力左侧栏底部，不归属特定项目'
          : '请确认在反重力客户端内启动本服务',
      },
    ];

    for (const dp of desktopProjects) {
      const primaryTitle = dp.sampleTitles[0];
      const moreTitles = dp.sampleTitles.slice(1).join('、');
      const archivedHint = dp.archivedCount ? ` · 含 ${dp.archivedCount} 已归档` : '';
      opts.push({
        value: dp.projectId,
        label: primaryTitle ? `含「${primaryTitle}」` : `客户端项目 #${dp.projectId.slice(0, 6)}`,
        badge: `${dp.conversationCount} 条对话`,
        description: moreTitles
          ? `#${dp.projectId.slice(0, 6)} · 还有：${moreTitles}${archivedHint}`
          : `项目 ID #${dp.projectId.slice(0, 6)}${archivedHint}`,
        keywords: `${dp.projectId} ${dp.sampleTitles.join(' ')}`,
      });
    }

    if (
      currentBoundId &&
      !desktopProjects.some((dp) => dp.projectId === currentBoundId)
    ) {
      opts.push({
        value: currentBoundId,
        label: `已绑定项目 #${currentBoundId.slice(0, 6)}`,
        description: `项目 ID ${currentBoundId}`,
      });
    }

    return opts;
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && showCreateModal) setShowCreateModal(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showCreateModal]);

  function openCreateModal() {
    setMode('create');
    setName('');
    setLocalPath('');
    setSelectedAgentIds(agents.filter((a) => a.enabled).map((a) => a.id));
    setUseWorktree(settings?.useWorktree ?? true);
    setPreferDesktop(false);
    setEngineProjectId('');
    setSyncNotion(Boolean(settings?.notionEnabled));
    setShowCreateModal(true);
  }

  async function handlePickFinder() {
    setPicking(true);
    try {
      const res = await pickFolderNative();
      if (!res.supported) {
        onNotify('当前系统不支持 Finder 原生选框，请点「新建 / 绑定项目」手动填写路径。', 'error');
        return;
      }
      if (res.cancelled || !res.folders?.length) return;

      const defaultIds = agents.filter((a) => a.enabled).map((a) => a.id);
      let bound = 0;
      for (const folder of res.folders) {
        try {
          await createOrBindProject({
            name: folder.name,
            path: folder.path,
            agentIds: defaultIds,
            useWorktree: true,
            syncNotion: false,
          });
          bound += 1;
        } catch (err) {
          onNotify(`跳过「${folder.name}」：${err instanceof Error ? err.message : '绑定失败'}`, 'error');
        }
      }
      if (bound > 0) {
        onNotify(`已通过 Finder 绑定 ${bound} 个项目目录`);
        await onReload();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '无法打开 Finder', 'error');
    } finally {
      setPicking(false);
    }
  }

  async function handleSyncNotion() {
    setSyncing(true);
    try {
      const res = await syncProjectsToNotion();
      onNotify(res.detail);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '同步到 Notion 失败', 'error');
    } finally {
      setSyncing(false);
    }
  }

  async function handleToggleProjectAgent(proj: ProjectRecord, agentId: string) {
    const exists = proj.agentIds.includes(agentId);
    const next = exists
      ? proj.agentIds.filter((id) => id !== agentId)
      : [...proj.agentIds, agentId];
    try {
      await updateProject(proj.name, { agentIds: next });
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新项目智能体失败', 'error');
    }
  }

  async function handleToggleWorktree(proj: ProjectRecord) {
    try {
      await updateProject(proj.name, { useWorktree: !proj.useWorktree });
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新 Worktree 策略失败', 'error');
    }
  }

  async function handleToggleDesktopMode(proj: ProjectRecord) {
    try {
      await updateProject(proj.name, { preferDesktop: !proj.preferDesktop });
      onNotify(
        !proj.preferDesktop
          ? `项目「${proj.name}」已切为反重力桌面客户端直连（会话将出现在客户端左侧栏）`
          : `项目「${proj.name}」已切回 agy 全自动闭环模式`,
      );
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '切换投递方式失败', 'error');
    }
  }

  async function handleChangeDesktopProject(proj: ProjectRecord, nextId: string) {
    try {
      await updateProject(proj.name, {
        engineProjectId: nextId || null,
        preferDesktop: nextId ? true : proj.preferDesktop,
      });
      onNotify(
        nextId
          ? `已将「${proj.name}」关联至反重力客户端项目并开启桌面直连`
          : `已清除「${proj.name}」的客户端项目绑定`,
      );
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新客户端项目绑定失败', 'error');
    }
  }

  async function handleDelete(projName: string) {
    try {
      await deleteProject(projName);
      setConfirmDelete(null);
      onNotify(`已移除项目绑定「${projName}」（不删除本地文件）`);
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '移除失败', 'error');
    }
  }

  async function handleSubmitModal(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    try {
      const res = await createOrBindProject({
        name: name.trim(),
        path: mode === 'bind' ? localPath.trim() : undefined,
        createDir: mode === 'create',
        agentIds: selectedAgentIds,
        useWorktree,
        preferDesktop,
        engineProjectId: engineProjectId || null,
        syncNotion,
      });
      setShowCreateModal(false);
      onNotify(
        res.notionSync?.ok
          ? `已${mode === 'create' ? '新建' : '绑定'}项目「${res.project.name}」，${res.notionSync.detail}`
          : `已${mode === 'create' ? '新建' : '绑定'}项目「${res.project.name}」`,
      );
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  const primarySelectedAgent = agents.find((a) => a.id === selectedAgentIds[0]);
  const previewRootDir =
    primarySelectedAgent?.rootDir.trim() || settings?.defaultProjectRoot || '~/Workspace';

  return (
    <div className="space-y-4">
      {/* Top Action Strip */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          单个项目可绑定多个智能体协同；新建项目自动落在所属智能体根目录下并可同步至 Notion 下拉列表。
        </p>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" className="btn btn-sm" onClick={handlePickFinder} disabled={picking}>
            <FolderIcon className="w-3.5 h-3.5" />
            <span>{picking ? '等待选择…' : 'Finder 选目录'}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={handleSyncNotion}
            disabled={syncing || !settings?.notionEnabled}
            title={settings?.notionEnabled ? '推送所有项目名到 Notion 下拉选项' : '请先启用 Notion 集成'}
          >
            <RefreshIcon className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>同步到 Notion</span>
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal}>
            <PlusIcon className="w-3.5 h-3.5" />
            <span>新建 / 绑定项目</span>
          </button>
        </div>
      </div>

      {/* Projects Routing Table */}
      <section className="panel overflow-hidden" aria-label="已绑定项目列表">
        {projects.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium">还没有绑定本地项目</p>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-muted)' }}>
              点击「Finder 选目录」批量导入现有仓库，或点「新建 / 绑定项目」在智能体目录下创建新项目。
            </p>
          </div>
        ) : (
          <div className="divide-y divide-theme">
            <div
              className="hidden lg:grid grid-cols-[minmax(0,1.05fr)_minmax(0,0.9fr)_250px_92px_138px] gap-4 px-4 py-2.5 text-xs font-medium"
              style={{ background: 'var(--surface-subtle)', color: 'var(--text-muted)' }}
            >
              <div>项目与本地路径</div>
              <div>协作智能体（点选切换）</div>
              <div>投递去向（客户端 / agy）</div>
              <div>Git 隔离</div>
              <div className="text-right">操作</div>
            </div>

            {projects.map((proj) => (
              <div
                key={proj.name}
                className="px-4 py-3.5 flex flex-col lg:grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.9fr)_250px_92px_138px] lg:items-center gap-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-medium truncate">{proj.name}</span>
                    {proj.isGitRepo ? (
                      <span className="chip">
                        <GitBranchIcon className="w-3 h-3" />
                        Git
                      </span>
                    ) : proj.exists ? (
                      <span className="chip">目录</span>
                    ) : (
                      <span className="status-inline text-xs" style={{ color: 'var(--danger-text)' }}>
                        <span className="status-dot" style={{ background: 'var(--dot-danger)' }} />
                        缺失
                      </span>
                    )}
                  </div>
                  <div
                    className="mt-0.5 text-xs font-mono truncate"
                    style={{ color: 'var(--text-muted)' }}
                    title={proj.path}
                  >
                    {proj.path}
                  </div>
                </div>

                {/* Inline N:M Monochrome Agent Chips */}
                <div className="flex flex-wrap gap-1.5">
                  {agents.map((a) => {
                    const active = proj.agentIds.includes(a.id);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => handleToggleProjectAgent(proj, a.id)}
                        aria-pressed={active}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors"
                        style={{
                          border: `1px solid ${active ? 'var(--text-primary)' : 'var(--border)'}`,
                          background: active ? 'var(--btn-primary-bg)' : 'var(--surface)',
                          color: active ? 'var(--btn-primary-fg)' : 'var(--text-secondary)',
                        }}
                      >
                        {active && <CheckIcon className="w-3 h-3" />}
                        <span>{a.name}</span>
                      </button>
                    );
                  })}
                  {proj.agentIds.length === 0 && (
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      全部已启用智能体
                    </span>
                  )}
                </div>

                {/* Desktop App vs agy CLI Delivery Target */}
                <div className="space-y-1.5 min-w-0">
                  <button
                    type="button"
                    className={`btn btn-sm w-full justify-between ${proj.preferDesktop ? 'btn-primary' : ''}`}
                    onClick={() => handleToggleDesktopMode(proj)}
                    title={
                      proj.preferDesktop
                        ? '当前派单直接建到反重力桌面客户端左侧栏（点此切回 agy 全自动）'
                        : '当前走 agy CLI 全自动闭环（点此切为直连反重力桌面客户端）'
                    }
                  >
                    <span>{proj.preferDesktop ? '反重力桌面客户端' : 'agy 全自动闭环'}</span>
                    <span className="text-[11px] opacity-75">切换</span>
                  </button>

                  {proj.preferDesktop && (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1 min-w-0">
                        <div className="min-w-0 flex-1">
                          <CustomSelect
                            ariaLabel={`选择 ${proj.name} 对应的反重力客户端项目`}
                            size="sm"
                            searchable
                            searchPlaceholder="按对话标题或项目 ID 搜索…"
                            menuWidth={360}
                            value={proj.engineProjectId ?? ''}
                            options={buildDesktopProjectOptions(proj.engineProjectId)}
                            onChange={(val) => void handleChangeDesktopProject(proj, val)}
                            footerHint={`共发现 ${desktopProjects.length} 个客户端项目。反重力本地接口仅返回项目 ID，此处按各项目内最近活跃对话识别。`}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm shrink-0"
                          style={{ minHeight: 30, padding: '0 6px' }}
                          onClick={loadDesktopProjects}
                          disabled={refreshingDesktop}
                          title="刷新反重力客户端项目列表"
                          aria-label="刷新反重力客户端项目列表"
                        >
                          <RefreshIcon
                            className={`w-3.5 h-3.5 ${refreshingDesktop ? 'animate-spin' : ''}`}
                          />
                        </button>
                      </div>
                      <p className="text-[11px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                        {proj.engineProjectId
                          ? `共 ${desktopProjects.length} 个客户端项目 · 按活跃对话识别归属`
                          : `已发现 ${desktopProjects.length} 个客户端项目，支持按对话搜索`}
                      </p>
                    </div>
                  )}
                </div>

                <div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => handleToggleWorktree(proj)}
                    disabled={!proj.isGitRepo}
                    title={proj.isGitRepo ? '按任务自动创建仓库外 git worktree' : '仅 Git 仓库支持'}
                  >
                    {proj.isGitRepo ? (proj.useWorktree ? 'Worktree 开' : '直接修改') : '不适用'}
                  </button>
                </div>

                <div className="flex items-center lg:justify-end gap-1.5">
                  {onBrowseFiles && proj.exists && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onBrowseFiles(proj.name)}
                      title={`浏览 ${proj.name} 项目文件`}
                    >
                      <FolderIcon className="w-3.5 h-3.5" />
                      <span>文件</span>
                    </button>
                  )}
                  {confirmDelete === proj.name ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => handleDelete(proj.name)}
                      >
                        确认
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setConfirmDelete(null)}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost btn-danger"
                      aria-label={`移除项目 ${proj.name}`}
                      onClick={() => setConfirmDelete(proj.name)}
                    >
                      <TrashIcon className="w-3.5 h-3.5" />
                      <span>移除</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Create / Bind Project Modal */}
      {showCreateModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0, 0, 0, 0.42)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowCreateModal(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="新建或绑定项目"
            className="w-full max-w-lg rounded-xl overflow-hidden"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div
              className="px-5 py-3.5 flex items-center justify-between"
              style={{ borderBottom: '1px solid var(--border)' }}
            >
              <h2 className="text-sm font-semibold">新建 / 绑定项目</h2>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="关闭弹窗"
                onClick={() => setShowCreateModal(false)}
              >
                <CloseIcon className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSubmitModal} className="p-5 space-y-4">
              <div className="flex gap-2">
                <button
                  type="button"
                  className={`btn btn-sm flex-1 ${mode === 'create' ? 'btn-primary' : ''}`}
                  onClick={() => setMode('create')}
                >
                  在智能体目录下新建
                </button>
                <button
                  type="button"
                  className={`btn btn-sm flex-1 ${mode === 'bind' ? 'btn-primary' : ''}`}
                  onClick={() => setMode('bind')}
                >
                  绑定已有本地目录
                </button>
              </div>

              <div>
                <label htmlFor="proj-name" className="field-label">
                  项目名称（对应 Notion 项目名）
                </label>
                <input
                  id="proj-name"
                  type="text"
                  required
                  spellCheck={false}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：billing-api"
                  className="field-input"
                />
                {mode === 'create' && (
                  <p className="mt-1 text-xs font-mono truncate" style={{ color: 'var(--text-muted)' }}>
                    目录：{previewRootDir}/{name.trim() || '<project-name>'}
                  </p>
                )}
              </div>

              {mode === 'bind' && (
                <div>
                  <label htmlFor="proj-path" className="field-label">
                    本地绝对路径
                  </label>
                  <input
                    id="proj-path"
                    type="text"
                    required
                    spellCheck={false}
                    value={localPath}
                    onChange={(e) => setLocalPath(e.target.value)}
                    placeholder="~/Workspace/my-repo"
                    className="field-input font-mono"
                  />
                </div>
              )}

              <div>
                <div className="field-label">分配协作智能体（可多选）</div>
                <div className="flex flex-wrap gap-2">
                  {agents.map((a) => {
                    const checked = selectedAgentIds.includes(a.id);
                    return (
                      <button
                        key={a.id}
                        type="button"
                        aria-pressed={checked}
                        onClick={() =>
                          setSelectedAgentIds((prev) =>
                            prev.includes(a.id)
                              ? prev.filter((id) => id !== a.id)
                              : [...prev, a.id],
                          )
                        }
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium cursor-pointer"
                        style={{
                          border: `1px solid ${checked ? 'var(--text-primary)' : 'var(--border)'}`,
                          background: checked ? 'var(--btn-primary-bg)' : 'var(--surface)',
                          color: checked ? 'var(--btn-primary-fg)' : 'var(--text-secondary)',
                        }}
                      >
                        {checked && <CheckIcon className="w-3 h-3" />}
                        <span>{a.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2.5">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={preferDesktop}
                    onChange={(e) => setPreferDesktop(e.target.checked)}
                  />
                  <span>派单直接建到「反重力桌面客户端」左侧栏</span>
                </label>

                {preferDesktop && desktopProjects.length > 0 && (
                  <div>
                    <label htmlFor="proj-desktop-id" className="field-label">
                      关联反重力客户端项目（共 {desktopProjects.length} 个 · 按最近活跃对话识别）
                    </label>
                    <CustomSelect
                      id="proj-desktop-id"
                      ariaLabel="关联反重力客户端项目"
                      searchable
                      searchPlaceholder="输入对话标题或 ID 搜索…"
                      menuWidth={420}
                      value={engineProjectId}
                      options={buildDesktopProjectOptions(engineProjectId)}
                      onChange={setEngineProjectId}
                      footerHint="反重力本地接口仅返回项目 ID，此处按各项目内最近活跃对话识别。"
                    />
                  </div>
                )}

                <div className="flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={useWorktree}
                      onChange={(e) => setUseWorktree(e.target.checked)}
                    />
                    <span>启用 Git Worktree 隔离</span>
                  </label>
                  <label className="flex items-center gap-2 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={syncNotion}
                      onChange={(e) => setSyncNotion(e.target.checked)}
                      disabled={!settings?.notionEnabled}
                    />
                    <span style={{ color: settings?.notionEnabled ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                      同步到 Notion 项目下拉
                    </span>
                  </label>
                </div>
              </div>

              <div className="pt-2 flex justify-end gap-2">
                <button type="button" className="btn" onClick={() => setShowCreateModal(false)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? '处理中…' : mode === 'create' ? '创建项目' : '绑定项目'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
