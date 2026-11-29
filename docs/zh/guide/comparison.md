# 竞品与生态对比

当前的 AI Agent 工具生态大致跨越三个分层：**Agent 原生终端复用器**、**多 Agent 编码编排 IDE** 以及 **Always-on 个人智能体**。将 **`famlr`** 与 **Herdr**、**Orca**、**Muse** 放在同一坐标系下对比，可以更清晰地看清各自的定位与边界。

---

## 生态分层与定位

```mermaid
flowchart TB
  subgraph L3["Always-on 个人智能体层（IM 入口 · 长期记忆 · 主动服务）"]
    Muse["Muse (Meta)\n云端 Secure VM · 消费级随身幕僚"]
    Famlr["famlr\nBYOC 本地自托管 · 飞书/Web · 个人研发与日常编排"]
  end

  subgraph L2["多 Agent 编码编排 IDE 层（Worktree · 任务 DAG · 可视化）"]
    Orca["Orca (stablyai/orca)\n桌面/移动端多 Agent 编码 IDE 舰队"]
  end

  subgraph L1["Agent 原生终端复用层（PTY · 状态感知 · 持久化会话）"]
    Herdr["Herdr (herdrdev/herdr)\nRust 终端复用器 · Socket API"]
  end

  Famlr -. "默认底层终端宿主（上下游互补）" .-> Herdr
```

- **Herdr（`herdrdev/herdr`）** — Agent 原生的 Rust 终端复用器（AI 时代的 `tmux` 替代品）。`famlr` 默认将 `Herdr` 作为底层 `TerminalHost` 宿主来使用，两者是**上下游互补关系**。
- **Orca（`stablyai/orca`、`orcatui`）** — 面向多 Agent 并行编码的桌面/移动端 IDE 舰队编排器，主打分屏终端、Git Worktree 隔离与任务依赖 DAG。
- **Muse（Meta Muse）** — 云端托管的 Always-on 个人智能体，运行在远程 **Muse Secure VM** 中，通过 WhatsApp 与原生 App 提供全托管个人生活幕僚体验。
- **`famlr`** — 单用户自托管（**BYOC**）的 Always-on 个人 Agent 与任务编排器，处在 **Orca（复用本地编码 CLI）** 与 **Muse（常驻主动服务 + IM 随身交互 + 长期记忆）** 的交汇点。

---

## 核心维度全景对比

| 对比维度             | `famlr`                                                                            | `Herdr`                                                 | `Orca`（`stablyai/orca`）                            | `Muse`（Meta）                                     |
| :------------------- | :--------------------------------------------------------------------------------- | :------------------------------------------------------ | :--------------------------------------------------- | :------------------------------------------------- |
| **核心定位**         | 自托管 Always-on 个人 Agent 与任务编排器                                           | Agent 原生终端复用器（基础设施层）                      | 多 Agent 并行编码 IDE / 舰队编排                     | 云端 Always-on 消费级个人总管                      |
| **部署模式与隐私**   | **100% 本地自托管（BYOC）**，代码/SQLite/记忆留在宿主机                            | 本地 Rust 二进制，无云端依赖                            | 本地桌面客户端 + 移动配套 App，复用自有订阅          | **云端托管（Muse Secure VM）**，隐私边界依赖云厂商 |
| **底层 Agent 复用**  | 复用 `claude`、`codex`、`agy`、`traex`、`pi`、`dsh`（按单动态选 Driver）           | 运行任意终端 CLI 窗格                                   | 支持 35+ 编码 CLI 并行编排                           | 绑定 Meta 自研 **Muse Spark** 模型与工具栈         |
| **状态感知与回调**   | **确定性 SQLite WAL + `famlr-mcp` 结构化回调 + Hooks**                             | Socket API 读取窗格输出推断 `working/blocked/idle/done` | 内置 PTY 管理 + Worktree + 任务 DAG 调度             | 云端原生 Agent Runtime + 浏览器/App 沙箱           |
| **主要交互入口**     | **飞书（私聊/群聊/交互卡片）** + **本地 Web/移动端控制台** + CLI                   | 终端 TUI + CLI / Socket API                             | 桌面 GUI（Electron）+ 移动端配套 App（或 `orcatui`） | WhatsApp + iOS / Android / Mac 原生 App            |
| **并发与上下文模型** | **前台 `famlr-main` 常驻直聊 + 后台 `worker-<id>` 独立工作区**，互不阻塞           | 多窗格/多 Worktree 手动或脚本调度                       | 多 Worktree 并行 + 任务依赖 DAG + 内联 Diff          | 云端后台长时任务队列 + 多应用异步执行              |
| **长期记忆与主动性** | **Git 化 Personal Wiki** + 30 分钟主动心跳 + 0-token 探针 + Telemetry 看门狗       | 无内置长期记忆与主动心跳                                | 偏项目级/任务级，无个人长期 Wiki 与心跳巡检          | 强个人偏好记忆、目标追踪与主动日程/生活推进        |
| **安全与审批治理**   | `ownerOpenId` 强校验、群聊准入矩阵、卡片审批、`sourceCrudApproval`、Web 终端只读锁 | 本地终端权限模型                                        | 本地工作区与分支隔离                                 | 高危动作（发邮件/付款）弹窗人工确认                |
| **扩展性**           | 双层配置 + ESM 插件（Source/Prompt/WebPanel）+ 自编程探针                          | CLI / Socket API 供上层 Agent 调用                      | 丰富 Agent 适配器 + 浏览器设计模式                   | 依赖官方生态合作与平台工具构建                     |

