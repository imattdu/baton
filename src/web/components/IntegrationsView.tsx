import { useEffect, useState } from 'react';
import type { AppSettings, BotStatus, SourceStatus } from '../../shared/types.js';
import {
  type AdapterCatalogItem,
  testNotionConnection,
  testSlackBot,
  triggerNotionPoll,
  updateSettings,
} from '../api.js';
import { CheckIcon, RefreshIcon, ShieldIcon } from './Icons.js';

interface IntegrationsViewProps {
  settings: AppSettings;
  sourceCatalog: AdapterCatalogItem[];
  botCatalog: AdapterCatalogItem[];
  sourceStatus: SourceStatus | null;
  botStatus: BotStatus | null;
  onNotify: (msg: string, tone?: 'ok' | 'error') => void;
  onReload: () => Promise<void>;
}

export function IntegrationsView({
  settings,
  sourceCatalog,
  botCatalog,
  sourceStatus,
  botStatus,
  onNotify,
  onReload,
}: IntegrationsViewProps) {
  const [notionEnabled, setNotionEnabled] = useState(settings.notionEnabled);
  const [notionToken, setNotionToken] = useState('');
  const [notionDatabaseId, setNotionDatabaseId] = useState(settings.notionDatabaseId);
  const [pollIntervalSeconds, setPollIntervalSeconds] = useState(settings.pollIntervalSeconds);
  const [notionStatusProp, setNotionStatusProp] = useState(settings.notionStatusProp);
  const [notionProjectProp, setNotionProjectProp] = useState(settings.notionProjectProp);
  const [notionAgentProp, setNotionAgentProp] = useState(settings.notionAgentProp);
  const [notionSaving, setNotionSaving] = useState(false);
  const [notionTesting, setNotionTesting] = useState(false);
  const [notionTestMsg, setNotionTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [slackBotEnabled, setSlackBotEnabled] = useState(settings.slackBotEnabled);
  const [slackAppToken, setSlackAppToken] = useState('');
  const [slackBotToken, setSlackBotToken] = useState('');
  const [slackDefaultChannelId, setSlackDefaultChannelId] = useState(settings.slackDefaultChannelId);
  const [slackAllowedUsers, setSlackAllowedUsers] = useState(settings.slackAllowedUsers.join(', '));
  const [slackAllowedChannels, setSlackAllowedChannels] = useState(
    settings.slackAllowedChannels.join(', '),
  );
  const [slackWebhookEnabled, setSlackWebhookEnabled] = useState(settings.slackWebhookEnabled);
  const [slackWebhookUrl, setSlackWebhookUrl] = useState('');
  const [slackSaving, setSlackSaving] = useState(false);
  const [slackTesting, setSlackTesting] = useState(false);
  const [slackTestMsg, setSlackTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [maxConcurrency, setMaxConcurrency] = useState(settings.maxConcurrency);
  const [defaultProjectRoot, setDefaultProjectRoot] = useState(settings.defaultProjectRoot);
  const [publicBaseUrl, setPublicBaseUrl] = useState(settings.publicBaseUrl);
  const [useWorktree, setUseWorktree] = useState(settings.useWorktree);
  const [globalSaving, setGlobalSaving] = useState(false);

  useEffect(() => {
    setNotionEnabled(settings.notionEnabled);
    setNotionToken('');
    setNotionDatabaseId(settings.notionDatabaseId);
    setPollIntervalSeconds(settings.pollIntervalSeconds);
    setNotionStatusProp(settings.notionStatusProp);
    setNotionProjectProp(settings.notionProjectProp);
    setNotionAgentProp(settings.notionAgentProp);

    setSlackBotEnabled(settings.slackBotEnabled);
    setSlackAppToken('');
    setSlackBotToken('');
    setSlackDefaultChannelId(settings.slackDefaultChannelId);
    setSlackAllowedUsers(settings.slackAllowedUsers.join(', '));
    setSlackAllowedChannels(settings.slackAllowedChannels.join(', '));
    setSlackWebhookEnabled(settings.slackWebhookEnabled);
    setSlackWebhookUrl('');

    setMaxConcurrency(settings.maxConcurrency);
    setDefaultProjectRoot(settings.defaultProjectRoot);
    setPublicBaseUrl(settings.publicBaseUrl);
    setUseWorktree(settings.useWorktree);
  }, [settings]);

  async function handleSaveNotion(e: React.FormEvent) {
    e.preventDefault();
    setNotionSaving(true);
    try {
      await updateSettings({
        notionEnabled,
        ...(notionToken.trim() ? { notionToken: notionToken.trim() } : {}),
        notionDatabaseId,
        pollIntervalSeconds: Number(pollIntervalSeconds) || 20,
        notionStatusProp,
        notionProjectProp,
        notionAgentProp,
      });
      setNotionToken('');
      onNotify('Notion 需求源配置已保存');
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存 Notion 配置失败', 'error');
    } finally {
      setNotionSaving(false);
    }
  }

  async function handleTestNotion() {
    setNotionTesting(true);
    setNotionTestMsg(null);
    try {
      const res = await testNotionConnection({
        ...(notionToken.trim() ? { notionToken: notionToken.trim() } : {}),
        notionDatabaseId,
        notionStatusProp,
      });
      setNotionTestMsg({ ok: res.ok, text: res.detail });
    } catch (err) {
      setNotionTestMsg({
        ok: false,
        text: err instanceof Error ? err.message : '连接测试失败',
      });
    } finally {
      setNotionTesting(false);
    }
  }

  async function handlePollNotion() {
    try {
      const res = await triggerNotionPoll();
      if (res.skipped) {
        onNotify('请先勾选「启用 Notion 轮询」并保存凭据后再巡检', 'error');
      } else {
        onNotify(`巡检完成：扫描 ${res.polled} 条，新派单 ${res.started} 条，续跑 ${res.resumed} 条`);
        await onReload();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '巡检失败', 'error');
    }
  }

  async function handleSaveSlack(e: React.FormEvent) {
    e.preventDefault();
    setSlackSaving(true);
    try {
      await updateSettings({
        slackBotEnabled,
        ...(slackAppToken.trim() ? { slackAppToken: slackAppToken.trim() } : {}),
        ...(slackBotToken.trim() ? { slackBotToken: slackBotToken.trim() } : {}),
        slackDefaultChannelId,
        slackAllowedUsers: slackAllowedUsers
          .split(/[\s,，;；\n]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        slackAllowedChannels: slackAllowedChannels
          .split(/[\s,，;；\n]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        slackWebhookEnabled,
        ...(slackWebhookUrl.trim() ? { slackWebhookUrl: slackWebhookUrl.trim() } : {}),
      });
      setSlackAppToken('');
      setSlackBotToken('');
      setSlackWebhookUrl('');
      onNotify('Slack Bot 配置已保存');
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存 Slack 配置失败', 'error');
    } finally {
      setSlackSaving(false);
    }
  }

  async function handleTestSlack(mode: 'socket' | 'webhook') {
    setSlackTesting(true);
    setSlackTestMsg(null);
    try {
      const res = await testSlackBot(mode, {
        ...(slackAppToken.trim() ? { slackAppToken: slackAppToken.trim() } : {}),
        ...(slackBotToken.trim() ? { slackBotToken: slackBotToken.trim() } : {}),
        ...(slackWebhookUrl.trim() ? { slackWebhookUrl: slackWebhookUrl.trim() } : {}),
      });
      setSlackTestMsg({ ok: res.ok, text: res.detail });
    } catch (err) {
      setSlackTestMsg({
        ok: false,
        text: err instanceof Error ? err.message : 'Slack 测试失败',
      });
    } finally {
      setSlackTesting(false);
    }
  }

  async function handleSaveGlobal(e: React.FormEvent) {
    e.preventDefault();
    setGlobalSaving(true);
    try {
      await updateSettings({
        maxConcurrency: Number(maxConcurrency) || 3,
        defaultProjectRoot,
        publicBaseUrl,
        useWorktree,
      });
      onNotify('全局运行配置已保存');
      await onReload();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '保存失败', 'error');
    } finally {
      setGlobalSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Section 1: Notion REST API */}
      <section className="panel overflow-hidden" aria-label="需求源集成">
        <div
          className="px-5 py-4 flex flex-wrap items-center justify-between gap-3"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-sm font-semibold">Notion 需求看板（官方 REST API）</h2>
              <span className="status-inline text-xs" style={{ color: 'var(--text-secondary)' }}>
                <span
                  className="status-dot"
                  style={{
                    background:
                      sourceStatus?.enabled && sourceStatus.configured
                        ? sourceStatus.lastError
                          ? 'var(--dot-danger)'
                          : 'var(--dot-ok)'
                        : 'var(--border-strong)',
                  }}
                />
                {sourceStatus?.enabled && sourceStatus.configured
                  ? sourceStatus.lastError
                    ? '异常'
                    : '运行中'
                  : '未启用'}
              </span>
            </div>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
              直接调用 Notion REST API 轮询数据库，无需 MCP；支持 [AI] 评论自动去重、用户回复免拖拽续跑与结果回写。
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={notionEnabled}
              onChange={(e) => setNotionEnabled(e.target.checked)}
            />
            <span>启用轮询</span>
          </label>
        </div>

        <form onSubmit={handleSaveNotion} className="p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="notion-token" className="field-label flex items-center gap-2">
                <span>Integration Token（ntn_ / secret_）</span>
                {settings.notionTokenConfigured && <span className="chip">已配置</span>}
              </label>
              <input
                id="notion-token"
                type="password"
                spellCheck={false}
                autoComplete="off"
                value={notionToken}
                onChange={(e) => setNotionToken(e.target.value)}
                placeholder={
                  settings.notionTokenConfigured
                    ? '已配置（留空保持不变，粘贴新密钥可覆盖）'
                    : 'ntn_xxxxxxxxxxxxxxxx'
                }
                className="field-input font-mono"
              />
            </div>

            <div>
              <label htmlFor="notion-db" className="field-label">
                Database ID 或 Notion 数据库链接
              </label>
              <input
                id="notion-db"
                type="text"
                spellCheck={false}
                value={notionDatabaseId}
                onChange={(e) => setNotionDatabaseId(e.target.value)}
                placeholder="直接粘贴 Notion 数据库页面 URL 或 32 位 ID"
                className="field-input font-mono"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div>
              <label htmlFor="notion-poll-sec" className="field-label">
                轮询间隔（秒）
              </label>
              <input
                id="notion-poll-sec"
                type="number"
                min={10}
                max={300}
                value={pollIntervalSeconds}
                onChange={(e) => setPollIntervalSeconds(Number(e.target.value))}
                className="field-input tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="notion-status-prop" className="field-label">
                状态列名
              </label>
              <input
                id="notion-status-prop"
                type="text"
                value={notionStatusProp}
                onChange={(e) => setNotionStatusProp(e.target.value)}
                className="field-input"
              />
            </div>
            <div>
              <label htmlFor="notion-project-prop" className="field-label">
                项目列名
              </label>
              <input
                id="notion-project-prop"
                type="text"
                value={notionProjectProp}
                onChange={(e) => setNotionProjectProp(e.target.value)}
                className="field-input"
              />
            </div>
            <div>
              <label htmlFor="notion-agent-prop" className="field-label">
                智能体列名（可选）
              </label>
              <input
                id="notion-agent-prop"
                type="text"
                value={notionAgentProp}
                onChange={(e) => setNotionAgentProp(e.target.value)}
                className="field-input"
              />
            </div>
          </div>

          {notionTestMsg && (
            <div
              role="status"
              className="rounded-lg px-3.5 py-2 text-xs break-words"
              style={{
                background: notionTestMsg.ok ? 'var(--ok-soft)' : 'var(--danger-soft)',
                color: notionTestMsg.ok ? 'var(--ok-text)' : 'var(--danger-text)',
                border: '1px solid var(--border)',
              }}
            >
              {notionTestMsg.text}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleTestNotion}
                disabled={notionTesting}
              >
                {notionTesting ? '测试中…' : '测试连接'}
              </button>
              <button type="button" className="btn btn-sm" onClick={handlePollNotion}>
                <RefreshIcon className="w-3.5 h-3.5" />
                <span>立即巡检</span>
              </button>
            </div>
            <button type="submit" className="btn btn-primary btn-sm" disabled={notionSaving}>
              <CheckIcon className="w-3.5 h-3.5" />
              <span>{notionSaving ? '保存中…' : '保存配置'}</span>
            </button>
          </div>
        </form>

        <div
          className="px-5 py-2.5 flex flex-wrap items-center gap-2 text-xs"
          style={{ background: 'var(--surface-subtle)', borderTop: '1px solid var(--border)' }}
        >
          <span style={{ color: 'var(--text-muted)' }}>SourceAdapter：</span>
          {sourceCatalog.map((item) => (
            <span
              key={item.kind}
              className={`chip ${item.status === 'builtin' ? 'chip-strong' : ''}`}
              title={item.description}
            >
              {item.name} · {item.status === 'builtin' ? '内置' : '可扩展'}
            </span>
          ))}
        </div>
      </section>

      {/* Section 2: Slack Bot (Socket Mode) */}
      <section className="panel overflow-hidden" aria-label="群聊 Bot 集成">
        <div
          className="px-5 py-4 flex flex-wrap items-center justify-between gap-3"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-sm font-semibold">Slack 双向群聊 Bot（Socket Mode）</h2>
              <span className="status-inline text-xs" style={{ color: 'var(--text-secondary)' }}>
                <span
                  className="status-dot"
                  style={{
                    background: botStatus?.connected
                      ? 'var(--dot-ok)'
                      : botStatus?.enabled
                        ? 'var(--dot-warn)'
                        : 'var(--border-strong)',
                  }}
                />
                {botStatus?.connected
                  ? `已连接${botStatus.botName ? ` @${botStatus.botName}` : ''}`
                  : botStatus?.enabled
                    ? '连接中'
                    : '未启用'}
              </span>
            </div>
            <p className="text-xs mt-0.5" style={{ color: 'var(--text-muted)' }}>
              纯出站 WebSocket 连接，无需公网 IP。闲聊直接答（不污染 Notion）、提需求建卡派单、线程回复 0 秒续跑。
            </p>
          </div>
          <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
            <input
              type="checkbox"
              checked={slackBotEnabled}
              onChange={(e) => setSlackBotEnabled(e.target.checked)}
            />
            <span>启用 Bot</span>
          </label>
        </div>

        <form onSubmit={handleSaveSlack} className="p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="slack-app-token" className="field-label flex items-center gap-2">
                <span>App-Level Token（xapp-...）</span>
                {settings.slackAppTokenConfigured && <span className="chip">已配置</span>}
              </label>
              <input
                id="slack-app-token"
                type="password"
                spellCheck={false}
                autoComplete="off"
                value={slackAppToken}
                onChange={(e) => setSlackAppToken(e.target.value)}
                placeholder={
                  settings.slackAppTokenConfigured
                    ? '已配置（留空保持不变，粘贴新密钥可覆盖）'
                    : 'xapp-1-...'
                }
                className="field-input font-mono"
              />
            </div>

            <div>
              <label htmlFor="slack-bot-token" className="field-label flex items-center gap-2">
                <span>Bot User OAuth Token（xoxb-...）</span>
                {settings.slackBotTokenConfigured && <span className="chip">已配置</span>}
              </label>
              <input
                id="slack-bot-token"
                type="password"
                spellCheck={false}
                autoComplete="off"
                value={slackBotToken}
                onChange={(e) => setSlackBotToken(e.target.value)}
                placeholder={
                  settings.slackBotTokenConfigured
                    ? '已配置（留空保持不变，粘贴新密钥可覆盖）'
                    : 'xoxb-...'
                }
                className="field-input font-mono"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label htmlFor="slack-default-channel" className="field-label">
                默认通知频道 ID（如 #ai-inbox）
              </label>
              <input
                id="slack-default-channel"
                type="text"
                spellCheck={false}
                value={slackDefaultChannelId}
                onChange={(e) => setSlackDefaultChannelId(e.target.value)}
                placeholder="C08XXXXXXXX"
                className="field-input font-mono"
              />
            </div>

            <div>
              <label htmlFor="slack-allowed-users" className="field-label">
                <span className="inline-flex items-center gap-1">
                  <ShieldIcon className="w-3.5 h-3.5" />
                  <span>允许派单的用户白名单（User ID）</span>
                </span>
              </label>
              <input
                id="slack-allowed-users"
                type="text"
                spellCheck={false}
                value={slackAllowedUsers}
                onChange={(e) => setSlackAllowedUsers(e.target.value)}
                placeholder="必填你的 User ID（如 U01ABC，或填 * 放行全员）"
                className="field-input font-mono"
              />
            </div>

            <div>
              <label htmlFor="slack-allowed-channels" className="field-label">
                允许响应的频道白名单（留空不限）
              </label>
              <input
                id="slack-allowed-channels"
                type="text"
                spellCheck={false}
                value={slackAllowedChannels}
                onChange={(e) => setSlackAllowedChannels(e.target.value)}
                placeholder="C08XXXXXXXX（私聊 DM 默认放行）"
                className="field-input font-mono"
              />
            </div>
          </div>

          <details
            className="rounded-lg px-3.5 py-2.5 text-xs"
            style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border)' }}
          >
            <summary className="cursor-pointer font-medium" style={{ color: 'var(--text-secondary)' }}>
              可选：Incoming Webhook 降级单向推送
            </summary>
            <div className="mt-3 grid grid-cols-1 md:grid-cols-[1fr_auto] gap-3 items-end">
              <div>
                <label htmlFor="slack-webhook" className="field-label">
                  Slack Webhook URL
                </label>
                <input
                  id="slack-webhook"
                  type="password"
                  spellCheck={false}
                  value={slackWebhookUrl}
                  onChange={(e) => setSlackWebhookUrl(e.target.value)}
                  placeholder={
                    settings.slackWebhookConfigured
                      ? '已配置（留空保持不变，粘贴新地址可覆盖）'
                      : 'https://hooks.slack.com/services/...'
                  }
                  className="field-input font-mono"
                />
              </div>
              <div className="flex items-center gap-3 pb-1">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={slackWebhookEnabled}
                    onChange={(e) => setSlackWebhookEnabled(e.target.checked)}
                  />
                  <span>启用</span>
                </label>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => handleTestSlack('webhook')}
                  disabled={slackTesting}
                >
                  测试
                </button>
              </div>
            </div>
          </details>

          {slackTestMsg && (
            <div
              role="status"
              className="rounded-lg px-3.5 py-2 text-xs break-words"
              style={{
                background: slackTestMsg.ok ? 'var(--ok-soft)' : 'var(--danger-soft)',
                color: slackTestMsg.ok ? 'var(--ok-text)' : 'var(--danger-text)',
                border: '1px solid var(--border)',
              }}
            >
              {slackTestMsg.text}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => handleTestSlack('socket')}
              disabled={slackTesting}
            >
              {slackTesting ? '验证中…' : '测试连接'}
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={slackSaving}>
              <CheckIcon className="w-3.5 h-3.5" />
              <span>{slackSaving ? '保存中…' : '保存配置'}</span>
            </button>
          </div>
        </form>

        <div
          className="px-5 py-2.5 flex flex-wrap items-center gap-2 text-xs"
          style={{ background: 'var(--surface-subtle)', borderTop: '1px solid var(--border)' }}
        >
          <span style={{ color: 'var(--text-muted)' }}>BotAdapter：</span>
          {botCatalog.map((item) => (
            <span
              key={item.kind}
              className={`chip ${item.status === 'builtin' ? 'chip-strong' : ''}`}
              title={item.description}
            >
              {item.name} · {item.status === 'builtin' ? '内置' : '可扩展'}
            </span>
          ))}
        </div>
      </section>

      {/* Section 3: Global Runtime Policy */}
      <section className="panel overflow-hidden" aria-label="全局编排策略">
        <div className="px-5 py-3.5" style={{ borderBottom: '1px solid var(--border)' }}>
          <h2 className="text-sm font-semibold">全局编排与安全策略</h2>
        </div>
        <form onSubmit={handleSaveGlobal} className="p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label htmlFor="global-conc" className="field-label">
                最大并发任务数（1–8）
              </label>
              <input
                id="global-conc"
                type="number"
                min={1}
                max={8}
                value={maxConcurrency}
                onChange={(e) => setMaxConcurrency(Number(e.target.value))}
                className="field-input tabular-nums"
              />
            </div>

            <div>
              <label htmlFor="global-root" className="field-label">
                默认工作区根目录
              </label>
              <input
                id="global-root"
                type="text"
                spellCheck={false}
                value={defaultProjectRoot}
                onChange={(e) => setDefaultProjectRoot(e.target.value)}
                className="field-input font-mono"
              />
            </div>

            <div>
              <label htmlFor="global-url" className="field-label">
                控制台访问地址
              </label>
              <input
                id="global-url"
                type="url"
                spellCheck={false}
                value={publicBaseUrl}
                onChange={(e) => setPublicBaseUrl(e.target.value)}
                className="field-input font-mono"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={useWorktree}
                onChange={(e) => setUseWorktree(e.target.checked)}
              />
              <span>Git 仓库任务默认使用仓库外隔离 git worktree（绝不自动 git push）</span>
            </label>
            <button type="submit" className="btn btn-primary btn-sm" disabled={globalSaving}>
              {globalSaving ? '保存中…' : '保存策略'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
