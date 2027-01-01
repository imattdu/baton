import { useEffect, useState } from 'react';
import type {
  AgentProfile,
  AgentRole,
  AgyModelInfo,
  EngineAvailability,
  EngineKind,
  PermissionPolicy,
} from '../../shared/types.js';
import {
  createAgent,
  deleteAgent,
  fetchEngineModels,
  updateAgent,
} from '../api.js';
import { CustomSelect } from './CustomSelect.js';
import {
  CloseIcon,
  EditIcon,
  PlusIcon,
  ShieldIcon,
  TrashIcon,
} from './Icons.js';
import { ModelPicker, formatModelDisplay } from './ModelPicker.js';

interface AgentsViewProps {
  agents: AgentProfile[];
  engines: EngineAvailability[];
  defaultProjectRoot: string;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
  onReload: () => Promise<void>;
}

const ROLE_OPTIONS: { value: AgentRole; label: string }[] = [
  { value: 'coordinator', label: '主控编排 (Coordinator)' },
  { value: 'developer', label: '研发实现 (Developer)' },
  { value: 'tester', label: '测试验证 (Tester)' },
  { value: 'reviewer', label: '代码审查 (Reviewer)' },
  { value: 'researcher', label: '调研分析 (Researcher)' },
  { value: 'custom', label: '自定义角色' },
];

const ENGINE_OPTIONS: { value: EngineKind; label: string }[] = [
  { value: 'agy', label: 'Antigravity CLI (agy · 全自动闭环)' },
  { value: 'antigravity-app', label: '反重力桌面客户端（直连左侧项目栏）' },
  { value: 'claude', label: 'Claude Code CLI' },
  { value: 'codex', label: 'OpenAI Codex CLI' },
  { value: 'mock', label: 'Mock 演示引擎（零成本联调）' },
];

const POLICY_OPTIONS: { value: PermissionPolicy; label: string }[] = [
  { value: 'request-review', label: '请求审查' },
  { value: 'auto', label: '自动权限' },
  { value: 'yolo', label: '极速无限制' },
];

interface DraftAgent {
  id?: string;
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
}

