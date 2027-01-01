# Baton 维护与协作备忘

Local-First 多智能体异步协作台（`@imattdu/baton`），Node.js >= 22.5 原生 `node:sqlite` + Hono + React/Vite，单包发布至 npm。

## 命令与发布

- 开发启动：`npm run dev:server`（后端热重载）、`npm run dev:web`（前端 Vite，代理 `/api` 到 `127.0.0.1:3456`）
- 静态与构建检查：`npm run typecheck && npm run build`
- 跑全量 / 单条测试：`npm test` / `npx tsx --test --test-name-pattern="关键词" tests/server.test.ts`
- **发新版（统一走 GitHub Actions，勿手工本地 `npm publish`）**：
  1. 本地确认检查与测试全绿后执行 `npm version patch && git push --follow-tags`（或 `minor` / `major`）；
  2. `.github/workflows/release.yml` 监听 `v*` tag，自动校验版本号一致 → `npm ci` → `typecheck` → `build` → `test` → `npm publish --provenance --access public`。
- **npm 发包凭据维护（仅记元数据，严禁写入明文 Token）**：
  - 发布账号与包名：npm 账号 `imattdu`，公开 scoped 包 `@imattdu/baton`；
  - GitHub Secret `NPM_TOKEN` 对应 npm Granular Access Token **`baton-github-actions`**（权限：`Read and write` on `All packages` + 勾选 `Bypass 2FA`）；
  - **到期日：`2027-04-02`（90 天有效期）**——到期前需在 npmjs.com 轮换并更新 `imattdu/baton` 仓库 Secrets，或改为 npm Trusted Publishing（OIDC 免长期 Token）。

## 边界与踩坑

- **运行时依赖瘦身**：`dependencies` 仅保留 `hono` 与 `@hono/node-server`；`react` / `react-dom` 由 Vite 打包进 `dist/web`，须留在 `devDependencies`。
- **npx 任意目录兼容**：`src/server/app.ts` 托管静态资源必须用 `path.resolve(webDistDir)`，不可用相对 `process.cwd()` 的路径；`build:server` 须保持 `dist/server/index.js` 为 `0755`。
- **端口探测必须早于 SQLite 锁恢复**：`src/server/index.ts` 启动时须先完成端口占用探测与已有 Baton 识别，再初始化 `InboxDatabase` 和 `recoverStaleRuns()`，防止重复启动误清运行中实例的任务锁。
- **本地 `dist/` 残留风险**：`tsc` 不会清理已删除源文件对应的旧产物（曾残留过 `dist/server/runner.js`），因此正式发包一律走干净 CI 环境。
- **测试网络隔离**：无网沙箱环境会拦截本机 TCP 出站 `fetch`，HTTP 探测类单测需通过注入 `fetchImpl` 直连 Hono `app.request`。