---

## 逐一深度拆解

### `famlr` vs Herdr（互补而非直接竞争）

- **Herdr 的优势**：Rust 原生实现、轻量极速、断连保持会话以及窗格级 Agent 状态探测，非常适合重度终端用户管理本地多窗格。
- **`famlr` 在其之上补齐的能力**：Herdr 只解决“终端如何托管与复用”，不包含 IM 渠道接入、事件去重队列、持久化 Outbox、Owner 审批卡片、Personal Wiki 或定时/遥测看门狗。`famlr` 将 `Herdr`（与 `tmux`）抽象为 `TerminalHost`，在其外层构建完整的控制面、记忆面与触达面。

### `famlr` vs Orca（`stablyai/orca`）

- **Orca 的优势**：在桌面端同时指挥 35+ 编码 CLI 的 IDE 体验非常完整，具备可视化任务 DAG、Git Worktree 自动化与内嵌浏览器设计模式。
- **`famlr` 的差异化优势**：
  - **真正的 IM-First 随身协同**：深度集成飞书（`OnIt`/`DONE` 表情、群聊 `@famlr` 准入矩阵、线程回复、仅限 Owner 的交互卡片），无需打开重型桌面 IDE 即可随时派单与审批。
  - **前台直聊 + 个人知识库**：简单问答与偏好更新由 `famlr-main` 秒级直答并写入 Git 化 Wiki，无需开新工作区；复杂多步任务才派发给后台 `worker`。
  - **确定性结构化回调**：通过 `famlr-mcp` + SQLite WAL 持久化队列完成状态流转，不依赖脆弱的终端屏幕文本解析。

### `famlr` vs Muse（Meta）

- **Muse 的优势**：零运维云端部署，天然面向大众消费级生活场景（邮件、日历、购物、出行），开箱即用。
- **`famlr` 的差异化优势**：
  - **数据主权与内网代码安全（BYOC）**：私有代码库、内网凭证、SQLite 状态与 Markdown 记忆 100% 留在你自己的机器上，不经过第三方云端 VM。
  - **无模型/厂商绑定**：自由混用 `claude`、`codex`、`agy`、`traex`、`pi`、`dsh`，并可按工单动态指定 Driver 与模型。
  - **透明可编程与可自迭代**：记忆是可读可回滚的 Git Markdown 文件，支持自定义 ESM 插件、0-token 探针脚本以及带回滚保护的闭环自迭代。

---

## 什么时候选择 `famlr`？

如果你希望拥有一个 **7×24 在线的个人研发与事务编排助手**，且看重以下三点，**`famlr`** 是最契合的选择：

1. **数据主权（BYOC）**：所有代码、密钥与个人记忆完全留在本地宿主机。
2. **复用最强 CLI**：直接驱动你本机已有的顶级编码 CLI，不被单一模型绑定。
3. **随时随地可控**：在 **飞书** 与 **移动端 Web 控制台** 之间无缝切换，前台随聊随记、后台多工单隔离并发执行。
