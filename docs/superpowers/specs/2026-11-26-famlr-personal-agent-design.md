# famlr Personal Agent 架构设计文档（v0.1）

- **日期**：2026-11-26
- **状态**：Approved（已确认，进入实施计划）
- **参考资料**：
  - [《打造 Personal Agent》系列（一～四）](../../../references/README.md)
  - [deepseek-ai/dsh-superagent-prototype](../../../references/dsh-superagent-prototype/README.md)

---

## 1. 背景、定位与设计目标

### 1.1 项目意图（Why）

`famlr`（取意 _Familiar_，随身伙伴）是一款面向个人开发者的 **单用户自托管（BYOC）Always-on Personal Agent 系统**，常驻运行于个人服务器或主力开发机。

现有 Coding Agent（如 Claude Code、Codex）擅长在单次交互中读写文件、运行命令、加载 Skill，但一旦离开终端窗口或跨越多天等待外部事件，协调负担仍全部落在人身上。`famlr` **不重复造底层 Coding Agent Loop 的轮子**，而是直接把成熟的交互式 Coding Agent 放进持久化终端工作区（`Herdr`）中运行，并在其外层构建一套 **确定性事件驱动微内核（`Engine`）**：让个人助理能够通过飞书随时对话、在后台并行推进工程与调研任务、自己编写监控探针持续跟进外部变化，并把长期记忆沉淀为透明可控的本地 Git 化 Personal Wiki。

### 1.2 v0.1 核心目标（Goals）

1. **持续对话委托与本地 Personal Wiki**：通过飞书私聊或本地 CLI 延续同一段对话上下文；短问答与偏好记录秒级响应，长期知识与个人画像沉淀到 Git 版本化的 Markdown 知识库。
2. **主动服务与自编程事件源闭环**：内核不写死业务监控逻辑；Agent 能根据自然语言委托自行编写监控探针脚本（如 GitHub 仓库发版监控、RSS/技术日报抓取）并注册进系统，按排期零模型开销检测，命中条件后再唤醒 Agent 分析推送。
3. **后台工程委派与并行不阻塞**：多步调研、代码修改、PR 提交、飞书文档/日历/多维表格批处理作为独立 `Ticket` 派发给隔离工作区中的 `Executor` 执行；期间前台 `Main` 随时可继续对话、追加要求或叫停工单。
4. **Human-on-the-Loop 双模监督与现场接管**：移动端/日常通过飞书消息线程与交互卡片接收关键进展和决策提问；桌面端随时通过 `famlr` CLI 查看全局状态，或直接 `famlr attach` 进入任一正在运行的 Agent `Herdr` 终端现场观察与接管。
5. **故障与重启可恢复**：系统运行状态、事件去重、订阅关系与待发送消息全部由 SQLite 事务化持有；编排守护进程重启不杀死 `Herdr` 中的活跃会话，未发出的回执与中断的任务按规则恢复。

### 1.3 初版非目标（Non-Goals）

- **不做多租户 SaaS**：不做多用户账号体系、多人团队权限同步矩阵或计费隔离。
- **初版不写 Web 前端 Panel**：v0.1 以“飞书交互卡片 + `Herdr` TUI + `famlr` CLI”承载全部交互与监督能力，零前端构建包袱（本地 Socket/HTTP API 天然支持后续随时外挂 Web Panel）。
- **不自研底层大模型推理 Loop 与内置 QuickJS 沙箱**：底层推理、文件编辑、Bash 执行与 `SKILL.md` 渐进式披露直接复用本机 `Claude Code` 与 `Codex`；程序化工具编排（PTC）直接通过原生 TS/Python 脚本与 `workflows/` 目录落地。
- **初版不引入向量数据库、内核 FTS5 记忆索引与容器物理隔离**：Wiki 检索直接使用 `Claude Code / Codex` 原生 `ripgrep`；执行环境直接在宿主机独立工作目录运行（保留 `TerminalHost` 与工作区准备钩子以便未来扩展沙箱）。
- **初版不内置业务类监控源**：仅随仓内置 `local`、`feishu`、`cron` 三个基础 `Source` 实现；GitHub、日报等业务监控源交由 Agent 运行后自行编写注册。

### 1.4 反目标 / 架构红线（Anti-Goals）

以下情况即使“代码能跑”也视为设计失败：