export function AgentsView({
  agents,
  engines,
  defaultProjectRoot,
  onNotify,
  onReload,
}: AgentsViewProps) {
  const [editing, setEditing] = useState<DraftAgent | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<AgyModelInfo[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Auto-load available agy models quietly so the 2-level ModelPicker is immediately populated
  useEffect(() => {
    let cancelled = false;
    fetchEngineModels(false)
      .then((res) => {
        if (!cancelled) setModels(res.models);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && editing) setEditing(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing]);

  function openCreate() {
    setIsNew(true);
    setEditing({
      name: '',
      role: 'developer',
      engine: 'agy',
      binaryPath: '',
      model: '',
      permissionPolicy: 'auto',
      sandbox: true,
      systemPrompt: '',
      rootDir: defaultProjectRoot,
      isDefault: false,
      enabled: true,
    });
  }

  function openEdit(agent: AgentProfile) {
    setIsNew(false);
    setEditing({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      engine: agent.engine,
      binaryPath: agent.binaryPath,
      model: agent.model,
      permissionPolicy: agent.permissionPolicy,
      sandbox: agent.sandbox,
      systemPrompt: agent.systemPrompt,
      rootDir: agent.rootDir,
      isDefault: agent.isDefault,
      enabled: agent.enabled,
    });
  }

  async function handleLoadModels(force = false) {
    setLoadingModels(true);
    try {
      const res = await fetchEngineModels(force);
      setModels(res.models);
      onNotify(`已拉取 ${res.models.length} 个可用模型（${res.source === 'live' ? '本机 agy' : '内置列表'}）`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '拉取模型失败', 'error');
    } finally {
      setLoadingModels(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!editing || !editing.name.trim()) return;
    setSaving(true);
    try {
      if (isNew) {
        await createAgent(editing);
        onNotify(`已创建智能体「${editing.name.trim()}」`);
      } else if (editing.id) {
        await updateAgent(editing.id, editing);
        onNotify(`已保存智能体「${editing.name.trim()}」`);
      }
      setEditing(null);
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleEnabled(agent: AgentProfile) {
    try {
      await updateAgent(agent.id, { enabled: !agent.enabled });
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新状态失败', 'error');
    }
  }

  async function handleDelete(id: string) {
    try {
      await deleteAgent(id);
      setConfirmDeleteId(null);
      onNotify('已删除智能体');
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '删除失败', 'error');
    }
  }

  return (
    <div className="space-y-4">
      {/* Quiet Engine Strip + Primary Action */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div
          className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 py-2 rounded-lg text-xs"
          style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border)' }}
        >
          <span style={{ color: 'var(--text-muted)' }}>本机引擎</span>
          {engines.map((eng) => (
            <span
              key={eng.engine}
              className="inline-flex items-center gap-1.5"
              title={eng.binaryPath || '未检测到可执行文件'}
            >
              <span
                className="status-dot"
                style={{ background: eng.available ? 'var(--dot-ok)' : 'var(--border-strong)' }}
              />
              <span className="font-mono font-medium">{eng.engine}</span>
              <span style={{ color: 'var(--text-muted)' }}>
                {eng.available ? eng.version || '就绪' : '未安装'}
              </span>
            </span>
          ))}
        </div>

        <button type="button" className="btn btn-primary btn-sm shrink-0" onClick={openCreate}>
          <PlusIcon className="w-3.5 h-3.5" />
          <span>新建智能体</span>
        </button>
      </div>

      {/* Agents Hairline Table */}
      <section className="panel overflow-hidden" aria-label="已配置智能体列表">
        <div
          className="hidden lg:grid grid-cols-[minmax(0,1.25fr)_100px_150px_110px_minmax(0,1fr)_144px] gap-3 px-4 py-2.5 text-xs font-medium"
          style={{ background: 'var(--surface-subtle)', color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}
        >
          <div>名称与角色</div>
          <div>引擎</div>
          <div>模型</div>
          <div>权限</div>
          <div>默认项目目录</div>
          <div className="text-right">操作</div>
        </div>

        <div className="divide-y divide-theme">
          {agents.map((agent) => {
            const roleLabel =
              ROLE_OPTIONS.find((r) => r.value === agent.role)?.label.split(' ')[0] ?? agent.role;
            const policyLabel =
              POLICY_OPTIONS.find((p) => p.value === agent.permissionPolicy)?.label ??
              agent.permissionPolicy;
            return (
              <div
                key={agent.id}
                className="px-4 py-3.5 flex flex-col lg:grid lg:grid-cols-[minmax(0,1.25fr)_100px_150px_110px_minmax(0,1fr)_144px] lg:items-center gap-2 lg:gap-3"
                style={{ opacity: agent.enabled ? 1 : 0.55 }}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13.5px] font-medium truncate">{agent.name}</span>
                    <span className="chip">{roleLabel}</span>
                    {agent.isDefault && <span className="chip chip-strong">默认主控</span>}
                    {!agent.enabled && <span className="chip">已停用</span>}
                  </div>
                  <div className="mt-0.5 text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                    <span className="font-mono">{agent.id}</span>
                    {agent.systemPrompt ? ` · ${agent.systemPrompt}` : ''}
                  </div>
                </div>

                <div className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                  {agent.engine}
                </div>

                <div className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>
                  {(() => {
                    const disp = formatModelDisplay(agent.model, models);
                    if (!disp) return '默认模型';
                    return (
                      <span title={agent.model}>
                        {disp.family}
                        {disp.effort ? ` · ${disp.effort}` : ''}
                      </span>
                    );
                  })()}
                </div>

                <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--text-secondary)' }}>
                  <ShieldIcon className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
                  <span>{policyLabel}</span>
                </div>

                <div
                  className="text-xs font-mono truncate"
                  style={{ color: 'var(--text-muted)' }}
                  title={agent.rootDir}
                >
                  {agent.rootDir || defaultProjectRoot}
                </div>

                <div className="flex items-center lg:justify-end gap-1.5 pt-1 lg:pt-0">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => handleToggleEnabled(agent)}
                  >
                    {agent.enabled ? '停用' : '启用'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    aria-label={`编辑 ${agent.name}`}
                    onClick={() => openEdit(agent)}
                  >
                    <EditIcon className="w-3.5 h-3.5" />
                  </button>
                  {confirmDeleteId === agent.id ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => handleDelete(agent.id)}
                    >
                      确认
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-icon btn-danger"
                      aria-label={`删除 ${agent.name}`}
                      disabled={agents.length <= 1}
                      onClick={() => setConfirmDeleteId(agent.id)}
                    >
                      <TrashIcon className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Edit / Create Agent Centered Modal */}
      {editing && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6"
          style={{ background: 'rgba(0, 0, 0, 0.42)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditing(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={isNew ? '新建智能体' : '编辑智能体'}
            className="w-full max-w-[580px] max-h-[88vh] rounded-2xl overflow-hidden flex flex-col"
            style={{
              background: 'var(--surface)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            <div
              className="px-6 py-4 flex items-center justify-between shrink-0"
              style={{ borderBottom: '1px solid var(--border)' }}
            >
              <h2 className="text-sm font-semibold">
                {isNew ? '新建智能体' : `编辑 · ${editing.name}`}
              </h2>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                aria-label="关闭编辑弹窗"
                onClick={() => setEditing(null)}
              >
                <CloseIcon className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={handleSave}
              className="flex-1 overflow-y-auto drawer-scroll p-6 space-y-4"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="agent-name" className="field-label">
                    名称
                  </label>
                  <input
                    id="agent-name"
                    type="text"
                    required
                    value={editing.name}
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    placeholder="例如：前端工程师"
                    className="field-input"
                  />
                </div>
                <div>
                  <label htmlFor="agent-role" className="field-label">
                    职责角色
                  </label>
                  <CustomSelect
                    id="agent-role"
                    ariaLabel="职责角色"
                    value={editing.role}
                    options={ROLE_OPTIONS.map((r) => ({ value: r.value, label: r.label }))}
                    onChange={(v) => setEditing({ ...editing, role: v as AgentRole })}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="agent-engine" className="field-label">
                    底层引擎
                  </label>
                  <CustomSelect
                    id="agent-engine"
                    ariaLabel="底层引擎"
                    value={editing.engine}
                    options={ENGINE_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                    onChange={(v) =>
                      setEditing({
                        ...editing,
                        engine: v as EngineKind,
                        binaryPath: '',
                      })
                    }
                  />
                </div>

                <div>
                  <label htmlFor="agent-policy" className="field-label">
                    本地权限策略
                  </label>
                  <CustomSelect
                    id="agent-policy"
                    ariaLabel="本地权限策略"
                    value={editing.permissionPolicy}
                    options={POLICY_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                    onChange={(v) =>
                      setEditing({
                        ...editing,
                        permissionPolicy: v as PermissionPolicy,
                      })
                    }
                  />
                </div>
              </div>

              <div>
                <label htmlFor="agent-model" className="field-label">
                  模型与思考力度
                </label>
                <ModelPicker
                  id="agent-model"
                  value={editing.model}
                  engine={editing.engine}
                  models={models}
                  loading={loadingModels}
                  onRefresh={() => void handleLoadModels(true)}
                  onChange={(modelId) => setEditing({ ...editing, model: modelId })}
                />
              </div>

              <div>
                <label htmlFor="agent-rootdir" className="field-label">
                  默认项目根目录
                </label>
                <input
                  id="agent-rootdir"
                  type="text"
                  spellCheck={false}
                  value={editing.rootDir}
                  onChange={(e) => setEditing({ ...editing, rootDir: e.target.value })}
                  placeholder={defaultProjectRoot}
                  className="field-input font-mono"
                />
              </div>

              <div>
                <label htmlFor="agent-bin" className="field-label">
                  CLI 可执行文件路径（可选，留空自动探测）
                </label>
                <input
                  id="agent-bin"
                  type="text"
                  spellCheck={false}
                  value={editing.binaryPath}
                  onChange={(e) => setEditing({ ...editing, binaryPath: e.target.value })}
                  placeholder="~/.local/bin/agy"
                  className="field-input font-mono"
                />
              </div>

              <div>
                <label htmlFor="agent-prompt" className="field-label">
                  角色指令（System Prompt）
                </label>
                <textarea
                  id="agent-prompt"
                  rows={4}
                  value={editing.systemPrompt}
                  onChange={(e) => setEditing({ ...editing, systemPrompt: e.target.value })}
                  placeholder="描述该智能体的专长、编码规范、验证标准或禁止事项…"
                  className="field-textarea"
                />
              </div>

              <div className="flex flex-wrap gap-5 pt-1">
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editing.sandbox}
                    onChange={(e) => setEditing({ ...editing, sandbox: e.target.checked })}
                  />
                  <span>启用沙箱保护</span>
                </label>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editing.isDefault}
                    onChange={(e) => setEditing({ ...editing, isDefault: e.target.checked })}
                  />
                  <span>设为全局默认主控</span>
                </label>
              </div>

              <div
                className="pt-4 flex justify-end gap-2"
                style={{ borderTop: '1px solid var(--border)' }}
              >
                <button type="button" className="btn" onClick={() => setEditing(null)}>
                  取消
                </button>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? '保存中…' : '保存智能体'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
