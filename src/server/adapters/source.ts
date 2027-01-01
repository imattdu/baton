import type { AppSettings, SourceKind, SourceStatus, Task } from '../../shared/types.js';
import type { InboxDatabase } from '../db.js';
import type { OrchestratorEngine } from '../coordinator.js';

export interface SourceAdapterCatalogItem {
  kind: SourceKind | 'github';
  name: string;
  description: string;
  status: 'builtin' | 'planned';
}

export const SOURCE_ADAPTER_CATALOG: SourceAdapterCatalogItem[] = [
  {
    kind: 'notion',
    name: 'Notion Database',
    description: '官方 REST API 轮询「AI 需求总台」，支持 [AI] 评论免拖拽续跑、结果回写与项目选项同步。',
    status: 'builtin',
  },
  {
    kind: 'feishu',
    name: '飞书多维表格',
    description: '预留 SourceAdapter 扩展位：支持将飞书多维表格视图作为需求看板源。',
    status: 'planned',
  },
  {
    kind: 'linear',
    name: 'Linear Issues',
    description: '预留 SourceAdapter 扩展位：支持监听指定 Team / Label 的 Issue 并回写 PR 与验收结论。',
    status: 'planned',
  },
  {
    kind: 'github',
    name: 'GitHub Issues',
    description: '预留 SourceAdapter 扩展位：支持监听带 ai-ready 标签的 Issue 并自动建分支交付。',
    status: 'planned',
  },
];

export interface SourceCreateTaskInput {
  title: string;
  description?: string;
  projectName?: string | null;
  agentName?: string | null;
  status?: 'todo' | 'ready';
}

export interface SourcePollResult {
  polled: number;
  started: number;
  resumed: number;
  skipped?: boolean;
  error?: string;
}

export interface SourceAdapter {
  readonly kind: SourceKind;
  testConnection(settings: AppSettings): Promise<{
    ok: boolean;
    title?: string;
    detail: string;
    properties?: string[];
  }>;
  pollOnce(db: InboxDatabase, engine: OrchestratorEngine): Promise<SourcePollResult>;
  createTask(
    settings: AppSettings,
    input: SourceCreateTaskInput,
  ): Promise<{ sourceId: string; sourceUrl: string } | null>;
  syncTaskState(
    settings: AppSettings,
    db: InboxDatabase,
    task: Task,
    eventType: 'running' | 'need_input' | 'review' | 'blocked',
    summary: string,
  ): Promise<void>;
  syncProjectOptions(
    settings: AppSettings,
    projectNames: string[],
  ): Promise<{ ok: boolean; detail: string; added?: string[] }>;
  getStatus(settings: AppSettings): SourceStatus;
}
