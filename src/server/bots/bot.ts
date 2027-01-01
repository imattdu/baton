import type { BotStatus, Task } from '../../shared/types.js';

export interface BotAdapterCatalogItem {
  kind: 'slack' | 'feishu' | 'telegram';
  name: string;
  description: string;
  status: 'builtin' | 'planned';
}

export const BOT_ADAPTER_CATALOG: BotAdapterCatalogItem[] = [
  {
    kind: 'slack',
    name: 'Slack Bot（Socket Mode）',
    description: '出站 WebSocket 长连接，无需公网 IP/域名；支持群聊/私聊智能分流、线程回复 0 秒续跑、用户与频道白名单。',
    status: 'builtin',
  },
  {
    kind: 'feishu',
    name: '飞书机器人（长连接）',
    description: '预留 BotAdapter 扩展位：通过飞书开放平台 WebSocket 事件订阅接入群聊提需求与卡片审批。',
    status: 'planned',
  },
  {
    kind: 'telegram',
    name: 'Telegram Bot',
    description: '预留 BotAdapter 扩展位：通过 Long Polling 接入个人私聊/群组指令与状态推送。',
    status: 'planned',
  },
];

export interface BotAdapter {
  readonly kind: 'slack';
  start(): Promise<void>;
  stop(): void;
  testConnection(): Promise<{ ok: boolean; detail: string; botUserId?: string; botName?: string }>;
  notifyTask(
    task: Task,
    eventType: 'need_input' | 'review' | 'blocked',
    summary: string,
  ): Promise<void>;
  getStatus(): BotStatus;
}
