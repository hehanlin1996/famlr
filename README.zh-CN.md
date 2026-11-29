<div align="center">

# famlr

**Always-on 个人智能体与任务编排系统（BYOC）**

[English](./README.md) | 简体中文 | [中文文档 Wiki](https://hehanlin1996.github.io/famlr/zh/) | [English Wiki](https://hehanlin1996.github.io/famlr/)

![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?logo=typescript&logoColor=white)
![VitePress Wiki](https://img.shields.io/badge/Docs-VitePress%20Wiki-646CFF?logo=vitepress&logoColor=white)

<br />

<img src="./docs/public/images/hero-architecture.jpg" alt="famlr 架构主视觉" width="860" />

<p>
  <a href="https://hehanlin1996.github.io/famlr/zh/#产品宣传视频"><strong>点击观看 1080p 产品宣传视频（Wiki 首页在线播放）</strong></a>
  ·
  <a href="https://hehanlin1996.github.io/famlr/videos/famlr-promo.mp4">MP4 直链下载</a>
</p>

</div>

`famlr`（取意 _Familiar_，随身伙伴）是一个 **真正属于自己的 Personal Agent** —— 不是云端黑盒聊天框，而是 **24 小时跑在自己机器上、懂你习惯、能替你长期推进事情的随身伙伴**。

---

## 核心优势与解决的痛点

<div align="center">
  <img src="./docs/public/images/concept-orchestration.jpg" alt="famlr Main-Worker 双平面编排架构" width="820" />
</div>

1. **基于 Codex / Claude Code 打造，资产 100% 复用**
   不重造 Agent 轮子，直接驱动你本机的 `claude`、`codex`、`agy`、`traex`、`pi`、`dsh` 等编码 CLI 运行在持久化 `Herdr` / `tmux` 终端中，**天然继承你现有项目里的 `AGENTS.md` 和攒下来的所有 Skills**，零迁移成本，平时怎么调教的现在照样生效。
2. **Main-Worker 异步架构，聊天干活两不误**
   前台 `famlr-main` 常驻随时响应，简单问题秒级直答；复杂需求自动拆成 **工单（Ticket）** 派给后台独立的 **Worker**（`work/<ticket-id>-<slug>`）并发执行。后台跑代码/查问题时，前台照样顺畅聊天、追问、加需求，完全不阻塞。
3. **不止单次任务，还能长期跟进你的目标**
   除了用工单盯紧每一个具体任务的完整生命周期，还内置了 **Goals（长期目标）+ 30 分钟主动心跳巡检**，帮你把跨天、跨周的长期事项持续推进下去，不再“聊完就忘”。
4. **飞书群里直接 `@` 派活，Web 看板全局盯进度**
   手机在飞书私聊或研发群里直接 `@famlr` 甩需求、发报错截图，线程内自动回复不刷屏，关键操作还会发 **仅限本人可点的审批卡片**；打开本地 **Web 控制台（桌面/手机自适应）**，所有工单状态、对话、目标和终端日志都在看板里一目了然。
5. **记忆全部沉淀在自己机器上**
   你的偏好、决策和长期上下文全部沉淀为本地 **Git 托管的 Markdown Personal Wiki**（`wiki/`），代码和状态库（SQLite WAL `state.db`）100% 留在自己电脑，透明、可控、随时可查可回滚。

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/feishu-group-collab.jpg" alt="飞书群直接 @ 派活" /><br />
      <sub><strong>飞书群里直接派活</strong> — 研发群内 <code>@famlr</code> 触发工单，线程内回复不刷屏</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/feishu-card-approval.jpg" alt="Owner 专属飞书审批卡片" /><br />
      <sub><strong>仅限 Owner 的审批卡片</strong> — 关键操作经 <code>ownerOpenId</code> 校验后生效</sub>
    </td>
  </tr>
</table>

---

## Web 控制台与移动端界面预览

`famlr` 内置基于 React + Vite 的本地控制台（`famlr start` / `famlr web`），支持 SSE 实时事件流、Personal Wiki 在线浏览与编辑、插件化控制面板以及面向手机端的自适应布局。

### 桌面端控制台

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-board-desktop.png" alt="工单看板" /><br />
      <sub><strong>工单看板（Board）</strong> — 跨状态看板与列表视图</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-chat-desktop.png" alt="持续对话" /><br />
      <sub><strong>持续对话（Chat）</strong> — 秒级直答与工单上下文追问</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-wiki-desktop.png" alt="个人知识库" /><br />
      <sub><strong>Personal Wiki</strong> — Git 托管的身份、偏好与长期记忆</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-control-desktop.png" alt="控制中心" /><br />
      <sub><strong>控制中心（Control）</strong> — 策略治理、事件源与插件面板</sub>
    </td>
  </tr>
</table>

### 移动端视口（`375×812`）

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-mobile-inbox.png" alt="移动端收件箱" width="260" /><br />
      <sub><strong>移动端收件箱</strong> — 随时分拣触发事件与活跃工单</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/public/images/web-mobile-chat.png" alt="移动端对话" width="260" /><br />
      <sub><strong>移动端对话</strong> — 触控友好的实时 SSE 回复流</sub>
    </td>
  </tr>
</table>

---

## 核心特性

- **持续对话与 Git 化 Personal Wiki**：通过飞书、Web 控制台或本地 CLI 延续同一对话上下文；简单问答与偏好记录秒级直答（不建工单），并将长期记忆沉淀为透明可控的 Git 化 Markdown 知识库（`IDENTITY.md`、`USER.md`、`MEMORY.md`、`memory/`、`wiki/`）。
- **后台工单委派与并发不阻塞**：多步工程改造或调研任务以 `Ticket` 形式派发到独立工作区（`work/<ticket-id>-<slug>`）由 `worker-<ticket-id>` 执行；执行期间前台 `famlr-main` 随时可继续直聊、追加要求或叫停工单。
- **多 Driver 与多终端宿主编排**：支持将每个工单动态路由到 `claude`、`codex`、`agy`、`traex`、`pi` 或 `dsh`（及可选 `model`），配套宿主机 `PATH` 检测、Driver 策略配置以及可插拔的 `HerdrHost`（`herdr`）或 `TmuxHost`（`tmux`）后端。
- **双层配置与 ESM 插件体系**：静态基础设施配置位于 `$FAMLR_HOME/famlr.config.json`（支持 `FAMLR_*` 环境变量覆盖），运行时治理策略持久化于 SQLite `policy` 并支持热重载与回滚；ESM 插件可扩展自定义事件源、Prompt 注入与 `webPanels` 面板。
- **Web 控制台与实时终端**：内置看板、收件箱、目标、对话、Wiki、控制中心与日志视图，支持基于 SSE 的实时终端输出流（默认开启只读锁保护）。
- **主动心跳、分级源审批与 Telemetry 看门狗**：内置 `local`、`cron`（含带静默时段的 30 分钟心跳）、`feishu` 与 `telemetry` 看门狗事件源，并支持带审批闸门与自动回滚的闭环自迭代工作流。
- **飞书通道集成**：基于 `lark-cli` 长连接消费消息与卡片事件，支持话题回复、`OnIt`/`DONE` 表情反馈、仅限 Owner 的交互卡片控制与群聊准入矩阵。
- **故障恢复与现场接管**：运行状态、事件去重、订阅关系、持久化 `outbox` 与 `effects` 队列全部保存在 SQLite WAL（`state.db`）中；守护进程重启不杀死活跃 Agent 窗格，并可通过 `famlr attach` 随时接管现场终端。
- **全链路可观测性**：提供 `famlr trace`（支持 `--json`）、`famlr logs` 及覆盖 daemon / supervisor / source 的结构化生命周期日志。

---

## 架构概览

```mermaid
flowchart TB
  subgraph L1["1. 感知与触达层 (SourceSupervisor)"]
    S_Local["local (本地 CLI / Web)"]
    S_Feishu["feishu (lark-cli 长连接)"]
    S_Cron["cron (定时与心跳)"]
    S_Custom["telemetry 与自定义探针"]
  end

  subgraph L2["2. 确定性控制面 (famlr daemon)"]
    API["Unix Socket 总线 (famlr.sock)"]
    Engine["Core Engine (Intake · Eval · Tickets · Replies)"]
    Effects["持久化 Effects 与 Outbox"]
  end

  subgraph L3["3. 智能执行面 (TerminalHost × AgentDriver × CallbackBridge)"]
    Herdr["终端会话 (herdr / tmux)"]
    Main["famlr-main (路由智能体)"]
    Exec["worker-<ticketId> (独立工作区)"]
    Bridge["famlr-mcp + Stop/Notify Hooks"]
  end

  subgraph L4["4. 存储与记忆底座 (~/.famlr)"]
    DB[("state.db (SQLite WAL)")]
    FS["wiki/ (Git) · work/ · sources/ · runtime/"]
  end

  S_Local & S_Feishu & S_Cron & S_Custom <-->|"Triggers / Outbox"| API
  API <--> Engine
  Engine <--> DB
  Engine <--> Effects
  Effects -->|"投递输入 / 拉起会话"| Herdr
  Herdr --> Main & Exec
  Main & Exec -->|"famlr_route / famlr_reply / famlr_report"| Bridge
  Bridge --> API
  Main & Exec <--> FS
```

---

## 环境依赖

- **Node.js** `>= 24.0.0`（使用内置 `node:sqlite`）
- **pnpm**
- **herdr**（默认）或 **tmux**（位于 `PATH` 中）
- 至少安装一个受支持的 Coding Agent CLI：`claude`、`codex`、`agy`、`traex`、`pi` 或 `dsh`
- _（可选）_ 已登录配置的 **lark-cli**（用于飞书通道）

---

## 快速开始

### 一键安装（推荐）

```bash
# 远程一键安装（自动补齐 Node >= 24、pnpm、herdr 与 famlr/famlr-mcp 命令）
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash

# 或在本地源码目录执行
./scripts/install.sh

# 检查核心依赖与运行状态
famlr doctor
```

### 手动从源码构建

```bash
# 1. 安装依赖并编译服务端 dist/ 与前端 dist/web/
pnpm install
pnpm build

# 2. 检查环境依赖
node dist/cli/main.js doctor

# 3. 初始化 ~/.famlr（或通过 --home <dir> 指定目录）
node dist/cli/main.js init --owner-open-id <ou_xxx>
# 如需启用飞书通道：
# node dist/cli/main.js init --owner-open-id <ou_xxx> --enable-feishu [--lark-profile <profile>]

# 4. 一键后台启动守护进程与 Web 控制台
node dist/cli/main.js start

# 5. 发送消息
node dist/cli/main.js send "记住我喜欢先看结论，再看原因。" --thread chat-1

# 6. 查看工单、追踪链路或接入实时终端
node dist/cli/main.js tickets list
node dist/cli/main.js trace
node dist/cli/main.js attach main
```

---

## CLI 与环境变量

| 命令                                                                  | 说明                                            |
| :-------------------------------------------------------------------- | :---------------------------------------------- |
| `famlr init [--owner-open-id <ou_xxx>] [--enable-feishu]`             | 初始化数据目录、Git 化 `wiki/` 与 `state.db`    |
| `famlr doctor [--json]`                                               | 检查核心运行时依赖、Agent Driver 与守护进程状态 |
| `famlr start [--host <addr>] [--port <port>] [--no-web]`              | 后台一键启动 `daemon` 与 `web`                  |
| `famlr stop` / `famlr restart` / `famlr status`                       | 停止、重启或查看 `daemon` 与 `web` 统一状态     |
| `famlr send "<message>" [--thread <id>]`                              | 发送本地消息并可选等待回复                      |
| `famlr tickets [list \| show <id> \| stop <id> \| retry <id>]`        | 查看或控制后台工单                              |
| `famlr goals [list \| create \| pause \| resume \| achieve]`          | 管理长期目标                                    |
| `famlr sources [list \| show <id> \| logs <id> \| enable \| disable]` | 管理与查看事件源                                |
| `famlr policy [show \| pause \| resume \| history \| rollback <rev>]` | 查看、暂停/恢复或回滚策略版本                   |
| `famlr trace [<id>] [--limit <n>] [--json]`                           | 查看评估、工单与 Driver 链路追踪                |
| `famlr logs [<target>] [--lines <n>] [-f \| --follow]`                | 查看守护进程或事件源日志                        |
| `famlr web [start \| stop \| restart \| status]`                      | 管理本地 Web 控制台                             |
| `famlr attach [main \| <ticket-id>]`                                  | 实时接入运行中的 Agent 终端窗格                 |

常用环境变量：`FAMLR_HOME`（数据目录，默认 `~/.famlr`）、`FAMLR_SOCKET`（Unix Socket 路径）、`FAMLR_HERDR_SESSION`（隔离测试用 `Herdr` 会话名）、`FAMLR_TERMINAL_HOST`、`FAMLR_DEFAULT_DRIVER`、`FAMLR_ALLOW_TERMINAL_INPUT`。完整说明见 [CLI 与环境变量参考](https://hehanlin1996.github.io/famlr/zh/reference/cli-and-env)。

---

## 运行时数据目录

```text
~/.famlr/
├── famlr.config.json   # 静态基础设施配置（terminalHost、defaultDriver、web、limits、heartbeat、plugins）
├── famlr.lock          # 守护进程单实例排他锁
├── web.lock            # Web 控制台锁文件（pid、host、port、url）
├── famlr.sock          # 本地 Unix Domain Socket 总线
├── state.db            # SQLite WAL 状态库（triggers、tickets、outbox、策略版本等）
├── plugins/            # 可选本地 ESM 插件（<id>/index.{js,mjs}）
├── logs/               # daemon.log、web.log 与 sources/<id>.log
├── runtime/            # 自动生成的会话级 MCP 配置、Prompt 与 Hook 脚本
├── wiki/               # Git 托管的 Personal Wiki（IDENTITY.md、USER.md、MEMORY.md、memory/、wiki/）
├── sources/            # Agent 自编写的监控探针脚本
└── work/               # 各 Ticket 独立工作目录（<ticket-id>-<slug>/）
```

---

## 生态定位与竞品对比

| 工具        | 分层与定位                        | 部署与数据主权                                        | 主要交互入口                                  |
| :---------- | :-------------------------------- | :---------------------------------------------------- | :-------------------------------------------- |
| **`famlr`** | Always-on 个人 Agent 与任务编排器 | **100% 本地自托管（BYOC）**（SQLite + Git Wiki）      | **飞书（私聊/群聊/卡片）** + Web/移动端 + CLI |
| **Herdr**   | Agent 原生 Rust 终端复用器        | 本地二进制（`famlr` 默认将其作为底层 `TerminalHost`） | 终端 TUI + CLI / Socket API                   |
| **Orca**    | 多 Agent 编码 IDE 与舰队编排      | 本地桌面客户端 + Worktree 隔离                        | 桌面 GUI + 移动端配套 App                     |
| **Muse**    | 云端 Always-on 消费级个人总管     | 云端 **Muse Secure VM**（绑定 Muse Spark）            | WhatsApp + 消费级移动/桌面 App                |

完整架构与优劣势拆解请参阅 [竞品与生态对比](https://hehanlin1996.github.io/famlr/zh/guide/comparison)。

---

## 文档站点（Wiki）

完整中英双语文档已托管至 GitHub Pages：**[hehanlin1996.github.io/famlr/zh/](https://hehanlin1996.github.io/famlr/zh/)**（[English](https://hehanlin1996.github.io/famlr/)）：

| 栏目         | 涵盖内容                                                                                                                                                                                                            | 直达链接                                                                     |
| :----------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------- |
| **使用指南** | 快速开始、核心概念、[竞品与生态对比](https://hehanlin1996.github.io/famlr/zh/guide/comparison)、CLI、Web 控制台、事件源、[飞书使用场景详解](https://hehanlin1996.github.io/famlr/zh/guide/feishu)、配置项、运维排障 | [使用指南](https://hehanlin1996.github.io/famlr/zh/guide/getting-started)    |
| **架构设计** | 系统总览、数据流与状态机、安全与隔离、Driver 与终端宿主                                                                                                                                                             | [架构设计](https://hehanlin1996.github.io/famlr/zh/architecture/overview)    |
| **模块拆解** | `core/` 与 `store/`、`daemon/` / `bus/` / `mcp/`、`agent/` 与 `sources/`、`web/` / `config/` / `plugins/`                                                                                                           | [模块拆解](https://hehanlin1996.github.io/famlr/zh/modules/)                 |
| **开发文档** | 参与贡献、插件开发 SDK、测试与验证、自迭代工作流                                                                                                                                                                    | [开发文档](https://hehanlin1996.github.io/famlr/zh/development/contributing) |
| **接口参考** | CLI 命令与环境变量、`famlr-mcp` 工具集与 Web HTTP/SSE API                                                                                                                                                           | [接口参考](https://hehanlin1996.github.io/famlr/zh/reference/cli-and-env)    |

---

## 开发与验证

```bash
pnpm build      # 编译 TypeScript 服务端（dist/）与 Web 前端（dist/web/）
pnpm lint       # ESLint（--max-warnings=0）+ 结构/隐私/UX 护栏检查
pnpm typecheck  # TypeScript 类型检查（tsc --noEmit）
pnpm test       # Vitest 单元测试与集成测试
pnpm check      # typecheck + lint + test
pnpm docs:build # 构建 VitePress Wiki 静态站点（dist/docs/）
```

如需在不触碰 `~/.famlr` 的前提下对编译产物（`dist/`）、Unix Socket 总线、`famlr-mcp`、`Herdr` 与 `source-feishu` 进行隔离端到端验证，请参考 [`.agents/skills/verify-famlr/SKILL.md`](./.agents/skills/verify-famlr/SKILL.md)。