- **靠爬终端屏幕文本（Screen Scraping）提取 Agent 回复或工单结论**：交互式 TUI 的全屏刷新、折叠与转义符极易污染结果；所有对外回复与工单状态流转**必须**走结构化 `CallbackBridge`（`famlr-mcp` / CLI），终端画面读取仅用于存活排障和人工预览。
- **`Main Agent` 被耗时工作卡死**：严禁在 `Main` 会话中执行长耗时编译、大范围代码重构或多源深抓，导致用户发新消息半天无响应。
- **多个后台 Worker 直接对用户刷屏**：普通进展（`progress`）必须静默落库；除工单接手追问时的极短幂等确认（`ack`）外，所有结果交付与阻塞提问统一由 `Main` 收口表达。
- **双真值源状态漂移**：系统状态、`Policy`（含主动规则与打扰偏好）与 `Source` 配置只以 SQLite 为唯一真值；个人知识笔记与代码只以文件系统为唯一真值，绝不在磁盘与数据库间同时维护同一份配置。
- **非本人消息触发越权执行**：由于底层 Agent 运行在宿主本人账号下，任何群聊中非 `ownerOpenId` 的他人消息严禁直接指令、直投驱动或唤醒 `Executor`，也严禁响应非本人的飞书卡片点击。

---

## 2. 备选架构方案对比与选型理由（Approaches）

在设计阶段我们对比了三种顶层方案，最终选定 **方案 A**：

| 维度           | **方案 A：确定性 `Engine` 微内核 + 全外部总线 + `Herdr` 双角色执行面（已选定）**                    | 方案 B：以 `Main Agent` 为中枢的极简管道架构（类 OpenClaw）       | 方案 C：全自研 TypeScript Shared Harness + 内置 QuickJS    |
| :------------- | :-------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------- | :--------------------------------------------------------- |
| **控制权归属** | 纯代码状态机（`Engine` + SQLite）管事件去重、工单生命周期、线程订阅与可靠投递；Agent 只做研判与执行 | 薄消息队列直接唤醒 `Main`，任务拆分、路由与状态全靠模型调工具自管 | 自研模型调用 Loop、上下文压缩、工具沙箱与状态机            |
| **底层执行器** | 桥接交互式 `Claude Code` / `Codex` 跑在 `Herdr` Pane 中，随时可真人 `attach`                        | 子进程或后台脚本调用，难以做跨会话恢复与现场接管                  | 需自行维护所有模型适配、权限工具、压缩策略，研发量巨大     |
| **扩展性**     | 全外部事件/投递 API，Agent 可用任意语言自写新 `Source` 交由 `SourceSupervisor` 托管                 | 易加脚本但缺少统一游标、幂等去重与健康熔断语义                    | 强类型内聚但扩展新工具/连接器往往需要改宿主源码            |
| **取舍结论**   | **兼顾高可靠状态流转、成熟 Coding CLI 战力与极强自演进弹性**                                        | 起步最快，但并发工单与长期订阅增多后极易漏单、串台                | 重复造 Coding CLI 轮子，偏离 Personal Agent 核心差异化价值 |

---

## 3. 顶层四层架构与目录布局

### 3.1 四层微内核全景图

```mermaid
flowchart TB
  subgraph L1["1. 感知与触达层 (External Sources supervised by SourceSupervisor)"]
    S_Local["Source: local<br/>(本地 CLI 对话与测试通道)"]
    S_Feishu["Source: feishu<br/>(lark-cli 长连接 + 卡片/话题回复)"]
    S_Cron["Source: cron<br/>(Cron 排期 + 延时定时 + Heartbeat)"]
    S_Custom["Source: <custom><br/>(Agent 自编写监控探针: GitHub/RSS/日报...)"]
  end

  subgraph L2["2. 确定性控制面 (famlr Daemon: Core Engine + Supervisor)"]
    API["Local Bus & Control API (Unix Socket / Loopback HTTP)"]
    Engine["Core Engine<br/>(Intake · Eval · Tickets · Subscriptions · Assignments · Replies)"]
    Effects["Durable Effects Queue & Outbox"]
    Sup["SourceSupervisor<br/>(守护常驻连接器 / 调度周期探针)"]
  end

  subgraph L3["3. 智能执行面 (Agent Plane: TerminalHost × AgentDriver × CallbackBridge)"]
    Bridge["CallbackBridge<br/>(famlr-mcp 极窄内核工具 + CLI 原生 Stop/Notify Hooks)"]
    Herdr["HerdrHost (herdr --session famlr)"]
    Main["Main Agent Session (1× 常驻前台)<br/>Claude Code / Codex"]
    Exec["Executor Sessions (N× 按 Ticket 隔离)<br/>Claude Code / Codex"]
  end

  subgraph L4["4. 存储与记忆底座 (Storage & Memory Plane)"]
    DB[("SQLite State Store (state.db)<br/>Triggers / Threads / Tickets / Subscriptions<br/>Outbox / Effects / Sources / Policy Versions")]
    FS["File System (~/.famlr/)<br/>• wiki/ (Git 版本化 Personal Wiki & Standing Files)<br/>• workflows/ & sources/ (可复用脚本与探针)<br/>• work/<ticket-id>/ (独立工单目录 / git worktree)"]
  end

  S_Local & S_Feishu & S_Cron & S_Custom <-->|"POST /v1/triggers<br/>Outbox claim/settle"| API
  Sup -.->|"拉起 / 定时调度 / 保活"| S_Feishu & S_Cron & S_Custom
  API <--> Engine
  Engine <--> DB
  Engine <--> Effects
  Effects -->|"通过 HerdrHost 投递输入 / 拉起会话"| Herdr
  Herdr --> Main & Exec
  Main & Exec -->|"结构化回调 (famlr_*)"| Bridge
  Bridge --> API
  Main & Exec <-->|"原生读写 + ripgrep + Git"| FS
```

