# Baton

[![CI](https://github.com/imattdu/baton/actions/workflows/ci.yml/badge.svg)](https://github.com/imattdu/baton/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-111113.svg)](./LICENSE)
[![Node >= 22.5](https://img.shields.io/badge/Node-%3E%3D22.5-10B981.svg)](https://nodejs.org)

**Local-First 多智能体异步协作台（Multi-Agent Orchestration Workspace）。**

把你的本机编码智能体（**Antigravity `agy` / 反重力桌面客户端 / Claude Code / Codex**）接进统一工作台：
- **随时丢需求**：直接在 Web 看板新建（支持 `⌘V` 粘贴截图/拖拽图片）、在 **Notion** 拖卡片、或在 **Slack** 群里 `@bot` 提需求；
- **多智能体接力编排**：主控调度官先澄清边界（遇到取舍自动给选择题），再按需串行/并行派工给开发、测试、审查子智能体，1 个需求对应 1 条独立会话与审计链路；
- **零公网 IP、本地优先**：纯出站连接（Notion REST + Slack Socket Mode）、Node 22 原生 `node:sqlite`、仓库外 Git Worktree 隔离、内置项目文件目录树与在线编辑器。

---

## 30 秒快速上手

环境要求：**Node.js >= 22.5**（无需安装 Python、Docker 或外置数据库）。

```bash
# 免安装直接启动
npx @imattdu/baton
```

如果你会长期使用，建议全局安装，之后在任意目录直接运行 `baton`：

```bash
npm install -g @imattdu/baton
baton
```

启动后会自动在浏览器打开 **`http://127.0.0.1:3456`**（如需关闭自动打开浏览器，可加 `--no-open`）：

- **自动识别本机引擎**：首次启动会自动按顺序探测本机已安装的 `agy` → `claude` → `codex` 并设为默认引擎；如果本机尚未安装任何 AI CLI，会自动使用内置 **`mock` 演示引擎**，让你立刻体验完整的需求创建、选择题拍板、多智能体派工与验收闭环。
- **开箱即用，不强制依赖 Notion / Slack**：无需任何 API Key 就能把 Baton 当作本地多智能体看板 + 项目文件工作台使用；需要外部集成时，随时在左侧 **「管理 → 集成与 Bot」** 页面一键开启。

---

## 系统架构

```mermaid
flowchart LR
  subgraph Entry["需求入口"]
    Web["Web 协作台<br/>(看板 / 图片贴图 / 文件编辑)"]
    Notion["Notion 需求看板<br/>(官方 REST API 轮询)"]
    Slack["Slack 群聊 Bot<br/>(Socket Mode 长连接)"]
  end

  subgraph Core["Baton 本地编排核心 (SQLite + SSE)"]
    Lock["单任务原子锁<br/>1 需求 = 1 主控会话"]
    Coord["Coordinator 主控编排<br/>澄清提问 / 串并行派工"]
    WT["仓库外 Git Worktree 隔离<br/>绝不自动 git push"]
  end

  subgraph Engines["可插拔执行引擎"]
    Agy["Antigravity CLI (agy)"]
    App["反重力桌面客户端"]
    Claude["Claude Code CLI"]
    Codex["OpenAI Codex CLI"]
    Mock["Mock 演示引擎"]
  end

  Web --> Lock
  Notion <--> Lock
  Slack <--> Lock
  Lock --> Coord --> WT
  WT --> Agy & App & Claude & Codex & Mock
```

---

## 核心功能

### 工作台
- **任务看板**：6 列拖拽看板（`待执行` / `进行中` / `待拍板` / `待验收` / `已完成` + 右侧可折叠 `已归档` 窄轨，支持拖入归档、拖出恢复）；支持项目/状态/自定义日历/来源多维筛选、自动与勾选批量归档、图片粘贴上传，以及页内 Markdown、图片灯箱、视频（HTTP Range 拖动）与代码文件预览。
- **项目文件**：IDE 风格目录树，支持在线编辑（Tab 缩进 + `⌘S` 保存）、新建文件/文件夹、重命名、拖拽上传与二次确认删除；自动屏蔽 `.git`、`.env`、私钥文件与路径穿越。
- **Bot 对话**：完整审计 Slack 群聊里的闲聊问答、进度查询与需求指令（闲聊不污染看板）。

### 管理
- **项目管理**：支持 macOS Finder 多选绑定目录或新建目录、项目与智能体 **N:M** 协作分配、Git Worktree 策略切换、反重力桌面项目关联，以及一键同步项目名到 Notion 下拉列表。
- **智能体**：本机引擎实时探测、双级「模型 + 思考力度」选择器、权限策略（请求审查 / 自动权限 / 极速无限制）与自定义角色指令。
- **集成与 Bot**：一站式可视化配置 Notion REST API、Slack Socket Mode 与白名单，无需手改配置文件。

---

## 可选集成指南

### 1. 接入 Notion 需求看板（3 分钟）

1. 在 [Notion My Integrations](https://www.notion.so/profile/integrations) 创建一个 **Internal Integration**，勾选读写内容与评论权限，复制 `ntn_...` Token。
2. 在 Notion 中新建一个 Database（看板视图），包含以下属性列（列名可在控制台自定义）：
   - **Title 列**：需求标题（默认即可）
   - **`状态`（Status 或 Select）**：建议包含 `Todo`、`AI Ready`、`AI Running`、`Need Input`、`Review`、`Done`
   - **`项目`（Select）**：对应 Baton 中绑定的本地项目名（支持在控制台一键同步）
   - **`智能体`（Select，可选）**：指定由哪个智能体主控处理
3. 在该 Notion 数据库右上角菜单 `... → Connections` 中添加刚刚创建的 Integration。
4. 打开 Baton **「管理 → 集成与 Bot」**，填入 Token 和数据库页面链接，点击「测试连接」并保存开启轮询。
   - 把卡片拖到 `AI Ready` 即自动认领执行；
   - 进入 `Need Input` / `Review` 后，直接在 Notion 卡片下评论回复，Baton 会通过 `[AI]` 前缀自动去重并 **0 拖拽续跑**。

### 2. 接入 Slack 双向 Bot（Socket Mode，无需公网域名）

1. 在 [Slack API](https://api.slack.com/apps) 创建 App，开启 **Socket Mode** 并生成 **App-Level Token**（`xapp-...`，勾选 `connections:write`）。
2. 在 **OAuth & Permissions** 为 Bot Token Scopes 添加：`app_mentions:read`、`chat:write`、`im:history`、`channels:history`、`groups:history`，安装到工作区并复制 **Bot User OAuth Token**（`xoxb-...`）。
3. 在 **Event Subscriptions** 中开启事件并订阅 `app_mention` 与 `message.im`（如需在公开/私有频道线程续跑，可一并订阅 `message.channels` / `message.groups`）。
4. 在 Baton **「管理 → 集成与 Bot」** 中填入两个 Token 以及你自己的 **Slack User ID 白名单**（默认 fail-closed 拦截未授权用户），点击「测试连接」并保存。
   - `@bot 今天进度怎么样` → 直接回复运行快照（不建卡）；
   - `@bot 帮我给 checkout 修复优惠券校验 bug` → 自动建卡并派单；
   - 在 Bot 发的线程下直接回复选择项 → 0 秒续跑当前会话。

---

## CLI 参数与环境变量

```bash
# 查看命令行帮助
baton --help

# 自定义端口与数据库路径（并不自动打开浏览器）
baton --port 8080 --db ~/my-baton.db --no-open

# 如需暴露到局域网或反向代理，必须设置访问口令（防未授权调用本机 CLI）
BATON_TOKEN=your-strong-secret baton --host 0.0.0.0 --port 3456
```

| 参数 / 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `-p, --port` / `PORT` | `3456` | HTTP 与 SSE 监听端口（未显式指定时：若已有 Baton 运行则直接打开现有地址；被其他进程占用则自动顺延） |
| `--host` / `HOST` | `127.0.0.1` | 绑定地址；非回环地址强制要求配置 `BATON_TOKEN` |
| `--db` / `BATON_DB` | `~/.config/baton/baton.db` | 本地 SQLite 数据库路径（目录权限 `0700`，文件 `0600`） |
| `--no-open` / `BATON_NO_OPEN` | 本机启动默认自动打开 | 关闭启动后自动打开浏览器（也可用 `--open` 强制开启） |
| `BATON_TOKEN` | 空（仅本机监听时免密） | 访问口令（支持 Bearer Token 与 `HttpOnly; SameSite=Strict` Cookie） |

---

## 安全设计

- **默认仅监听本机回环**：未配置 `BATON_TOKEN` 时拒绝绑定 `0.0.0.0` 或公网地址。
- **写接口严格 CSRF 校验**：所有 `POST` / `PATCH` / `PUT` / `DELETE` 强制校验 `Sec-Fetch-Site`、`Origin` 与 `application/json`。
- **代码仓库零污染**：Git 仓库任务默认在仓库外隔离目录创建 `git worktree`（分支前缀 `baton/`），**绝不自动 `git push` 或修改远程分支**。
- **文件读写沙箱**：项目文件浏览、编辑、上传、删除均执行 `realpathSync.native` 真实路径 containment 校验，硬拦截符号链接逃逸、`.git`、`.env` 及私钥文件；图片上传强制二进制魔数校验。
- **Bot 默认 Fail-Closed**：Slack 白名单为空时拦截一切未授权派单指令，并隐藏敏感 Token 掩码回显。

---

## 从源码运行与开发

如果你想修改源码或参与贡献：

```bash
git clone https://github.com/imattdu/baton.git
cd baton
npm install
npm run build
npm start
```

常用开发与校验脚本：

```bash
npm run dev:server   # 后端热重载
npm run dev:web      # 前端 Vite 开发服务（自动代理 /api）
npm run typecheck    # 前后端 TypeScript 严格检查
npm run build        # 生产构建（Server + Web）
npm test             # 运行全部自动化集成与安全测试
```

## License

[MIT](./LICENSE)
