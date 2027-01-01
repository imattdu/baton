import type { AppSettings, Task } from '../shared/types.js';

export const SECRET_MASK = '••••••••（已配置）';

export function validateSlackWebhookUrl(rawUrl: string): { ok: true } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: true };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Slack Webhook URL 格式无效。' };
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'hooks.slack.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !parsed.pathname.startsWith('/services/')
  ) {
    return {
      ok: false,
      error: '仅允许标准 Slack Incoming Webhook 地址（https://hooks.slack.com/services/...）。',
    };
  }
  return { ok: true };
}

export function validatePublicBaseUrl(rawUrl: string): { ok: true } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: '访问地址不能为空。' };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '访问地址仅支持 http:// 或 https://。' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: '访问地址 URL 格式无效。' };
  }
}

export async function sendSlackWebhook(
  settings: AppSettings,
  payload: { tag: string; title: string; summary: string; taskUrl?: string },
): Promise<{ ok: boolean; detail: string }> {
  const url = settings.slackWebhookUrl.trim();
  if (!url) return { ok: false, detail: '未配置 Slack Webhook URL' };
  const check = validateSlackWebhookUrl(url);
  if (!check.ok) return { ok: false, detail: check.error };

  const textLines = [
    `*[${payload.tag}]* ${payload.title}`,
    payload.summary ? `> ${payload.summary.slice(0, 260).replace(/\n+/g, ' ')}` : '',
    payload.taskUrl ? `<${payload.taskUrl}|打开查看>` : '',
  ].filter(Boolean);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: textLines.join('\n') }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, detail: `Slack 返回 HTTP ${res.status}` };
    return { ok: true, detail: 'Webhook 发送成功' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : '网络请求失败' };
  }
}

export async function notifyViaWebhookIfEnabled(
  settings: AppSettings,
  task: Task,
  tag: '待拍板' | '待验收' | '阻塞',
  summary: string,
): Promise<void> {
  if (!settings.slackWebhookEnabled || !settings.slackWebhookUrl.trim()) return;
  const link = task.sourceUrl || `${settings.publicBaseUrl.replace(/\/+$/, '')}/?task=${encodeURIComponent(task.id)}`;
  await sendSlackWebhook(settings, {
    tag,
    title: `${task.projectName ? `[${task.projectName}] ` : ''}${task.title}`,
    summary,
    taskUrl: link,
  });
}