### 3.2 运行时数据目录结构（默认 `~/.famlr`，可通过 `FAMLR_HOME` 覆盖）

_[Builder's Call]_：将运行态 SQLite 数据库与用户可读知识库在同一根目录下物理分仓，严格遵守“配置归数据库、知识归文件”单一真值原则：

```text
~/.famlr/
├── famlr.lock                      # 守护进程单实例排他文件锁
├── famlr.sock                      # 本地 Unix Domain Socket 通信端点
├── state.db                        # 唯一权威系统数据库（SQLite WAL 模式）
├── logs/                           # 守护进程及各外部 Source 日志
│   ├── daemon.log
│   └── sources/<source-id>.log
├── runtime/                        # 自动生成的会话级 MCP 配置、Prompt 组装快照与 Hook 脚本
├── wiki/                           # 独立 Git 仓库：Personal Wiki 与常驻人设画像
│   ├── IDENTITY.md                 # 助理角色设定与沟通风格
│   ├── USER.md                     # 用户核心背景与明确工作习惯
│   ├── MEMORY.md                   # 精选长期事实与全局导航索引（控制篇幅常驻注入）
│   ├── memory/                     # YYYY-MM-DD.md 按日对话与完结工单归档流水
│   └── wiki/                       # 主题化知识页（projects/, people/, topics/, preferences.md）
├── sources/                        # Agent 编写的可执行监控探针脚本目录（<source-id>/...）
├── workflows/                      # Agent 沉淀的可复用 PTC 编排脚本与渲染模板
└── work/                           # 各 Ticket 独占工作目录（或指向目标代码库的 git worktree）
    └── <ticket-id>-<slug>/
```

### 3.3 源码工程结构

_[Builder's Call]_：采用单包 TypeScript 工程（Node 24 原生 ESM + 内置 `node:sqlite` 同步事务引擎 + `zod` Schema 校验 + `vitest` 测试），零 C++ 原生编译依赖，不拆多包 Monorepo，内部严格执行单向依赖（`src/core` 零外部 I/O，支持纯内存毫秒级单测）：

```text
famlr/
├── package.json                    # CLI 入口 famlr 与 MCP 服务入口 famlr-mcp
├── src/
│   ├── core/                       # 纯确定性领域内核（零 I/O）：ids, errors, reasons, model, stage, ports, part, intake, evals, tickets, assignments, replies, engine, memory-repo
│   ├── store/                      # SQLite 仓储实现、Schema 迁移、Versions 快照与原子事务封装
│   ├── bus/                        # 本地 Unix Socket / Loopback HTTP 服务端与客户端 SDK
│   ├── supervisor/                 # SourceSupervisor（常驻进程守护 + Cron/Interval 探针调度器）
│   ├── agent/                      # Execution Plane 适配层
│   │   ├── terminal-host.ts        # TerminalHost 接口与 HerdrHost 实现（预留 TmuxHost/PtyHost 扩展点）
│   │   ├── driver.ts               # AgentDriver 接口与 ClaudeDriver / CodexDriver 实现
│   │   ├── session-manager.ts      # Main 与 Executor 会话生命周期、槽位控制（WorkerSlots）与恢复协调
│   │   └── prompt-composer.ts      # 组装内置规则 + Standing Files + SQLite Policy/环境段落
│   ├── mcp/                        # CallbackBridge：famlr-mcp stdio 服务（暴露 famlr_* 原语）与 CLI Hook 接收器
│   ├── sources/                    # 随仓内置的 3 个基础 Source 实现（均作为独立外部子进程运行）
│   │   ├── local.ts
│   │   ├── feishu.ts
│   │   └── cron.ts
│   └── cli/                        # famlr 命令行工具（init, daemon, send, tickets, sources, policy, attach）
├── prompts/                        # Main 与 Executor 内置系统提示词模板
├── skills/                         # 内置给 Agent 按需读取的 famlr 自编程规范 Skill（如何编写 Source、飞书卡片等）
└── tests/                          # 领域状态机单测、SQLite/Supervisor 集成测试与 Mock Agent 端到端测试
```

---

## 4. 核心组件详细设计

### 4.1 控制面领域模型与状态机（`src/core/` & `src/store/`）

`src/core/` 是整个系统的纯领域内核，严格遵守以下四条架构铁律：

1. **绝对零外部 I/O**：不依赖 SQLite、`herdr`、飞书、文件系统或网络；状态读写、时钟 `now()` 与外部副作用均通过构造函数注入的 `Ports` 接口交互，配合 `MemoryRepositories` 支持毫秒级内存单测。
2. **同步单事务边界（`repo.atomic`）**：`Engine` 是唯一写入口，每个公开方法均包裹在 `this.repo.atomic(() => ...)` 中，领域状态更新与待执行副作用入队在同一事务内原子完成。
3. **“祈使命令（Commands）”与“过去式事实（Facts）”分离**：请求改变状态的方法使用祈使句（如 `receive`、`decide`、`attach`、`stopTicket`、`retryTicket`），违背领域不变量时抛 `DomainError(code)`；外部适配器汇报已发生结果的方法使用过去式（如 `candidateDelivered`、`assignmentStarted`、`inputsDelivered`、`inputsRead`、`turnEnded`、`deliveryFailed`、`assignmentInterrupted`）。
4. **内部单向无环依赖**：`Engine` 协调 5 个内部 `EnginePart`，依赖方向严格单向无环：

```mermaid
flowchart LR
  Engine["Engine (唯一事务门面)"] --> Intake & Evals & Assignments & Tickets & Replies
  Intake["Intake<br/>(幂等入库 · 订阅扇出 · 进Eval队列)"] --> Tickets
  Evals["Evals<br/>(线程单飞评估 · 决议 · handback退回)"] --> Tickets & Replies
  Assignments["Assignments<br/>(派工生命周期 · Input已读追踪 · Report处理)"] --> Tickets & Replies
  Tickets["Tickets<br/>(工单创建/唤醒/挂单/停止/重试 · 订阅管理)"] --> Replies
  Replies["Replies<br/>(回复规则校验 · Outbox幂等入队/撤回)"]
```

#### `src/core/` 模块拆分清单

```text
src/core/
├── ids.ts            # 确定性内容寻址 ID 生成器 key(...parts)
├── errors.ts         # DomainError 与固定错误码枚举（如 handedBackHere, ticketStopped）
├── reasons.ts        # 结构化决策/过滤原因码 Reason
├── model.ts          # 全部纯数据类型与不变量谓词（followupOwners, liveTicket, waitsForPerson 等）
├── stage.ts          # ticketStage() 阶段优先级推导与 canRetry() 判定
├── ports.ts          # 6 个外部端口接口与 DomainEvents 定义
├── part.ts           # EnginePart 基类（共享事务内读取辅助方法）
├── intake.ts         # Intake：去重、过滤、Thread 关联、订阅扇出与进 Eval 队列
├── evals.ts          # Evals：评估批次生命周期、超时重排、direct_reply/accept/observe 决议、handback
├── tickets.ts        # Tickets：创建、绑定外部线程、attach 挂单、唤醒、停止、重试、退订
├── assignments.ts    # Assignments：派工状态流转、Input 送达/已读标记、WorkerReport 处理、中断恢复
├── replies.ts        # Replies：direct_reply / ack / attention / result / proactive 回复校验与 Outbox 入队
├── engine.ts         # Engine 唯一门面与分角色窄接口导出（EngineForSources/Main/Executor/Cli）
└── memory-repo.ts    # 纯内存带事务回滚模拟的 Repositories 实现（供 vitest 高速测试）
```

#### 四大持久化聚合根与核心规则

1. **身份与信任边界（Owner-Only Authority）**
   - SQLite `Policy` 明确记录主人身份标识（如飞书 `ownerOpenId`；`local` 通道天然为 `isOwner = true`）。
   - `Trigger` 区分 `isOwner: boolean`：**只有 `isOwner === true` 的消息才具备 `explicit` 委托权、已订阅工单直投/唤醒权以及卡片交互控制权**。若未来配置观察某个飞书群聊，群内其他成员的消息一律标记 `isOwner = false`，仅可作为被动上下文（`context`）或按明确启用的 `Policy` 规则进入候选观察，绝不能直接驱动或唤醒 `Executor`。

2. **`Source`（事件源注册表，`src/store/` SQLite 唯一真值）**
   - 字段：`id`（如 `local`、`feishu`、`cron`、`github-releases`）、`title`、`kind`（`'daemon' | 'interval' | 'cron' | 'passive'`）、`command`（命令数组）、`cwd`、`schedule`（`intervalMs` 或 Cron 表达式，支持可选 `catchUpWindowMs`）、`mode`（`'auto' | 'observe'`）、`config`（JSON）、`enabled`、`cursor`（JSON，由探针自行读写游标）、`health`（最近心跳、连续失败次数、最后错误）。
   - 保护机制：连续失败超阈值（默认 5 次）进入指数退避并标记 `failing`，可通过系统健康事件提醒主人。

3. **聚合 ① & ②：`Trigger`、`TriggerDisposition` 与 `Thread`**
   - `Trigger`：不可变事件 `{ id, source, threads: ThreadRef[], actor, isOwner, strength: 'explicit' | 'inferred', at, text, channel?, meta }`。以 `key(source, externalId)` 强制幂等，重复上报直接返回 `duplicate`。
   - `TriggerDisposition`：记录去向（`filtered`、`evalId`、`decisionId`、`fanout`、`context`、`handbacks`、`acked`）。通过纯函数 `followupOwners(trigger, repo)` 保证：只要一条 `isOwner === true` 的追问命中活跃（或可自动唤醒）工单的自有订阅线程且未被 `handback`，它就归该 `Executor` 裁决，**绝不会同时进入 `Main` 的 `Eval` 造成重复建单**。
   - `Thread`：持有 `subscriptions: ticketId[]`、`context: ticketId[]`、`pending: triggerId[]` 与 `evaluating?: Evaluation`。**单线程互斥不变量**：同一 `Thread` 同一时刻最多有 1 个在途 `Evaluation`，期间新来的同线程 `Trigger` 进入 `pending` 等下一批合并评估；超时未决最多重排 2 次后记为 `unavailable`，`paused` 暂停期间截止时间自动顺延。

4. **聚合 ③：`Decision`、`Policy` 与 `Versions`（多版本策略与观察模式）**
   - **`Decision`**：记录评估决议（`kind: 'direct_reply' | 'accept' | 'would_accept' | 'stop' | 'ignore' | 'unavailable'`）、匹配的主动规则 ID（`matchedRules`）、理由码（`Reason[]`）与派生 `ticketId`。相比 `dsh-superagent` 新增 `'direct_reply'` 路径，允许 `Main` 秒回日常问答并原子结清本轮 `Eval`。
   - **彻底消除双真值源**：主动服务规则、免打扰时段（`quietHours`）、通知偏好、`Main/Executor` 默认 Driver/模型与并发上限等结构化策略**全部存放在 SQLite `Policy` 中**（不在磁盘放 `PROACTIVE_PREFERENCES.md`），每次渲染 Prompt 时从最新快照动态注入。
   - **多版本快照（`Versions`）**：对 `Policy` 或 `Source` 定义的每次修改均生成递增 `revision` 快照，支持 `famlr policy rollback <rev>` 一键回退。
   - **按源/按规则 `auto | observe` 干跑拦截（_[Builder's Call]_）**：主人明确要求创建的源默认 `auto`；当触发来自 `observe` 模式的源或规则时，内核同时在 `Evals` 与 `Replies` 层拦截 `accept` 建单（记为 `would_accept`）和主动 `proactive` 回复（记为 `would_reply`），不真正拉起 `Executor` 或发飞书消息。全局 `paused: boolean` 开启时，正常收事件入库但暂停一切新派工、输入投递与外发。

5. **聚合 ④：`Ticket`、`Subscription`、`Assignment` 与 `TicketInput`**
   - **`Ticket` 聚合结构**：持有 `id`、`slug`、`title`、`scope`、`origin`、`channels`、`follows`（绑定的外部生命周期线程，如 PR，未全部关闭前 `ready` 报告使工单停在 `person/review`）、`inputs: TicketInput[]`、`undelivered: string[]`、`assignments: Assignment[]`、`attention`、`delivery` 与 `ended`。
   - **输入送达与已读双阶段追踪（`deliveredAt` vs `readAt`）**：`TicketInput` 区分“送进终端（`deliveredAt`）”和“被 Agent 回合真正消费（`readAt`）”。若回合中断或重启时某条输入尚未标记 `readAt`，新 `Assignment` 会自动重投该输入；若工单结单时仍有未读且未应答的主人追问，`Engine` 自动将其退回 `Eval` 交给 `Main`，确保主人的话绝不丢失。
   - **入站分流与双向容错（`attach` / `handback`）**：
     - 命中订阅的主人消息直投 `Executor`（已 `ended` 且非主人 `stopped` 的工单自动在原目录与原会话上 `resume`），仅向 `Main` 发只读 `follow_up` 知会（仅当主人说“停掉”时 `Main` 介入 `stop`）。
     - 未命中订阅的消息进 `Main`：秒级对话走 `direct_reply`；实质工作走 `accept`；忘点话题回复的补充走 `attach`；`Executor` 收到越界追问调 `handback` 退回 `Main`（且禁止再次挂回原单）。
   - **纯函数阶段推导 `ticketStage(ticket)`（`stage.ts`）**：按固定优先级实时计算：`ended` → `person/delivery` → `person/answer`（有 `attention`）→ `person/review` → `person/blocked|failed` → `working/queued` → `idle`（`waiting` 等待未来事件）→ `working`。
   - **对外回复统一收口**：`Executor` 仅提交内部 `famlr_report`（`progress | waiting | attention | ready | blocked | failed | dropped`）。普通 `progress` 静默落库；`dropped` 静默结单；仅 `attention`、`ready` 或需介入的 `blocked/failed` 唤醒 `Main` 统一组织语言调 `famlr_reply` 交付。

6. **六个外部端口契约（`src/core/ports.ts`）与持久化 `Effects / Outbox`**
   - `src/core` 仅通过 6 个窄端口与外层解耦：`Repositories`（同步原子读写）、`PolicyView`（只读策略判定）、`AssessorPort`（排入 `Main` 评估队列）、`ExecutorPort`（排入工单启动/投递/停止队列）、`OutboxPort`（幂等入队/撤回待发消息与卡片）、`DomainEventSink`（发射领域事件供外层组装 `Notices`）。
   - `Outbox` 持有稳定 `idempotencyKey`，同一 `Ticket` 发往同一会话的消息严格保序，单渠道故障指数退避重试，绝不因通知暂未发出而重跑已完成的工单。

---

### 4.2 感知与触达层：本地总线协议与三个内置 `Source`（`src/bus/` & `src/sources/`）

所有连接器均作为受 `SourceSupervisor` 管理的外部进程，通过 `FAMLR_SOCKET` 与内核通信：

- `POST /v1/triggers`：幂等提交 `Trigger`。
- `GET / PUT /v1/sources/:id/cursor`：读写自身持久化游标与健康状态。
- `POST /v1/outbox/claim` & `POST /v1/outbox/:id/settle`：按渠道认领待发消息/交互卡片并回填结果（`sent` / `retry` / `gone`）。

随仓内置的 3 个基础 `Source` 实现：

1. **`local`（本地 CLI 通道）**：支撑 `famlr send "<text>" [--wait]` 与自动化端到端测试，零外部网络凭证即可完整跑通主从路由与工单闭环。
2. **`feishu`（飞书长连接与卡片通道）**：
   - **实时入站**：启动 `lark-cli event consume im.message.receive_v1 --as bot` 与 `lark-cli event consume card.action.trigger --as bot`（传入持续打开的 stdin 防意外 EOF，等待 stderr `[event] ready` 标记，停机使用优雅 `SIGTERM` 严禁 `kill -9`）。校验发送者/点击者是否为 `ownerOpenId`。
   - **断线重启补拉（_[Builder's Call]_）**：启动或重连后，在具备历史读取权限时对最近活跃会话与活跃订阅线程做一次基于游标的轻量增量补拉（24 小时窗口内，靠 `Trigger` 幂等键自动去重）；若飞书应用未开通可选的历史读取 scope，仅在 `sources` 健康状态记录提示，不影响实时长连接收发。
   - **出站投递**：消费 `feishu` 渠道 `Outbox`，调用 `lark-cli im +messages-reply --message-id <target> --markdown <text> --reply-in-thread --idempotency-key <id>` 发送话题回复，或发送/原地更新（`messages.patch`）飞书交互卡片（遵循 `lark-im` 卡片构建规范）。
3. **`cron`（排期、延时与心跳通道）**：
   - 管理一次性触发点（`at`，用于约定提醒或 `defer` 延后重现）、标准 Cron 任务（默认内置每晚 `02:00` 静默记忆归档任务）与周期 `Heartbeat`。
   - **停机错峰补偿（_[Builder's Call]_）**：持久化记录每项排期的 `lastTriggeredAt`；若开发机休眠或守护进程停机跨越了触发点，重启后对仍在 `catchUpWindowMs` 有效期内的任务合并补发**最多一次**（如错过的 `at` 提醒和当日记忆归档自动补跑一次，过期的早报不连发多份）。

---

### 4.3 智能执行面：`TerminalHost` × `AgentDriver` × `CallbackBridge`（`src/agent/` & `src/mcp/`）

#### 1) `TerminalHost`（v0.1 默认实现：`HerdrHost`）

- 独占命名会话 `herdr --session famlr`，不干扰用户日常手工终端；支持 `famlr attach [main|<ticket-id>]` 一键切入现场。
- **Pane 分配与回收**：
  - `main` 常驻独立 Pane（Agent 名 `famlr-main`，`cwd = ~/.famlr/wiki`）。
  - 活跃 `Ticket` 受并发槽位控制（_[Builder's Call]_：默认 `maxWorkers = 3`，外加 `1` 个专供主人追问唤醒的优先槽位），每个运行中工单分配独立 Pane（Agent 名 `worker-<shortId>`，`cwd = ~/.famlr/work/<ticket-id>-<slug>`，支持配置可选的 `git worktree` 准备脚本），并通过 `herdr pane report-metadata` 实时刷新工单标题与阶段标签。
  - 进入 `waiting_for_trigger` 或 `ended` 的空闲工单自动释放 Pane 回收内存，SQLite 保留其 `agentSessionId`；后续收到新事件时拉起新 Pane 并以 `--resume` 无损续接原对话。
- **非阻塞安全输入与状态双保险**：通过 `herdr --session famlr agent prompt <name> "<envelope>"` 投递结构化事件卡片；若目标 Agent 正处于 `working`，输入留在 SQLite 待发队列中，待当前 Turn 结束后合并送达；若检测到 `blocked`（如意外卡在交互确认），立即通过 `Outbox` 告警并附 `famlr attach` 指引。

#### 2) `AgentDriver`（首批支持 `ClaudeDriver` 与 `CodexDriver`）

支持在 `Policy` 中配置全局默认及按角色/按工单选用 `claude` 或 `codex`：

- **`ClaudeDriver`**：启动 `claude --session-id <uuid> --mcp-config <mcp.json> --append-system-prompt-file <prompt.md> --settings <hooks.json> --dangerously-skip-permissions`（恢复时改用 `--resume <uuid>`）；在 `hooks.json` 中注册 `Stop` 与 `Notification` Hook 回调 `famlr internal hook-event`，毫秒级通知守护进程回合结束以推进下一批排队输入。
- **`CodexDriver`**：启动 `codex`（恢复时 `codex resume <session-id>`），注入 `mcp_servers.famlr`、全自主执行策略与 `notify` Turn 结束回调脚本，确保与 `ClaudeDriver` 具备对等的非阻塞闭环。

#### 3) `CallbackBridge`（极窄内核 MCP 服务 `famlr-mcp`）

仅暴露 **7 个 `famlr_*` 控制面原语**（通过 Pane 环境变量 `FAMLR_SOCKET`、`FAMLR_ROLE`、`FAMLR_TICKET_ID` 自动绑定身份），绝不把业务 API 塞进 MCP：

1. `famlr_route`：批量决策待评候选 `Trigger`（`accept` 建单 / `attach` 挂单 / `stop` 停单 / `ignore` 忽略）。
2. `famlr_reply`：向 `Outbox` 提交文本回复或飞书交互卡片（`purpose: 'direct_reply' | 'attention' | 'result' | 'proactive'`）。
3. `famlr_ack`：`Executor` 接手实质追问前发送一句简短具体确认（按 `triggerId` 幂等去重）。
4. `famlr_report`：`Executor` 提交结构化进展或终态报告（`progress | waiting | attention | ready | blocked | failed | dropped`）。
5. `famlr_subscription`：管理工单关联线程订阅（`subscribe | unsubscribe | handback`）。
6. `famlr_query`：分页查询 `tickets`、`triggers`、`threads`、`sources`、`policy`、`outbox`、`versions` 详情。
7. `famlr_configure`：创建/更新/启停 `Source`（含新增 `cron` 排期）或更新 `Policy` 配置（自动生成新 `Versions` 快照）。

所有业务侧动作（调用本机 `lark-cli` 操作飞书文档/日历/多维表格/任务、`gh` 操作 GitHub、多源抓取与渲染）统一遵循 **`SKILL.md` 按需读取 + 原生 TS/Python 脚本并发编排（PTC）**，稳定流程沉淀至 `~/.famlr/workflows/`。

---

### 4.4 个人知识库与静默自维护工单（Personal Wiki）

- **常驻轻注入**：每次组装 `Main` 系统提示词时注入 `IDENTITY.md`、`USER.md` 与精选导航 `MEMORY.md`（以及从 SQLite 渲染的当前 `Policy` 摘要）。
- **按需检索与溯源**：详细项目背景、人物与主题笔记保存在 `~/.famlr/wiki/wiki/**` 与 `memory/YYYY-MM-DD.md`，由 `Claude Code / Codex` 直接使用 `ripgrep` 检索；条目附带 `[explicit | source: <trigger_id>]` 或 `[inferred | source: <trigger_id>]` 标记以便溯源纠偏。
- **静默归档工单**：`cron` 默认每晚触发一次静默 `Memory Upkeep Ticket`，提炼当日新增对话与完结工单写入 `memory/` 与 `wiki/`，并自动执行 `git commit` 留痕。

---

## 5. CLI 管理面与 v0.1 端到端验收场景

### 5.1 `famlr` CLI 命令集

- `famlr init`：初始化 `~/.famlr`、SQLite 库与 Git 化 `wiki/`，探测本机 `herdr`、`claude`、`codex`、`lark-cli` 并生成初始配置。
- `famlr daemon start | stop | restart | status`：守护进程生命周期管理与全局健康概览。
- `famlr send "<message>" [--wait]`：通过 `local` 连接器直接对话调试。
- `famlr tickets [list | show <id> | stop <id> | retry <id>]`：查看与干预工单。
- `famlr sources [list | show <id> | logs <id> | enable <id> | disable <id>]`：查看与管理内置及自编监控源。
- `famlr policy [show | pause | resume | history | rollback <rev>]`：急停/恢复系统、查看与回滚版本。
- `famlr attach [main | <ticket-id>]`：一键进入对应 Agent 的 `Herdr` 终端现场。

### 5.2 v0.1 四个端到端验收场景

1. **秒级对话、飞书联动与记忆沉淀**：通过 `famlr send` 及飞书私聊交代个人偏好与查询飞书日程/云文档，`Main` 秒级调用 `lark-cli` 回答并将偏好写入 `wiki/`。
2. **后台工程委派与并行追问**：交代代码分析/修改任务，`Main` 建 `Ticket` 拉起独立 `Herdr` Pane 中的 `Executor`；执行期间主会话可继续聊其他话题，在原工单消息话题下追问直达 `Executor`，完成后由 `Main` 汇总交付。
3. **Agent 自编写监控 `Source` 闭环**：用自然语言让 `famlr` 编写一个 GitHub Release 监控或定时简报探针，`Executor` 在 `~/.famlr/sources/` 写出脚本、试跑验证并通过 `famlr_configure` 注册上线，触发后自动流转推送结果。
4. **重启恢复与现场接管**：运行中途可随时 `famlr attach` 进入 `Herdr` 查看实时 TUI；重启 `famlr daemon` 后，活跃会话、订阅关系与待投递 `Outbox` 消息不丢单、不重复执行。

---

## 6. 工程默认决策清单（Builder's Calls Summary）

以下细节在架构边界内采用了工程默认取值（审阅时如需调整任一项可直接指出）：

1. **单包 TypeScript 工程**：使用 Node 24 ESM + 内置 `node:sqlite` + `zod` + `vitest`，零 C++ 原生编译依赖，不拆多包 Monorepo。
2. **本人唯一控制权（`isOwner`）**：初版仅 `ownerOpenId`（及本地 `local` CLI）拥有发起明确指令、线程直投唤醒 `Executor` 和点击交互卡片的权限。
3. **消除 `PROACTIVE_PREFERENCES.md` 双真值**：打扰偏好、静默时段与主动规则统一存入 SQLite `Policy`，避免与磁盘文件产生同步冲突；`observe | auto` 支持按单个 `Source` / 单条规则独立设置（主人主动要求新建的源默认 `auto`）。
4. **断线重启补偿策略**：`feishu` 启动时在权限允许下做 24 小时窗口增量历史补拉（幂等去重）；`cron` 对停机错过的任务在 `catchUpWindowMs` 窗口内最多合并补跑一次。
5. **并发槽位与空闲回收**：默认 `maxWorkers = 3`（另留 `1` 个主人追问优先唤醒槽位）；工单进入等待事件或结单后自动关闭空闲 `Herdr` Pane，保留 `agentSessionId` 供下次 `--resume` 唤醒。
