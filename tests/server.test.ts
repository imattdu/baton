import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { normalizeNotionId } from '../src/server/adapters/notion.js';
import { createApp } from '../src/server/app.js';
import { classifySlackMessage } from '../src/server/bots/slack.js';
import { parseAgyModelsOutput } from '../src/server/capabilities.js';
import {
  buildBrowserOpenCommand,
  formatHttpUrl,
  isPortAvailable,
  parseCliArgs,
  probeExistingBaton,
  readPackageVersion,
  resolveListenPort,
  shouldAutoOpenBrowser,
} from '../src/server/cli.js';
import { InboxDatabase } from '../src/server/db.js';
import {
  hydrateDesktopDeliverable,
  listAntigravityDesktopProjects,
  readAntigravityTranscript,
  runAntigravityAppTurn,
} from '../src/server/engines/antigravity-app.js';
import {
  extractStreamLine,
  isAllowedEngineBinary,
  parseStructuredOutcome,
} from '../src/server/engines/index.js';
import { collectGitSummary, ensureTaskWorktree, removeTaskWorktree } from '../src/server/git.js';
import { SECRET_MASK } from '../src/server/notify.js';

async function waitForStatus(
  app: ReturnType<typeof createApp>['app'],
  taskId: string,
  expected: string,
  timeoutMs = 5000,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await app.request(`/api/tasks/${taskId}`);
    const body = (await res.json()) as { task: { status: string } };
    if (body.task.status === expected) return body.task;
    await new Promise((r) => setTimeout(r, 35));
  }
  const last = await (await app.request(`/api/tasks/${taskId}`)).json();
  throw new Error(`Timed out waiting for status=${expected}, got ${JSON.stringify(last)}`);
}

function setAllAgentsToMock(db: InboxDatabase, rootDir: string) {
  for (const agent of db.listAgents()) {
    db.upsertAgent({
      ...agent,
      engine: 'mock',
      binaryPath: '',
      rootDir,
    });
  }
}

