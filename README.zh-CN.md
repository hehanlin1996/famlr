# famlr

[English](./README.md) | 简体中文 | [中文文档 Wiki](https://hehanlin1996.github.io/famlr/zh/) | [English Wiki](https://hehanlin1996.github.io/famlr/)

`famlr`（取意 _Familiar_，随身伙伴）是一款面向个人开发者的 **单用户自托管（BYOC）Always-on Personal Agent 与任务编排系统**。

`famlr` 不重复造底层 Coding Agent Loop 的轮子，而是将成熟的交互式编码 CLI（`claude`、`codex`、`agy`）运行在持久化的 `Herdr` 终端工作区中，并在其外层构建确定性事件驱动微内核（`Engine` + SQLite）、本地 Unix Domain Socket 总线与极窄的 `famlr-mcp` 结构化回调桥（不依赖脆弱的终端屏幕文本抓取）。

---

## 核心特性

- **持续对话与 Git 化 Personal Wiki**：通过飞书或本地 CLI 延续同一对话上下文；简单问答与偏好记录秒级直答（不建工单），并将长期记忆沉淀为透明可控的 Git 化 Markdown 知识库（`IDENTITY.md`、`USER.md`、`MEMORY.md`、`memory/`、`wiki/`）。
- **后台工单委派与并发不阻塞**：多步工程改造或调研任务以 `Ticket` 形式派发到独立工作区（`work/<ticket-id>-<slug>`）由 `worker-<ticket-id>` 执行；执行期间前台 `famlr-main` 随时可继续直聊、追加要求或叫停工单。
- **动态 Worker Driver 选择（v0.4）**：`famlr-main` 可在派单时按策略动态选择 `claude`、`codex` 或 `agy`（及可选 `model`），支持按 Driver 配置 `executorDrivers`、宿主机 `PATH` 检测、快速失败校验与按 Driver 隔离的会话恢复。
- **内置与自编程事件源**：内置 `local`、`cron`、`feishu` 三个基础 `Source` 并由 `SourceSupervisor` 守护/调度；Agent 也可在 `sources/` 下自行编写监控探针脚本，仅在命中条件时唤醒评估。
- **飞书通道集成**：基于 `lark-cli` 长连接消费消息与卡片事件，支持话题回复、`OnIt`/`DONE` 表情反馈、仅限 Owner 的交互卡片控制与群聊准入矩阵。
- **故障恢复与现场接管**：运行状态、事件去重、订阅关系、持久化 `outbox` 与 `effects` 队列全部保存在 SQLite WAL（`state.db`）中；守护进程重启不杀死 `Herdr` 中的活跃 Agent，并可通过 `famlr attach` 随时进入任一终端现场接管。
- **全链路可观测性**：提供 `famlr trace`（支持 `--json`）、`famlr logs` 及覆盖 daemon / supervisor / source 的结构化生命周期日志。

---

## 架构概览

```mermaid
flowchart TB
  subgraph L1["1. 感知与触达层 (SourceSupervisor)"]
    S_Local["local (本地 CLI)"]
    S_Feishu["feishu (lark-cli 长连接)"]
    S_Cron["cron (定时与心跳)"]
    S_Custom["custom probes (自编程探针)"]
  end

  subgraph L2["2. 确定性控制面 (famlr daemon)"]
    API["Unix Socket 总线 (famlr.sock)"]
    Engine["Core Engine (Intake · Eval · Tickets · Replies)"]
    Effects["持久化 Effects 与 Outbox"]
  end

  subgraph L3["3. 智能执行面 (HerdrHost × AgentDriver × CallbackBridge)"]
    Herdr["Herdr 会话 (herdr --session famlr)"]
    Main["famlr-main (Claude / Codex / Agy)"]
    Exec["worker-<ticketId> (独立工作区)"]
    Bridge["famlr-mcp + Stop/Notify Hooks"]
  end

  subgraph L4["4. 存储与记忆底座 (~/.famlr)"]
    DB[("state.db (SQLite WAL)")]
    FS["wiki/ (Git) · work/ · sources/ · workflows/"]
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
- **herdr**（位于 `PATH` 中）
- 至少安装一个受支持的 Coding Agent CLI：`claude`、`codex` 或 `agy`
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
# 1. 安装依赖并编译 dist/cli/main.js 与 dist/mcp/bin.js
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

| 命令                                                                                            | 说明                                                |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `famlr init [--owner-open-id <ou_xxx>] [--enable-feishu] [--lark-profile <profile>]`            | 初始化数据目录、Git 化 `wiki/` 与 `state.db`        |
| `famlr doctor [--json]`                                                                         | 检查核心运行时依赖、Agent Driver 与守护进程状态     |
| `famlr start [--host <addr>] [--port <port>] [--no-web]`                                        | 后台一键启动 `daemon` 与 `web`                      |
| `famlr stop`                                                                                    | 停止 `web` 与 `daemon`                              |
| `famlr restart [--host <addr>] [--port <port>] [--no-web]`                                      | 重启 `daemon` 与 `web`（保留之前的 host/port）      |
| `famlr status`                                                                                  | 查看 `daemon` 与 `web` 统一状态                     |
| `famlr daemon <start [--foreground] \| stop \| restart \| status>`                              | 管理 `famlr` 守护进程                               |
| `famlr send "<message>" [--thread <id>] [--wait \| --no-wait] [--timeout <ms>]`                 | 发送本地消息并可选等待回复                          |
| `famlr tickets [list \| show <id> \| stop <id> \| retry <id>]`                                  | 查看或控制后台工单                                  |
| `famlr sources [list \| show <id> \| logs <id> \| enable <id> \| disable <id>]`                 | 管理与查看事件源                                    |
| `famlr policy [show \| pause \| resume \| history \| rollback <rev>]`                           | 查看、暂停/恢复或回滚策略版本                       |
| `famlr trace [<id>] [--limit <n>] [--json]`                                                     | 查看评估、工单与 Driver 链路追踪                    |
| `famlr logs [<target>] [--lines <n>] [-f \| --follow]`                                          | 查看守护进程或事件源日志                            |
| `famlr web [start [--foreground] \| stop \| restart \| status] [--host <addr>] [--port <port>]` | 管理本地 Web 控制台（默认 `http://127.0.0.1:4310`） |
| `famlr attach [main \| <ticket-id>]`                                                            | 实时接入运行中的 `Herdr` Agent 终端                 |

常用环境变量：

- `FAMLR_HOME`：覆盖默认数据目录（`~/.famlr`）。
- `FAMLR_SOCKET`：覆盖 Unix Socket 路径（默认为 `$FAMLR_HOME/famlr.sock`）。
- `FAMLR_HERDR_SESSION`：覆盖 `Herdr` 会话名（默认为 `famlr`），用于在测试或验证时与生产实例完全隔离并行运行。

---

## 运行时数据目录

```text
~/.famlr/
├── famlr.lock          # 守护进程单实例排他锁
├── web.lock            # Web 控制台锁文件（pid、host、port、url）
├── famlr.sock          # 本地 Unix Domain Socket 总线
├── state.db            # SQLite WAL 状态库（triggers、tickets、outbox、策略版本等）
├── logs/               # daemon.log、web.log 与 sources/<id>.log
├── runtime/            # 自动生成的会话级 MCP 配置、Prompt 与 Hook 脚本
├── wiki/               # Git 托管的 Personal Wiki（IDENTITY.md、USER.md、MEMORY.md、memory/、wiki/）
├── sources/            # Agent 自编写的监控探针脚本
├── workflows/          # 可复用编排脚本
└── work/               # 各 Ticket 独立工作目录（<ticket-id>-<slug>/）
```

---

## 开发与验证

```bash
pnpm lint       # ESLint 检查（--max-warnings=0）
pnpm typecheck  # TypeScript 类型检查（tsc --noEmit）
pnpm test       # Vitest 单元测试与集成测试
pnpm check      # typecheck + test
pnpm build      # 使用 tsdown 构建 dist/cli/main.js 与 dist/mcp/bin.js
```

如需在不触碰 `~/.famlr` 的前提下对编译产物（`dist/`）、Unix Socket 总线、`famlr-mcp`、`Herdr` 与 `source-feishu` 进行隔离端到端验证，请参考 [`.agents/skills/verify-famlr/SKILL.md`](./.agents/skills/verify-famlr/SKILL.md)。

---

## 设计文档

- [v0.1 架构与核心设计](./docs/superpowers/specs/2026-11-26-famlr-personal-agent-design.md)
- [v0.2 群聊与 DSH 路由设计](./docs/superpowers/specs/2026-11-27-famlr-v0.2-group-chat-and-dsh-routing-design.md)
- [v0.3 上下文、表情反馈、Trace 与 Wiki](./docs/superpowers/specs/2026-11-27-famlr-v0.3-context-reactions-trace-wiki-design.md)
- [v0.4 动态 Worker Driver 选择](./docs/superpowers/specs/2026-11-28-famlr-v0.4-dynamic-worker-driver-design.md)