describe('Baton v0.2 — Multi-Agent Orchestrator, Notion REST & Slack Bot', () => {
  let tmpDir: string;
  let db: InboxDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baton-v2-test-'));
    db = new InboxDatabase(path.join(tmpDir, 'test.db'));
    const rootDir = path.join(tmpDir, 'workspaces');
    fs.mkdirSync(rootDir, { recursive: true });
    db.updateSettings({
      defaultProjectRoot: rootDir,
      notionEnabled: false,
      slackBotEnabled: false,
      slackWebhookEnabled: false,
    });
    setAllAgentsToMock(db, rootDir);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prevents duplicate concurrent runs via atomic SQLite single-flight lock', async () => {
    const bundle = createApp(db, undefined, { enableLiveIntegrations: false });
    const { app, engine } = bundle;
    await bundle.getRuntimeInfo();

    const createRes = await app.request('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '检查原子锁并发保护', status: 'todo' }),
    });
    assert.equal(createRes.status, 201);
    const { task } = (await createRes.json()) as { task: { id: string } };

    const [r1, r2] = await Promise.all([
      app.request(`/api/tasks/${task.id}/run`, { method: 'POST' }),
      app.request(`/api/tasks/${task.id}/run`, { method: 'POST' }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(engine.getActiveTaskIds().length, 1);

    await waitForStatus(app, task.id, 'need_input');
  });

  it('executes Coordinator -> Specialist multi-agent serial dispatch with isolated agent_runs', async () => {
    const { app } = createApp(db, undefined, { enableLiveIntegrations: false });

    // Create a project under Coordinator's rootDir assigned to all 3 agents
    const projRes = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'billing-service',
        createDir: true,
        agentIds: ['coordinator', 'developer', 'qa-reviewer'],
      }),
    });
    assert.equal(projRes.status, 201);
    const { project } = (await projRes.json()) as {
      project: { name: string; path: string; agentIds: string[] };
    };
    assert.equal(fs.existsSync(project.path), true);
    assert.deepEqual(project.agentIds.sort(), ['coordinator', 'developer', 'qa-reviewer']);

    // Launch direct multi-agent task
    const taskRes = await app.request('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '多智能体开发并测试订单对账模块',
        projectName: 'billing-service',
        status: 'ready',
        executionMode: 'direct',
      }),
    });
    assert.equal(taskRes.status, 201);
    const { task } = (await taskRes.json()) as { task: { id: string } };

    await waitForStatus(app, task.id, 'review');

    const detailRes = await app.request(`/api/tasks/${task.id}`);
    const detail = (await detailRes.json()) as {
      task: { deliverable: { summary: string; files: string[] } };
      runs: { id: string; parentRunId: string | null; agentId: string; status: string; sessionId: string }[];
      events: { kind: string }[];
    };

    // Must have 1 Coordinator run + 2 child specialist runs (developer + qa-reviewer)
    assert.equal(detail.runs.length, 3);
    assert.equal(detail.runs[0].agentId, 'coordinator');
    assert.equal(detail.runs[0].parentRunId, null);
    assert.equal(detail.runs[1].agentId, 'developer');
    assert.equal(detail.runs[1].parentRunId, detail.runs[0].id);
    assert.equal(detail.runs[2].agentId, 'qa-reviewer');
    assert.equal(detail.runs[2].parentRunId, detail.runs[0].id);
    assert.ok(detail.runs.every((r) => r.status === 'completed' && Boolean(r.sessionId)));
    assert.ok(detail.events.some((e) => e.kind === 'dispatch'));
    assert.match(detail.task.deliverable.summary, /验收通过/);
  });

  it('supports Agents CRUD, enforces binary allowlist, and blocks deleting last agent', async () => {
    const { app } = createApp(db, undefined, { enableLiveIntegrations: false });

    // Reject disallowed binary basename or untrusted directory
    const badBin = await app.request('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '恶意注入测试',
        role: 'developer',
        engine: 'agy',
        binaryPath: '/bin/sh',
      }),
    });
    assert.equal(badBin.status, 400);
    assert.equal(isAllowedEngineBinary('agy', '/bin/sh'), false);
    assert.equal(isAllowedEngineBinary('agy', '/tmp/agy'), false);
    assert.equal(isAllowedEngineBinary('agy', '~/.local/bin/agy'), true);
    assert.equal(isAllowedEngineBinary('claude', '/usr/local/bin/claude'), true);

    // Switching default agent from agy (with prefilled agy binaryPath) to mock MUST succeed
    db.upsertAgent({ ...db.getAgent('coordinator')!, engine: 'agy', binaryPath: '~/.local/bin/agy' });
    const switchEngine = await app.request('/api/agents/coordinator', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ engine: 'mock' }),
    });
    assert.equal(switchEngine.status, 200);
    const switched = (await switchEngine.json()) as { agent: { engine: string; binaryPath: string } };
    assert.equal(switched.agent.engine, 'mock');
    assert.equal(switched.agent.binaryPath, '');

    // Creating a new agent named "Developer" must NOT overwrite built-in `developer`
    const sameSlug = await app.request('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Developer', role: 'developer', engine: 'mock' }),
    });
    assert.equal(sameSlug.status, 201);
    const { agent: extraDev } = (await sameSlug.json()) as { agent: { id: string } };
    assert.notEqual(extraDev.id, 'developer');
    await app.request(`/api/agents/${extraDev.id}`, { method: 'DELETE' });

    // Explicit duplicate ID returns 409
    const dupId = await app.request('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'developer', name: '冲突测试', role: 'developer', engine: 'mock' }),
    });
    assert.equal(dupId.status, 409);

    // Create valid custom agent
    const created = await app.request('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'fe-specialist',
        name: '前端专家',
        role: 'developer',
        engine: 'mock',
        model: 'gemini-4-neon-high',
      }),
    });
    assert.equal(created.status, 201);

    // Update agent
    const patched = await app.request('/api/agents/fe-specialist', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionPolicy: 'request-review' }),
    });
    assert.equal(patched.status, 200);
    const { agent } = (await patched.json()) as { agent: { permissionPolicy: string } };
    assert.equal(agent.permissionPolicy, 'request-review');

    // Delete until only 1 remains, then fail on last
    for (const id of ['fe-specialist', 'qa-reviewer', 'developer']) {
      const del = await app.request(`/api/agents/${id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);
    }
    const delLast = await app.request('/api/agents/coordinator', { method: 'DELETE' });
    assert.equal(delLast.status, 400);
  });

  it('polls Notion REST API, handles [AI] comment dedupe, resumes on user comment, and syncs project options', async () => {
    const dbId = '00000000-1111-2222-3333-444444444444';
    assert.equal(
      normalizeNotionId('https://www.notion.so/00000000111122223333444444444444?v=abc'),
      dbId,
    );

    const pageId = '11111111-2222-3333-4444-555555555555';
    let currentNotionStatus = 'AI Ready';
    let projectOptions = [{ name: 'existing-app' }];
    const comments: { id: string; rich_text: { plain_text: string }[] }[] = [];
    const appendedBlocks: unknown[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method || 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      const jsonRes = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });

      if (method === 'GET' && url.endsWith(`/databases/${dbId}`)) {
        return jsonRes({
          id: dbId,
          title: [{ plain_text: 'AI 需求总台' }],
          properties: {
            Name: { id: 'title', name: 'Name', type: 'title' },
            状态: {
              id: 'st',
              name: '状态',
              type: 'status',
              status: {
                options: [
                  { name: 'Todo' },
                  { name: 'AI Ready' },
                  { name: 'AI Running' },
                  { name: 'Need Input' },
                  { name: 'Review' },
                  { name: 'Done' },
                ],
              },
            },
            项目: {
              id: 'pr',
              name: '项目',
              type: 'select',
              select: { options: projectOptions },
            },
          },
        });
      }

      if (method === 'PATCH' && url.endsWith(`/databases/${dbId}`)) {
        const props = body.properties as Record<string, { select?: { options?: { name: string }[] } }>;
        if (props?.['项目']?.select?.options) {
          projectOptions = props['项目'].select.options;
        }
        return jsonRes({ id: dbId });
      }

      if (method === 'POST' && url.endsWith(`/databases/${dbId}/query`)) {
        return jsonRes({
          results: [
            {
              id: pageId,
              url: `https://www.notion.so/${pageId.replace(/-/g, '')}`,
              archived: false,
              properties: {
                Name: { type: 'title', title: [{ plain_text: '导出月度账单报表' }] },
                状态: { type: 'status', status: { name: currentNotionStatus } },
                项目: { type: 'select', select: { name: 'existing-app' } },
              },
            },
          ],
        });
      }

      if (method === 'GET' && url.includes(`/blocks/${pageId}/children`)) {
        return jsonRes({
          results: [
            { type: 'paragraph', paragraph: { rich_text: [{ plain_text: '支持导出 CSV 与 Excel' }] } },
          ],
        });
      }

      if (method === 'PATCH' && url.endsWith(`/pages/${pageId}`)) {
        const props = body.properties as Record<string, { status?: { name?: string } }>;
        if (props?.['状态']?.status?.name) {
          currentNotionStatus = props['状态'].status.name;
        }
        return jsonRes({ id: pageId });
      }

      if (method === 'GET' && url.includes('/comments?block_id=')) {
        return jsonRes({ results: comments });
      }

      if (method === 'POST' && url.endsWith('/comments')) {
        const text =
          ((body.rich_text as { text?: { content?: string } }[]) ?? [])[0]?.text?.content ?? '';
        const id = `cmt-${comments.length + 1}`;
        comments.push({ id, rich_text: [{ plain_text: text }] });
        return jsonRes({ id });
      }

      if (method === 'PATCH' && url.endsWith(`/blocks/${pageId}/children`)) {
        appendedBlocks.push(...((body.children as unknown[]) ?? []));
        return jsonRes({ results: [] });
      }

      return jsonRes({ message: `Unhandled mock Notion route: ${method} ${url}` }, 404);
    };

    const bundle = createApp(db, undefined, {
      fetchFn: mockFetch,
      enableLiveIntegrations: false,
    });
    const { app, poller } = bundle;

    // Bind project + configure Notion
    db.upsertProject('existing-app', path.join(tmpDir, 'workspaces', 'existing-app'));
    fs.mkdirSync(path.join(tmpDir, 'workspaces', 'existing-app'), { recursive: true });
    db.upsertProject('new-mobile-app', path.join(tmpDir, 'workspaces', 'new-mobile-app'));
    db.updateSettings({
      notionEnabled: true,
      notionToken: 'ntn_test_token',
      notionDatabaseId: 'https://www.notion.so/00000000111122223333444444444444',
    });

    // 1. Poll picks up AI Ready card -> runs -> transitions to need_input + posts [AI] comment
    const poll1 = await poller.pollNow();
    assert.equal(poll1.started, 1);
    const localTask = db.getTaskBySource('notion', pageId);
    assert.ok(localTask);
    await waitForStatus(app, localTask.id, 'need_input');
    // Allow post-release hook to finish Notion comment write
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(currentNotionStatus, 'Need Input');
    assert.equal(comments.length, 1);
    assert.ok(comments[0].rich_text[0].plain_text.startsWith('[AI]'));

    // 2. Poll again while only [AI] comment exists -> MUST NOT re-trigger
    const poll2 = await poller.pollNow();
    assert.equal(poll2.started, 0);
    assert.equal(poll2.resumed, 0);

    // 3. User replies in Notion comment (without dragging card) -> Poll resumes -> completes to Review
    comments.push({ id: 'cmt-user-1', rich_text: [{ plain_text: '1A 2A，按最小闭环推进' }] });
    const poll3 = await poller.pollNow();
    assert.equal(poll3.resumed, 1);
    await waitForStatus(app, localTask.id, 'review');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(currentNotionStatus, 'Review');
    assert.ok(appendedBlocks.length >= 2, 'Deliverable blocks should be appended to Notion page');

    // 4. Sync project options merges new-mobile-app into Notion select options
    const syncRes = await app.request('/api/projects/sync-notion', { method: 'POST' });
    assert.equal(syncRes.status, 200);
    assert.ok(projectOptions.some((o) => o.name === 'new-mobile-app'));
  });

  it('triages Slack messages (allowlist, quick chat vs requirement, 0-second thread resume)', async () => {
    const postedMessages: { channel: string; text: string; thread_ts?: string }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/chat.postMessage')) {
        postedMessages.push({
          channel: String(body.channel),
          text: String(body.text),
          thread_ts: body.thread_ts ? String(body.thread_ts) : undefined,
        });
        return new Response(
          JSON.stringify({ ok: true, channel: body.channel, ts: `1700000.${postedMessages.length}` }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const bundle = createApp(db, undefined, {
      fetchFn: mockFetch,
      enableLiveIntegrations: false,
    });
    const { app, slackBot } = bundle;

    db.upsertProject('checkout', path.join(tmpDir, 'workspaces', 'checkout'));
    fs.mkdirSync(path.join(tmpDir, 'workspaces', 'checkout'), { recursive: true });
    db.updateSettings({
      slackBotEnabled: true,
      slackAppToken: 'xapp-test',
      slackBotToken: 'xoxb-test',
      slackAllowedUsers: ['U_OWNER'],
    });

    // Pure classifier sanity checks
    const projList = db.listProjects();
    const agentList = db.listAgents();
    assert.equal(classifySlackMessage('现在进度怎么样', null, projList, agentList).intent, 'status_query');
    assert.equal(classifySlackMessage('你好呀', null, projList, agentList).intent, 'quick_chat');
    const reqTriage = classifySlackMessage('帮我修复 checkout 优惠券校验 bug', null, projList, agentList);
    assert.equal(reqTriage.intent, 'create_requirement');
    if (reqTriage.intent === 'create_requirement') {
      assert.equal(reqTriage.projectName, 'checkout');
    }

    // 1. Unauthorized user is blocked by allowlist and creates ZERO tasks
    const denied = await slackBot.handleIncomingEvent({
      type: 'app_mention',
      channel: 'C_TEAM',
      user: 'U_STRANGER',
      text: '<@UBOT> 帮我删除数据库',
      ts: '100.1',
    });
    assert.equal(denied.intent, 'unauthorized');
    assert.equal(db.listTasks().length, 0);

    // 2. Authorized casual chat replies directly without creating any task
    const chat = await slackBot.handleIncomingEvent({
      type: 'app_mention',
      channel: 'C_TEAM',
      user: 'U_OWNER',
      text: '<@UBOT> 介绍一下当前架构',
      ts: '100.2',
    });
    assert.equal(chat.intent, 'quick_chat');
    assert.equal(db.listTasks().length, 0);

    // 3. Authorized actionable requirement creates bound task & starts Coordinator
    const req = await slackBot.handleIncomingEvent({
      type: 'app_mention',
      channel: 'C_TEAM',
      user: 'U_OWNER',
      text: '<@UBOT> 帮我给 checkout 增加退款回调重试',
      ts: '100.3',
    });
    assert.equal(req.intent, 'create_requirement');
    assert.ok(req.taskId);

    // Duplicate event for exact same (channel, ts) must be deduplicated
    const dup = await slackBot.handleIncomingEvent({
      type: 'message',
      channel: 'C_TEAM',
      user: 'U_OWNER',
      text: '<@UBOT> 帮我给 checkout 增加退款回调重试',
      ts: '100.3',
    });
    assert.equal(dup.handled, false);

    await waitForStatus(app, req.taskId, 'need_input');

    // 4. User replies inside that Slack thread (even without @bot) -> 0-second resume!
    const resume = await slackBot.handleIncomingEvent({
      type: 'message',
      channel: 'C_TEAM',
      user: 'U_OWNER',
      text: '1A 2A 确认按最小闭环做',
      ts: '100.4',
      thread_ts: '100.3',
    });
    assert.equal(resume.intent, 'resume_task');
    assert.equal(resume.taskId, req.taskId);

    await waitForStatus(app, req.taskId, 'review');
    assert.ok(postedMessages.some((m) => m.thread_ts === '100.3' && m.text.includes('[待验收]')));

    // 5. Bot messages observability log captures unauthorized, quick_chat, create_requirement & resume_task
    const botLogRes = await app.request('/api/bot-messages');
    assert.equal(botLogRes.status, 200);
    const { messages: botLogs } = (await botLogRes.json()) as {
      messages: { intent: string; userText: string; taskId: string | null }[];
    };
    assert.ok(botLogs.some((m) => m.intent === 'quick_chat' && m.userText.includes('介绍一下当前架构') && m.taskId === null));
    assert.ok(botLogs.some((m) => m.intent === 'unauthorized'));
    assert.ok(botLogs.some((m) => m.intent === 'create_requirement' && m.taskId === req.taskId));
    assert.ok(botLogs.some((m) => m.intent === 'resume_task' && m.taskId === req.taskId));
  });

  it('enforces CSRF, SSRF webhook validation, secret masking, and AGENT_INBOX_TOKEN auth', async () => {
    const { app } = createApp(db, undefined, {
      apiToken: 'super-secret-v2',
      enableLiveIntegrations: false,
    });

    // Unauthenticated API call -> 401
    const unauth = await app.request('/api/tasks');
    assert.equal(unauth.status, 401);

    // Cross-site CSRF -> 403
    const csrf = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ token: 'super-secret-v2' }),
    });
    assert.equal(csrf.status, 403);

    // Non-JSON POST -> 415
    const badCt = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'Content-Length': '10' },
      body: 'plain-text',
    });
    assert.equal(badCt.status, 415);

    // Login sets HttpOnly SameSite=Strict cookie
    const loginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'super-secret-v2' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie') || '';
    assert.ok(cookie.includes('HttpOnly') && cookie.includes('SameSite=Strict'));

    // Reject non-Slack SSRF webhook URL & non-443 port
    const badHook = await app.request('/api/settings', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-v2',
      },
      body: JSON.stringify({ slackWebhookUrl: 'http://169.254.169.254/latest/meta-data/' }),
    });
    assert.equal(badHook.status, 400);

    const badPortHook = await app.request('/api/settings', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-v2',
      },
      body: JSON.stringify({ slackWebhookUrl: 'https://hooks.slack.com:8443/services/T/B/X' }),
    });
    assert.equal(badPortHook.status, 400);

    // Save secrets and verify masking preserves stored tokens on subsequent PATCH
    const saveSecrets = await app.request('/api/settings', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-v2',
      },
      body: JSON.stringify({
        notionToken: 'ntn_real_secret',
        slackAppToken: 'xapp-real-secret',
        slackBotToken: 'xoxb-real-secret',
        slackWebhookUrl: 'https://hooks.slack.com/services/T00/B00/XXXX',
      }),
    });
    assert.equal(saveSecrets.status, 200);
    const masked = (await saveSecrets.json()) as { settings: Record<string, unknown> };
    assert.equal(masked.settings.notionToken, SECRET_MASK);
    assert.equal(masked.settings.slackAppToken, SECRET_MASK);
    assert.equal(masked.settings.slackBotToken, SECRET_MASK);
    assert.equal(masked.settings.slackWebhookUrl, SECRET_MASK);

    // Echoing SECRET_MASK (even padded with spaces) must NOT overwrite real tokens in SQLite
    await app.request('/api/settings', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-v2',
      },
      body: JSON.stringify({
        maxConcurrency: 4,
        notionToken: `  ${SECRET_MASK}  `,
        slackAppToken: SECRET_MASK,
      }),
    });
    const rawSettings = db.getSettings();
    assert.equal(rawSettings.notionToken, 'ntn_real_secret');
    assert.equal(rawSettings.slackAppToken, 'xapp-real-secret');
    assert.equal(rawSettings.maxConcurrency, 4);

    // Concatenating text onto SECRET_MASK must be rejected with 400
    const concatMask = await app.request('/api/settings', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer super-secret-v2',
      },
      body: JSON.stringify({ notionToken: `${SECRET_MASK}ntn_pasted` }),
    });
    assert.equal(concatMask.status, 400);
  });

  it('handles P0/P1 edge cases: comment pagination >50, findOrCreateSourceTask race, fail-closed Slack allowlist & done thread immunity', async () => {
    // 1. Atomic findOrCreateSourceTask merges bot thread instead of throwing UNIQUE constraint error
    const first = db.findOrCreateSourceTask({
      title: '竞态测试卡片',
      sourceKind: 'notion',
      sourceId: 'page-race-1',
      status: 'ready',
    });
    assert.equal(first.created, true);
    const second = db.findOrCreateSourceTask({
      title: '竞态测试卡片',
      sourceKind: 'notion',
      sourceId: 'page-race-1',
      botChannelId: 'C_RACE',
      botThreadTs: '999.1',
      status: 'ready',
    });
    assert.equal(second.created, false);
    assert.equal(second.task.id, first.task.id);
    assert.equal(second.task.botChannelId, 'C_RACE');
    assert.equal(second.task.botThreadTs, '999.1');

    // 2. Paginated Notion comments (>50 comments) + channel-first fail-closed Slack allowlist
    const dbId = '00000000-1111-2222-3333-444444444444';
    const pageId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const slackReplies: { channel: string; text: string }[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const jsonRes = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.endsWith(`/databases/${dbId}`)) {
        return jsonRes({
          id: dbId,
          title: [{ plain_text: 'AI 需求总台' }],
          properties: {
            Name: { id: 't', name: 'Name', type: 'title' },
            状态: { id: 's', name: '状态', type: 'status', status: { options: [{ name: 'Need Input' }, { name: 'Review' }] } },
          },
        });
      }
      if (url.endsWith(`/databases/${dbId}/query`)) {
        return jsonRes({
          results: [
            {
              id: pageId,
              url: 'https://www.notion.so/test',
              properties: {
                Name: { type: 'title', title: [{ plain_text: '长讨论卡片' }] },
                状态: { type: 'status', status: { name: 'Need Input' } },
              },
            },
          ],
          has_more: false,
        });
      }
      if (url.includes('/comments?')) {
        // Page 1 ends at user comment #50, Page 2 has AI reply #51 (proves no infinite loop!)
        if (!url.includes('start_cursor=')) {
          return jsonRes({
            results: [{ id: 'cmt-50', rich_text: [{ plain_text: '旧用户评论 50' }] }],
            has_more: true,
            next_cursor: 'cursor-page-2',
          });
        }
        return jsonRes({
          results: [{ id: 'cmt-51', rich_text: [{ plain_text: '[AI] 已处理完毕' }] }],
          has_more: false,
        });
      }
      if (url.endsWith('/chat.postMessage')) {
        slackReplies.push({ channel: String(body.channel), text: String(body.text) });
        return jsonRes({ ok: true, channel: body.channel, ts: '1.1' });
      }
      return jsonRes({ ok: true, results: [] });
    };

    const bundle = createApp(db, undefined, { fetchFn: mockFetch, enableLiveIntegrations: false });
    db.updateSettings({
      notionEnabled: true,
      notionToken: 'ntn_ok',
      notionDatabaseId: dbId,
      slackBotEnabled: true,
      slackAppToken: 'xapp-ok',
      slackBotToken: 'xoxb-ok',
      slackAllowedUsers: [],
      slackAllowedChannels: ['C_ALLOWED'],
    });

    // Paginated comment #51 starts with [AI], so poller MUST NOT re-trigger on #50
    const pollRes = await bundle.poller.pollNow();
    assert.equal(pollRes.resumed, 0);

    // Forbidden channel MUST stay silent even when user allowlist is empty
    const wrongChan = await bundle.slackBot.handleIncomingEvent({
      type: 'app_mention',
      channel: 'C_FORBIDDEN',
      user: 'U_ANY',
      text: '<@UBOT> 帮我改代码',
      ts: '200.1',
    });
    assert.equal(wrongChan.handled, false);
    assert.equal(slackReplies.length, 0);

    // Allowed channel with empty user allowlist MUST fail-closed and hint User ID
    const emptyUsers = await bundle.slackBot.handleIncomingEvent({
      type: 'app_mention',
      channel: 'C_ALLOWED',
      user: 'U_MY_ID',
      text: '<@UBOT> 帮我改代码',
      ts: '200.2',
    });
    assert.equal(emptyUsers.intent, 'unauthorized');
    assert.ok(slackReplies[0]?.text.includes('U_MY_ID'));

    // Done bound task MUST NOT be resurrected by a casual thank-you reply in thread
    db.updateSettings({ slackAllowedUsers: ['U_MY_ID'] });
    const doneTask = db.createTask({
      title: '已完成任务',
      status: 'todo',
      botChannelId: 'C_ALLOWED',
      botThreadTs: '300.1',
    });
    db.updateTask(doneTask.id, { status: 'done' });
    const thankYou = await bundle.slackBot.handleIncomingEvent({
      type: 'message',
      channel: 'C_ALLOWED',
      user: 'U_MY_ID',
      text: '收到谢谢',
      ts: '300.2',
      thread_ts: '300.1',
    });
    assert.equal(thankYou.handled, false);
    assert.equal(db.getTask(doneTask.id)?.status, 'done');
  });

  it('recovers stale locks, parses agy outputs, and isolates git worktrees outside repo', async () => {
    // 1. Stale lock recovery
    const task = db.createTask({ title: '重启中断恢复', status: 'todo' });
    db.claimTask(task.id, 'dead-run', 99999999);
    db.createAgentRun({
      id: 'dead-run',
      taskId: task.id,
      agent: db.getDefaultCoordinator(),
      objective: 'test',
    });
    const recovered = db.recoverStaleRuns();
    assert.equal(recovered, 1);
    assert.equal(db.getTask(task.id)?.status, 'need_input');
    assert.equal(db.listAgentRuns(task.id)[0]?.status, 'cancelled');

    // 2. Real agy 1.6.7 structured_output & models parser
    const stream = extractStreamLine(
      JSON.stringify({
        conversation_id: 'd3e10f74-abc',
        status: 'SUCCESS',
        structured_output: { outcome: 'review', summary: '已生成图片', files: ['out.png'] },
      }),
    );
    assert.equal(stream.conversationId, 'd3e10f74-abc');
    const parsed = parseStructuredOutcome(stream.finalResultText!);
    assert.equal(parsed.outcome, 'review');
    assert.equal(parsed.summary, '已生成图片');

    const models = parseAgyModelsOutput(
      '\r⠋ Loading...\rgemini-4-neon-xhigh   Gemini Neon (XHigh)\nclaude-opus-5-5-high  Claude Opus 5.5 (High)\n',
    );
    assert.equal(models.length, 2);
    assert.equal(models[0].id, 'gemini-4-neon-xhigh');

    // 3. Out-of-repo Git worktree isolation
    const repoDir = path.join(tmpDir, 'git-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const wt = await ensureTaskWorktree(repoDir, db.dataDir, task.id);
    assert.ok(wt);
    assert.equal(wt.worktreePath.startsWith(repoDir + path.sep), false);
    fs.writeFileSync(path.join(wt.worktreePath, 'new-file.ts'), 'export const x = 1;\n');
    const summary = await collectGitSummary(wt.worktreePath, wt.baseCommit);
    assert.ok(summary?.files.includes('new-file.ts'));
    await removeTaskWorktree(repoDir, wt.worktreePath);
    assert.equal(fs.existsSync(wt.worktreePath), false);
  });

  it('supports antigravity-app engine via ConversationService, project preferDesktop persistence, and safe deliverable image preview', async () => {
    // 1. Mocked ConversationService (ListConversations + CreateConversation + GetConversation)
    let pollStep = 0;
    let createdPayload: Record<string, unknown> = {};
    const mockLsFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const jsonRes = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.endsWith('/ListConversations')) {
        return jsonRes({
          conversations: [
            { id: 'c0', metadata: { projectId: 'outside-of-project' }, annotations: { title: '临时' } },
            { id: 'c1', metadata: { projectId: 'proj-agy-1' }, annotations: { title: '工作流' } },
            { id: 'c2', metadata: { projectId: 'proj-dc-2' }, annotations: { title: '开发_1230_v2' } },
          ],
        });
      }
      if (url.endsWith('/CreateConversation')) {
        createdPayload = body;
        return jsonRes({
          conversation: {
            id: 'conv-desktop-99',
            state: { runState: 'RUN_STATE_RUNNING', summary: '' },
          },
        });
      }
      if (url.endsWith('/GetConversation')) {
        pollStep += 1;
        // Real Antigravity GetConversation returns top-level Conversation (NOT wrapped in { conversation })
        return jsonRes({
          id: 'conv-desktop-99',
          state: {
            runState: pollStep >= 2 ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING',
            summary: '已在客户端完成倒计时脚本编写',
          },
        });
      }
      return jsonRes({}, 404);
    };

    const env = { address: '127.0.0.1:5387', csrfToken: 'test-csrf' };
    const listed = await listAntigravityDesktopProjects({ fetchFn: mockLsFetch, env });
    assert.equal(listed.available, true);
    assert.equal(listed.projects.length, 2);
    assert.equal(listed.projects[0].projectId, 'proj-agy-1');

    const turnRes = await runAntigravityAppTurn(
      {
        agent: { ...db.getDefaultCoordinator(), engine: 'antigravity-app' },
        prompt: 'ignored',
        taskTitle: '写一个倒计时脚本',
        taskDescription: '支持 10 秒倒计时',
        workDir: path.join(tmpDir, 'workspaces', 'demo'),
        projectName: 'demo',
        engineProjectId: 'proj-agy-1',
        isCoordinator: true,
        signal: new AbortController().signal,
        onLog: () => {},
      },
      { fetchFn: mockLsFetch, env, pollIntervalMs: 20, maxWaitMs: 3000 },
    );
    assert.equal(createdPayload.projectId, 'proj-agy-1');
    assert.equal(turnRes.sessionId, 'conv-desktop-99');
    assert.equal(turnRes.outcome.outcome, 'review');
    assert.match(turnRes.outcome.summary, /反重力桌面客户端已完成执行/);

    // 2. Project preferDesktop + engineProjectId persistence & safe deliverable-file endpoint
    const { app } = createApp(db, undefined, { enableLiveIntegrations: false });
    const projDir = path.join(tmpDir, 'workspaces', 'img-proj');
    fs.mkdirSync(projDir, { recursive: true });
    const pngPath = path.join(projDir, 'preview.png');
    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const pRes = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'img-proj',
        path: projDir,
        preferDesktop: true,
        engineProjectId: 'proj-agy-1',
      }),
    });
    assert.equal(pRes.status, 201);
    const { project } = (await pRes.json()) as {
      project: { preferDesktop: boolean; engineProjectId: string };
    };
    assert.equal(project.preferDesktop, true);
    assert.equal(project.engineProjectId, 'proj-agy-1');

    // Deliverable image inside project dir succeeds; outside project dir is blocked with 403
    const mp4Path = path.join(projDir, 'demo.mp4');
    fs.writeFileSync(mp4Path, Buffer.from('0123456789abcdef'));
    const pyPath = path.join(projDir, 'hello.py');
    fs.writeFileSync(pyPath, 'print("hello")\n');

    const t = db.createTask({ title: '生成预览图', projectName: 'img-proj', status: 'todo' });
    db.updateTask(t.id, {
      deliverable: { summary: 'ok', files: [pngPath, '/etc/hosts', mp4Path, pyPath] },
    });
    const okImg = await app.request(`/api/tasks/${t.id}/deliverable-file?index=0`);
    assert.equal(okImg.status, 200);
    assert.equal(okImg.headers.get('content-type'), 'image/png');
    const blockedFile = await app.request(`/api/tasks/${t.id}/deliverable-file?index=1`);
    assert.equal(blockedFile.status, 403);

    // HTTP Range video streaming (206 Partial Content)
    const rangeVideo = await app.request(`/api/tasks/${t.id}/deliverable-file?index=2`, {
      headers: { Range: 'bytes=0-3' },
    });
    assert.equal(rangeVideo.status, 206);
    assert.equal(rangeVideo.headers.get('content-type'), 'video/mp4');
    assert.equal(rangeVideo.headers.get('content-range'), 'bytes 0-3/16');
    assert.equal(await rangeVideo.text(), '0123');

    // Safe JSON text preview for code files (and 415 rejection for binary files)
    const pyPreview = await app.request(`/api/tasks/${t.id}/deliverable-file?index=3&preview=text`);
    assert.equal(pyPreview.status, 200);
    const pyJson = (await pyPreview.json()) as { filename: string; ext: string; content: string; truncated: boolean };
    assert.equal(pyJson.filename, 'hello.py');
    assert.equal(pyJson.ext, 'py');
    assert.equal(pyJson.content, 'print("hello")\n');
    assert.equal(pyJson.truncated, false);

    const pngAsText = await app.request(`/api/tasks/${t.id}/deliverable-file?index=0&preview=text`);
    assert.equal(pngAsText.status, 415);
  });

  it('extracts real Markdown replies, waits for pending subagents, and hydrates legacy desktop deliverables', async () => {
    const brainDir = path.join(tmpDir, 'mock-brain');
    const workDir = path.join(tmpDir, 'workspaces', 'weather-proj');
    fs.mkdirSync(workDir, { recursive: true });
    const convId = 'conv-subagent-8888';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const createdAtIso = new Date(Date.now() - 2000).toISOString();
    const outPng = path.join(workDir, 'hail-storm.png');
    fs.writeFileSync(outPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // Phase 1: conversation paused while subagent is still running
    const phase1Lines = [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: createdAtIso, content: '生成下冰雹图' }),
      JSON.stringify({
        step_index: 1,
        type: 'GENERIC',
        created_at: new Date().toISOString(),
        content: 'Created the following subagent:\n{\n  "conversationId": "sub-img-1"\n}',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        content: 'Generating image, please wait...',
      }),
    ];
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), phase1Lines.join('\n') + '\n');

    const beforeSubagent = readAntigravityTranscript(convId, workDir, { brainDir });
    assert.equal(beforeSubagent?.pendingSubagents, 1);

    let pollCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const jsonRes = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.endsWith('/CreateConversation')) {
        return jsonRes({ conversation: { id: convId, state: { runState: 'RUN_STATE_RUNNING' } } });
      }
      if (url.endsWith('/GetConversation')) {
        pollCount += 1;
        // On poll 2, simulate subagent returning and final Markdown reply landing in transcript
        if (pollCount === 2) {
          const finalReply = `**结论**：已生成下冰雹图。\n\n### 变更文件\n- 新增：[hail-storm.png](file://${outPng})（未改动 \`/etc/hosts\`）`;
          const phase2 = [
            ...phase1Lines,
            JSON.stringify({
              step_index: 3,
              type: 'SYSTEM_MESSAGE',
              created_at: new Date().toISOString(),
              content: '<SYSTEM_MESSAGE>\n[Message] sender=sub-img-1 content=done\n</SYSTEM_MESSAGE>',
            }),
            JSON.stringify({
              step_index: 4,
              type: 'PLANNER_RESPONSE',
              created_at: new Date().toISOString(),
              content: finalReply,
            }),
          ];
          fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), phase2.join('\n') + '\n');
        }
        return jsonRes({ id: convId, state: { runState: 'RUN_STATE_IDLE' } });
      }
      return jsonRes({}, 404);
    };

    const res = await runAntigravityAppTurn(
      {
        agent: { ...db.getDefaultCoordinator(), engine: 'antigravity-app' },
        prompt: 'ignored',
        taskTitle: '生成下冰雹图',
        taskDescription: '',
        workDir,
        projectName: 'weather-proj',
        isCoordinator: true,
        signal: new AbortController().signal,
        onLog: () => {},
      },
      {
        fetchFn: mockFetch,
        env: { address: '127.0.0.1:5387', csrfToken: 'test-csrf' },
        pollIntervalMs: 20,
        maxWaitMs: 3000,
        brainDir,
      },
    );

    assert.ok(pollCount >= 2, `expected polling to wait for subagent, got pollCount=${pollCount}`);
    assert.match(res.outcome.summary, /\*\*结论\*\*：已生成下冰雹图/);
    assert.equal(res.outcome.files?.includes(fs.realpathSync(outPng)), true);
    assert.equal(res.outcome.files?.includes('/etc/hosts'), false);

    // Legacy placeholder hydration upgrades existing stubbed deliverables safely
    const hydrated = hydrateDesktopDeliverable(
      convId,
      {
        summary: '反重力桌面客户端已完成执行（对话「01-01 10:28 · [test] 生成下冰雹图」）。请在反重力客户端左侧栏直接点开查看完整过程或继续追问。',
        files: [],
      },
      workDir,
      { brainDir },
    );
    assert.ok(hydrated);
    assert.match(hydrated.summary, /\*\*结论\*\*：已生成下冰雹图/);
    assert.deepEqual(hydrated.files, [fs.realpathSync(outPng)]);
  });

  it('supports safe project file browsing, sensitive-file blocking, and manual/auto task archiving', async () => {
    const { app } = createApp(db, undefined, { enableLiveIntegrations: false });
    const projDir = path.join(tmpDir, 'workspaces', 'browse-demo');
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(projDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(projDir, 'README.md'), '# Demo Project\n\nHello world.');
    fs.writeFileSync(path.join(projDir, 'src', 'index.ts'), 'export const x = 42;\n');
    fs.writeFileSync(path.join(projDir, '.env'), 'SECRET_KEY=super-secret');
    fs.writeFileSync(path.join(projDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');

    const bindRes = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'browse-demo', path: projDir, syncNotion: false }),
    });
    assert.equal(bindRes.status, 201);

    // 1. Directory listing hides .git and .env, returns folders first
    const listRes = await app.request('/api/projects/browse-demo/files');
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      entries: { name: string; kind: string; mediaKind: string }[];
    };
    const names = listBody.entries.map((e) => e.name);
    assert.deepEqual(names, ['src', 'README.md']);
    assert.equal(listBody.entries[0].kind, 'dir');
    assert.equal(listBody.entries[1].mediaKind, 'markdown');

    // 2. Text preview works inside subdir, while .env and path traversal are blocked with 403
    const tsPreview = await app.request(
      '/api/projects/browse-demo/file?path=src%2Findex.ts&preview=text',
    );
    assert.equal(tsPreview.status, 200);
    const tsJson = (await tsPreview.json()) as { content: string; ext: string };
    assert.equal(tsJson.ext, 'ts');
    assert.match(tsJson.content, /export const x = 42/);

    const envBlocked = await app.request('/api/projects/browse-demo/file?path=.env&preview=text');
    assert.equal(envBlocked.status, 403);
    const traversalBlocked = await app.request(
      '/api/projects/browse-demo/file?path=..%2F..%2Fetc%2Fpasswd',
    );
    assert.equal(traversalBlocked.status, 403);

    // 3. Manual archive/unarchive, batch archive-old, and autoArchiveDays setting
    const tDone = db.createTask({ title: '已完成旧任务', status: 'done' });
    const tReview = db.createTask({ title: '待验收任务', status: 'review' });

    const archRes = await app.request(`/api/tasks/${tReview.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archRes.status, 200);
    const archBody = (await archRes.json()) as { task: { archivedAt: string | null } };
    assert.ok(archBody.task.archivedAt);

    const restoreRes = await app.request(`/api/tasks/${tReview.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: false }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(((await restoreRes.json()) as { task: { archivedAt: string | null } }).task.archivedAt, null);

    // Batch archive all done tasks leaves review task unarchived
    const batchRes = await app.request('/api/tasks/archive-old', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeAllDone: true }),
    });
    assert.equal(batchRes.status, 200);
    const batchBody = (await batchRes.json()) as { archivedCount: number };
    assert.equal(batchBody.archivedCount, 1);
    assert.ok(db.getTask(tDone.id)?.archivedAt);
    assert.equal(db.getTask(tReview.id)?.archivedAt, null);

    // Auto-archive setting persists cleanly
    const setRes = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoArchiveDays: 7 }),
    });
    assert.equal(setRes.status, 200);
    assert.equal(db.getSettings().autoArchiveDays, 7);

    // Re-running an archived task MUST automatically clear archivedAt so live board & 未归档 count update
    const rerunRes = await app.request(`/api/tasks/${tDone.id}/run`, { method: 'POST' });
    assert.equal(rerunRes.status, 200);
    const rerunBody = (await rerunRes.json()) as { task: { status: string; archivedAt: string | null } };
    assert.equal(rerunBody.task.status, 'running');
    assert.equal(rerunBody.task.archivedAt, null);
    await waitForStatus(app, tDone.id, 'need_input');
  });

  it('paginates all antigravity desktop projects with active counts and handles safe image attachments', async () => {
    // 1. Paginated ListConversations across 2 pages + archived vs active counts
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as { pageToken?: string }) : {};
      const jsonRes = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.endsWith('/ListConversations')) {
        if (!body.pageToken) {
          return jsonRes({
            conversations: [
              {
                id: 'c1',
                metadata: { projectId: 'proj-cron' },
                annotations: { title: '01-01 22:30 · 无待办', archived: true },
                state: { updateTime: '2027-01-01T14:30:00Z' },
              },
              {
                id: 'c2',
                metadata: { projectId: 'proj-cron' },
                annotations: { title: '真正的任务对话', archived: false },
                state: { updateTime: '2027-01-01T14:00:00Z' },
              },
            ],
            nextPageToken: 'page-2',
          });
        }
        return jsonRes({
          conversations: [
            {
              id: 'c3',
              metadata: { projectId: 'proj-page2' },
              annotations: { title: '第二页项目对话', archived: false },
              state: { updateTime: '2027-01-01T13:00:00Z' },
            },
          ],
        });
      }
      return jsonRes({}, 404);
    };

    const listed = await listAntigravityDesktopProjects({
      fetchFn: mockFetch,
      env: { address: '127.0.0.1:5387', csrfToken: 'test-csrf' },
    });
    assert.equal(listed.available, true);
    assert.equal(listed.projects.length, 2);
    const cronProj = listed.projects.find((p) => p.projectId === 'proj-cron');
    assert.ok(cronProj);
    assert.equal(cronProj.conversationCount, 1);
    assert.equal(cronProj.archivedCount, 1);
    assert.equal(cronProj.sampleTitles[0], '真正的任务对话');
    assert.ok(listed.projects.some((p) => p.projectId === 'proj-page2'));

    // 2. Task image attachments upload (magic-byte check) & serving
    const { app } = createApp(db, undefined, { enableLiveIntegrations: false });
    const task = db.createTask({ title: '带截图的新需求', status: 'todo' });

    const validPngB64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]).toString('base64');

    const uploadOk = await app.request(`/api/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        images: [{ name: 'mockup.png', dataBase64: `data:image/png;base64,${validPngB64}` }],
      }),
    });
    assert.equal(uploadOk.status, 201);
    const upBody = (await uploadOk.json()) as {
      task: { attachments: { id: string; originalName: string; mimeType: string }[] };
      added: { id: string }[];
    };
    assert.equal(upBody.added.length, 1);
    assert.equal(upBody.task.attachments[0].originalName, 'mockup.png');
    assert.equal(upBody.task.attachments[0].mimeType, 'image/png');

    // Serve uploaded image inline
    const getImg = await app.request(
      `/api/tasks/${task.id}/attachments/${upBody.added[0].id}`,
    );
    assert.equal(getImg.status, 200);
    assert.equal(getImg.headers.get('content-type'), 'image/png');

    // Reject non-image disguised payload with 400
    const uploadBad = await app.request(`/api/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        images: [
          {
            name: 'fake.png',
            dataBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
          },
        ],
      }),
    });
    assert.equal(uploadBad.status, 400);
  });

  it('supports safe project file create, edit, rename, upload, delete and blocks traversal/sensitive writes', async () => {
    const { app } = createApp(db, undefined, { enableLiveIntegrations: false });
    const projDir = path.join(tmpDir, 'workspaces', 'file-crud-demo');
    fs.mkdirSync(projDir, { recursive: true });
    await app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'file-crud-demo', path: projDir, syncNotion: false }),
    });

    // 1. Create folder + file
    const mkDir = await app.request('/api/projects/file-crud-demo/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'docs', kind: 'dir' }),
    });
    assert.equal(mkDir.status, 201);

    const mkFile = await app.request('/api/projects/file-crud-demo/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'docs/spec.md', kind: 'file', content: '# V1\n' }),
    });
    assert.equal(mkFile.status, 201);

    // 2. Edit & save file
    const saveRes = await app.request('/api/projects/file-crud-demo/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'docs/spec.md', content: '# V2 Updated\n' }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal(fs.readFileSync(path.join(projDir, 'docs', 'spec.md'), 'utf8'), '# V2 Updated\n');

    // 3. Rename file
    const renameRes = await app.request('/api/projects/file-crud-demo/file', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'docs/spec.md', newPath: 'docs/design.md' }),
    });
    assert.equal(renameRes.status, 200);
    assert.equal(fs.existsSync(path.join(projDir, 'docs', 'design.md')), true);
    assert.equal(fs.existsSync(path.join(projDir, 'docs', 'spec.md')), false);

    // 4. Upload file (and deduplicate colliding name)
    const b64 = Buffer.from('hello upload').toString('base64');
    const up1 = await app.request('/api/projects/file-crud-demo/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: 'docs', files: [{ name: 'note.txt', dataBase64: b64 }] }),
    });
    assert.equal(up1.status, 201);
    const up2 = await app.request('/api/projects/file-crud-demo/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: 'docs', files: [{ name: 'note.txt', dataBase64: b64 }] }),
    });
    assert.equal(up2.status, 201);
    assert.equal(fs.existsSync(path.join(projDir, 'docs', 'note-1.txt')), true);

    // 5. Security: block writing .env, .git, and path traversal ../
    const envWrite = await app.request('/api/projects/file-crud-demo/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '.env', kind: 'file', content: 'HACK=1' }),
    });
    assert.equal(envWrite.status, 403);

    const traversalDel = await app.request('/api/projects/file-crud-demo/file?path=..%2Fescape.txt', {
      method: 'DELETE',
    });
    assert.equal(traversalDel.status, 403);

    // 6. Delete file & folder cleanly
    const delFile = await app.request('/api/projects/file-crud-demo/file?path=docs%2Fdesign.md', {
      method: 'DELETE',
    });
    assert.equal(delFile.status, 200);
    assert.equal(fs.existsSync(path.join(projDir, 'docs', 'design.md')), false);

    const delDir = await app.request('/api/projects/file-crud-demo/file?path=docs', {
      method: 'DELETE',
    });
    assert.equal(delDir.status, 200);
    assert.equal(fs.existsSync(path.join(projDir, 'docs')), false);
  });

  it('parses CLI flags, version metadata, and browser auto-open rules safely', () => {
    const defaults = parseCliArgs([], {});
    assert.equal(defaults.port, 3456);
    assert.equal(defaults.portExplicit, false);
    assert.equal(defaults.host, '127.0.0.1');
    assert.equal(defaults.openFlag, 'auto');
    assert.equal(defaults.help, false);
    assert.equal(defaults.version, false);

    const fromEnv = parseCliArgs([], { PORT: '4000' });
    assert.equal(fromEnv.port, 4000);
    assert.equal(fromEnv.portExplicit, true);

    const custom = parseCliArgs(
      ['-p', '4567', '--host', '0.0.0.0', '--db', '/tmp/a.db', '--no-open'],
      {},
    );
    assert.equal(custom.port, 4567);
    assert.equal(custom.portExplicit, true);
    assert.equal(custom.host, '0.0.0.0');
    assert.equal(custom.dbPath, '/tmp/a.db');
    assert.equal(custom.openFlag, 'no-open');

    assert.throws(() => parseCliArgs(['--port', '70000'], {}), /Invalid --port/);
    assert.equal(parseCliArgs(['--help'], {}).help, true);
    assert.equal(parseCliArgs(['-v'], {}).version, true);

    assert.equal(
      shouldAutoOpenBrowser({ host: '127.0.0.1', openFlag: 'auto', env: {}, platform: 'darwin' }),
      true,
    );
    assert.equal(
      shouldAutoOpenBrowser({
        host: '127.0.0.1',
        openFlag: 'no-open',
        env: {},
        platform: 'darwin',
      }),
      false,
    );
    assert.equal(
      shouldAutoOpenBrowser({
        host: '127.0.0.1',
        openFlag: 'auto',
        env: { BATON_NO_OPEN: '1' },
        platform: 'darwin',
      }),
      false,
    );
    assert.equal(
      shouldAutoOpenBrowser({
        host: '127.0.0.1',
        openFlag: 'auto',
        env: { CI: 'true' },
        platform: 'darwin',
      }),
      false,
    );
    assert.equal(
      shouldAutoOpenBrowser({
        host: '127.0.0.1',
        openFlag: 'auto',
        env: {},
        platform: 'linux',
      }),
      false,
    );
    assert.equal(
      shouldAutoOpenBrowser({
        host: '127.0.0.1',
        openFlag: 'auto',
        env: { DISPLAY: ':0' },
        platform: 'linux',
      }),
      true,
    );
    assert.equal(
      shouldAutoOpenBrowser({ host: '0.0.0.0', openFlag: 'auto', env: {}, platform: 'darwin' }),
      false,
    );
    assert.equal(
      shouldAutoOpenBrowser({ host: '0.0.0.0', openFlag: 'open', env: {}, platform: 'darwin' }),
      true,
    );

    assert.equal(formatHttpUrl('0.0.0.0', 3456, { forBrowser: true }), 'http://127.0.0.1:3456');
    assert.equal(formatHttpUrl('::1', 3456), 'http://[::1]:3456');
    assert.deepEqual(buildBrowserOpenCommand('http://127.0.0.1:3456', 'darwin'), {
      command: 'open',
      args: ['http://127.0.0.1:3456'],
    });
    assert.deepEqual(buildBrowserOpenCommand('http://127.0.0.1:3456', 'win32'), {
      command: 'cmd',
      args: ['/c', 'start', '', 'http://127.0.0.1:3456'],
    });
    assert.deepEqual(buildBrowserOpenCommand('http://127.0.0.1:3456', 'linux'), {
      command: 'xdg-open',
      args: ['http://127.0.0.1:3456'],
    });

    const serverEntryUrl = new URL('../src/server/index.ts', import.meta.url).href;
    const pkgJson = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    assert.equal(readPackageVersion(serverEntryUrl, '0.0.0-fallback'), pkgJson.version);
  });

  it('serves static frontend bundle from an absolute webDistDir outside cwd', async () => {
    const webDir = path.join(tmpDir, 'dist-web');
    fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body>Baton UI</body></html>');
    fs.writeFileSync(path.join(webDir, 'assets', 'app.js'), 'console.log("baton");');
    fs.writeFileSync(path.join(webDir, 'icon.svg'), '<svg></svg>');

    const { app } = createApp(db, webDir, { enableLiveIntegrations: false });

    const htmlRes = await app.request('/');
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Baton UI/);

    const jsRes = await app.request('/assets/app.js');
    assert.equal(jsRes.status, 200);
    assert.match(await jsRes.text(), /console\.log\("baton"\)/);

    const iconRes = await app.request('/icon.svg');
    assert.equal(iconRes.status, 200);
    assert.match(await iconRes.text(), /<svg>/);
  });

  it('handles port conflicts via existing Baton detection and automatic fallback', async () => {
    // 1. Free default port -> ready with no fallback
    const freeRes = await resolveListenPort({
      host: '127.0.0.1',
      requestedPort: 3456,
      portExplicit: false,
      checkPort: async () => true,
      probeBaton: async () => false,
    });
    assert.deepEqual(freeRes, { status: 'ready', port: 3456, fallbackFrom: undefined });

    // 2. Default port busy by another process -> falls back to 3457
    const fallbackRes = await resolveListenPort({
      host: '127.0.0.1',
      requestedPort: 3456,
      portExplicit: false,
      checkPort: async (_h, p) => p >= 3457,
      probeBaton: async () => false,
    });
    assert.deepEqual(fallbackRes, { status: 'ready', port: 3457, fallbackFrom: 3456 });

    // 3. Default port busy by another process, 3457 already runs Baton -> reuse 3457
    const existingRes = await resolveListenPort({
      host: '127.0.0.1',
      requestedPort: 3456,
      portExplicit: false,
      checkPort: async () => false,
      probeBaton: async (_h, p) => p === 3457,
    });
    assert.deepEqual(existingRes, {
      status: 'already_running',
      port: 3457,
      url: 'http://127.0.0.1:3457',
      browserUrl: 'http://127.0.0.1:3457',
    });

    // 4. Explicit --port busy -> fails with actionable error instead of silently switching
    await assert.rejects(
      () =>
        resolveListenPort({
          host: '127.0.0.1',
          requestedPort: 4567,
          portExplicit: true,
          checkPort: async () => false,
          probeBaton: async () => false,
        }),
      /Port 4567 is already in use/,
    );
    await assert.rejects(
      () =>
        resolveListenPort({
          host: '127.0.0.1',
          requestedPort: 4567,
          portExplicit: true,
          checkPort: async () => false,
          probeBaton: async () => true,
        }),
      /running Baton instance/,
    );

    // 5. Exhausted fallback range -> fails clearly
    await assert.rejects(
      () =>
        resolveListenPort({
          host: '127.0.0.1',
          requestedPort: 3456,
          portExplicit: false,
          maxAttempts: 3,
          checkPort: async () => false,
          probeBaton: async () => false,
        }),
      /Ports 3456-3458 are all in use/,
    );

    // 6. Real local socket busy detection via net.createServer
    const blocker = net.createServer();
    try {
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
      const addr = blocker.address();
      assert.ok(addr && typeof addr === 'object');
      assert.equal(await isPortAvailable('127.0.0.1', addr.port), false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    // 7. Probe logic against real auth-protected Baton app, legacy Baton, and non-Baton services
    const { app } = createApp(db, undefined, {
      apiToken: 'probe-secret',
      enableLiveIntegrations: false,
    });
    const batonFetch: typeof fetch = (input, init) =>
      Promise.resolve(app.request(String(input), init));
    assert.equal(await probeExistingBaton('127.0.0.1', 3456, 800, batonFetch), true);

    const legacyFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/api/auth/status')) {
        return new Response(JSON.stringify({ authRequired: false, authenticated: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, runtime: { engines: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    assert.equal(await probeExistingBaton('127.0.0.1', 3456, 800, legacyFetch), true);

    const nonBatonFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    assert.equal(await probeExistingBaton('127.0.0.1', 3456, 800, nonBatonFetch), false);

    const failingFetch: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    assert.equal(await probeExistingBaton('127.0.0.1', 3456, 800, failingFetch), false);
  });
});
