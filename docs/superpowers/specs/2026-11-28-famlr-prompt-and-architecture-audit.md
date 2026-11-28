# Famlr Prompt 注入、架构边界与技术债审计报告

> 审计范围：`/data00/home/hehanlin.lq/code/famlr` 当前 `master`（`e277e84`，`src/` 共 46 个文件、15,882 行代码；含 `prompts/`、`skills/`）。
> 审计方式：基于只读源码与 Prompt 静态审计（未修改任何产品源码或测试文件）。

---

## 1. 执行摘要（Executive Summary）

本次审计针对任务清单中的 **第 2 项（Prompt 与上下文注入梳理）** 与 **第 5 项（架构边界与技术债评估）**，共识别出 5 类最高优先级问题：

1. **P0 运行时功能缺陷与静默丢消息风险**：
   - `cron` 源退出码错误（`src/sources/cron.ts:550` 返回触发数而非 `0`），每次触发都会被 `SourceSupervisor` 误判为失败并进入退避重试；
   - `feishu` 启动回补（`src/sources/feishu.ts:1928,1276-1296`）阻塞 WS 长连接与 Outbox 轮询，且未读取 `lastBackfillAt`；Topic 轮询（`1638-1650`）每 15s 全量扫群历史；
   - `dead` effects（`src/store/effects.ts:103-106`）与 `failed` outbox（`src/store/outbox.ts:198-205`）静默丢弃派发与回复；`blockedAlertChannel` 在 `src/daemon/daemon.ts:292-313` 未接线导致 `famlr-main` 阻塞告警丢失。
2. **自主运行 Worker → Daemon RCE 信任边界漏洞（高危）**：
   - `src/mcp/tools.ts:309-319` 对 `main` 与 `executor` 暴露完全相同的 8 个 MCP 工具（仅用 `role` 填充 `defaultActor`），且 `famlr_reply` / `famlr_ack` / `famlr_report` / `famlr_subscription` 允许传任意 `ticketId` 跨工单越权操作；
   - `executor` 以全自动无确认模式运行（`--dangerously-skip-permissions` / `--dangerously-bypass-approvals-and-sandbox`，`src/agent/driver.ts:236,276,414`）并继承 `FAMLR_SOCKET`，而 `BusServer.listen()`（`src/bus/server.ts:709-737`）未做角色鉴权也未设置 `0o600` 权限，`handleRpcPolicyAction`（`L481-492`）在省略 `actor` 时直接跳过校验——受 Prompt 注入的 Worker 可直接通过 `famlr_configure` → `SourceSupervisor.spawnChild`（`/bin/sh -c`，`src/supervisor/supervisor.ts:268`）或 `cron.probeCommand`（`sh -c`，`src/sources/cron.ts:301`）实现 Daemon 权限命令执行。
3. **飞书与具体渠道实现泄漏至 4 个核心层**：
   - 飞书特有字段（`otherChats`、`lark-cli` 命令、`chatId`/`messageId`/`parentId`/`feishuThreadId`、`fileKey`/`resourceType`、`ownerOpenId`、`feishuScope`）直接硬编码在 `prompts/main.md`、`prompts/executor.md`、`src/agent/prompt-composer.ts`、`src/core/model.ts`、`src/store/policy.ts` 与 `skills/famlr-self-programming/SKILL.md` 中，破坏了「Kernel 与 Source Adapter 解耦」的架构边界。
4. **v0.5 新能力在 Prompt 中缺失，且存在陈旧/矛盾路径**：
   - `famlr_goal`、`[Goal Auto-Paused]`、`[Worker Report]` 处理规范、`silent: true` / `silentUpkeep` 在 `main.md` / `executor.md` / `DEFAULT_MEMORY_UPKEEP_PROMPT` 中完全缺失或未文档化；
   - `workflowsDir` 为死路径却持续注入上下文；`wiki/wiki/goals/` 双层嵌套与 `main.md:11` 写的 `wiki/MEMORY.md`（实际在 `MEMORY.md`）互相矛盾；`skills/famlr-self-programming/SKILL.md` 未被任何运行时读取或注入。
5. **上帝模块与跨层反向依赖**：
   - `src/sources/feishu.ts`（2,155 行）与 `src/agent/session-manager.ts`（1,059 行）占全库近 20% 代码量；`sources -> daemon`（`cron.ts:11 -> attachments-retention.ts`）、`bus -> agent`（`server.ts -> driver.ts`）存在层依赖倒置；`store/policy.ts`（764 行）混杂持久化与策略裁决引擎；基础工具函数（`resolveExecutable`、`FAMLR_HOME` 解析、`isProcessAlive`、`sleep`）在 2～6 处重复实现。

---

## 2. Prompt 与上下文注入审计（Item 2）

### 2.1 当前注入全景图（Injection Map）

#### 驱动层注入机制（`src/agent/driver.ts`）

`writeCommonRuntimeFiles`（`src/agent/driver.ts:136-164`）向 `<runtimeDir>/<agentName>/` 写入 `mcp.json`、`prompt.md`、`hooks.json`，并注入环境变量 `FAMLR_SOCKET`、`FAMLR_ROLE`、`FAMLR_HOME?`、`FAMLR_TICKET_ID?`：

- `ClaudeDriver`（`driver.ts:234-235`）：`--append-system-prompt-file <promptPath>`
- `CodexDriver`（`driver.ts:288`）：`-c model_instructions_file="<promptPath>"`
- `AgyDriver`（`driver.ts:320-333,402-409`）：写入 `<cwd>/.agents/plugins/famlr/rules/AGENTS.md` 并传入 `--settings <runtimeDir>/agy-settings.json`
- **MCP 工具集（`src/mcp/tools.ts:309-319`, `src/mcp/bin.ts:11-15`）**：全部 8 个工具（`famlr_route`, `famlr_reply`, `famlr_ack`, `famlr_report`, `famlr_subscription`, `famlr_query`, `famlr_configure`, `famlr_goal`）对 `main` 与 `executor` 无差别注入。

#### `famlr-main`（`cwd = wikiDir`，`src/agent/session-manager.ts:543-559`）

- **System Prompt（`composeMainPrompt`，`src/agent/prompt-composer.ts:245-261`）**：
  1. Base：`prompts/main.md`（兜底 `DEFAULT_MAIN_FALLBACK`，`prompt-composer.ts:231-234`）
  2. `## Workspace Paths`（`L221-229`）：`wikiDir`、`sourcesDir`、`workflowsDir`
  3. Wiki 身份信息（`L179-192`）：`## Identity`（`IDENTITY.md`）、`## Owner`（`USER.md` / `DEFAULT_USER_MD`，`init.ts:59-69`）、`## Memory`（`MEMORY.md`）
  4. `## Wiki Index`（`L159-177`）：`<wikiDir>/wiki/{projects,topics,goals}/*.md` 的 slug 列表
  5. `## Policy & Proactive Rules`（`L112-134`）：`PolicyConfig` 字段、`sourcePolicies`、`feishuScope`/`feishuChats`、`rules`、`### Available Executor Drivers`（`L87-110`）
- **Per-turn 信封与通知（`session-manager.ts:769` 使用 `\n\n---\n\n` 合并排队投递）**：
  - `[FAMLR CANDIDATE]`（`formatCandidateEnvelope`，`prompt-composer.ts:365-391`）：`evalId`、`threadKey`、`mode`、`deadlineAt`、`triggerIds`、`availableDrivers`、`triggers:`（含内联 `attachment ...` 行）
  - `[Worker Report]`（`src/daemon/notices.ts:14-55`，`daemon.ts:351-354,542-547`）：在 `attention`、`ready`、`blocked`、`failed`、`dropped` 且 `report.silent !== true` 时投递
  - `[Goal Auto-Paused]`（`notices.ts:67-72`）：同一 Goal 连续 3 次 ticket 失败时投递

#### `worker-<ticketId>`（`cwd = <home>/work/<id>-<slug>`，`src/agent/session-manager.ts:582-604`）

- **System Prompt（`composeExecutorPrompt`，`src/agent/prompt-composer.ts:267-286`）**：
  1. Base：`prompts/executor.md`（兜底 `DEFAULT_EXECUTOR_FALLBACK`，`L236-239`）
  2. `## Assigned Ticket`（`L278-284`）：`ticketId`、`slug`、`title`、`scope`
  3. `## Workspace Paths`（`L221-229`）、Wiki 身份信息（`L179-192`）、`## Wiki Index`（`L159-177`）
  4. `## Policy & Proactive Rules`（`L112-134`，仅省略 `Available Executor Drivers`）
- **Per-turn 信封（`formatWorkerEnvelope`，`prompt-composer.ts:414-451`）**：
  - `[FAMLR WORKER INPUTS]`：`ticketId`、`assignmentId`、`title`、`scope`、可选 `recoveryNote`（`session-manager.ts:374`）、`[Context Metadata]`（`L393-409`）、`attachments:`（`L434-440`）、`inputs:`（`kind`、`isOwner`、`at`、`text` — 含 cron `job.prompt`、`DEFAULT_MEMORY_UPKEEP_PROMPT`、`[Probe output]` 来自 `cron.ts:128,401`）

---

### 2.2 渠道 / 飞书泄漏清单（Channel & Source Leakage）

| 位置                                              | 泄漏内容                                                                                                                                                                                                   | 问题评估                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `prompts/main.md:21`                              | 群聊策略直接写死飞书配置键 `otherChats`                                                                                                                                                                    | 非飞书渠道无此字段，主 Agent 理解策略模型会产生歧义                      |
| `prompts/main.md:29-43`                           | 整段 `## On-Demand Context Fetching (Feishu / Lark)` 硬编码 `lark-cli im +messages-mget / +threads-messages-list / +chat-messages-list`、`--as bot`、`feishuThreadId_or_rootId`、`chatId`、`missing_scope` | 将特定 IM Source 的 CLI 用法固化到通用 Kernel Prompt 中                  |
| `prompts/executor.md:22-36`                       | 与 `main.md` 相同的飞书 / `lark-cli` 拉上下文指令及 `chatId`/`messageId`/`parentId`/`feishuThreadId`                                                                                                       | 纯代码/Cron Worker 也会被注入大量飞书 CLI 指令，浪费上下文且误导工具选择 |
| `prompts/executor.md:56`                          | 硬编码 `gh pr create --draft`                                                                                                                                                                              | 假设所有仓库都托管在 GitHub 并使用 `gh` CLI                              |
| `src/agent/prompt-composer.ts:53-71,128`          | `renderFeishuScopeSummary` 硬编码判断 `s.id === 'feishu'`，向 Main 和所有 Worker 注入 `- feishuScope:` / `- feishuChats:`                                                                                  | Composer 直接耦合具体 source 插件的内部配置结构                          |
| `src/agent/prompt-composer.ts:342-343`            | `formatAttachmentLine` 在缺少 `localPath` 时硬编码生成 `lark-cli im +messages-resources-download --as bot ...`                                                                                             | 其他 source 的附件也会被拼出 `lark-cli` 下载命令                         |
| `src/agent/prompt-composer.ts:397`                | `renderContextMetadata` 白名单写死 `['chatId', 'messageId', 'parentId', 'feishuThreadId']`                                                                                                                 | 其他 source 传入的上下文 metadata 会被静默丢弃                           |
| `skills/famlr-self-programming/SKILL.md:3,62-118` | 混杂通用 Bus JSON 契约与 `## 2. Feishu Card Rules`、`## 3. Group Chat Policy & Feishu Scope`（`source-feishu`, `oc_team_chat`, `cli_ci_bot`）                                                              | 通用自编程 Skill 与飞书适配指南未拆分                                    |

---

### 2.3 缺失、陈旧与矛盾的指令

1. **`famlr_goal` 与 `[Goal Auto-Paused]` 在 Prompt 中完全缺席**：
   - `src/mcp/tools.ts:274-304` 与 `src/bus/server.ts:525-606` 已实现完整的 Goal 生命周期（`create/list/get/pause/resume/achieve/cancel` + `meta.goalId` 级联关停），但 `prompts/main.md`、`prompts/executor.md`、`SKILL.md` 均未提及 `famlr_goal`、如何关联 `meta.goalId` 或如何响应 `[Goal Auto-Paused]`。
2. **`silent: true` / `silentUpkeep` 未写入执行指令**：
   - `tools.ts:53,211`、`notices.ts:15,31` 与 `cron.ts:71-82`（`memory-upkeep` 默认 `silentUpkeep: true`）依赖 Worker 上报 `famlr_report({ state: 'ready', silent: true })` 来避免无意义唤醒 Main；但 `prompts/executor.md:9-14` 与 `DEFAULT_MEMORY_UPKEEP_PROMPT`（`src/store/migrations.ts:8-13`）均未说明何时应传 `silent: true`，导致实际运行仍可能频繁打扰 Main。
3. **`[Worker Report]` 与 `unavailable` 状态在 `main.md` 无指导**：
   - `prompts/main.md:7` 仅解释 `[FAMLR CANDIDATE]`，未教 Main 如何处理 `[Worker Report]`（`attention` / `ready` / `blocked` / `failed` / `dropped`，例如应使用 `famlr_reply` 而非 `famlr_route`）；`famlr_report` 的 `unavailable` 状态（`tools.ts:175`）也未在 Prompt 中说明。
4. **陈旧死路径 `workflowsDir`**：
   - `prompt-composer.ts:227` 注入 `- workflowsDir: <home>/workflows`，`init.ts:315` 创建该目录，但全库无任何代码读取或执行工作流，白白占用上下文并误导 Agent。
5. **Wiki 路径漂移与互相矛盾**：
   - `init.ts:306,82,89-92` 设定 `wikiDir = <home>/wiki`，子目录位于 `<wikiDir>/wiki/{projects,people,topics,goals}/`（磁盘实际为 `<home>/wiki/wiki/goals/`）；
   - `prompts/main.md:11` 写成 `wiki/MEMORY.md`，但相对于 `cwd = wikiDir`，实际文件在 `<wikiDir>/MEMORY.md`（`prompt-composer.ts:182`, `init.ts:82`）；
   - `prompts/executor.md:42` 仅列 `wiki/projects/` 与 `wiki/topics/`，遗漏 `wiki/goals/` 与 `wiki/people/`；
   - `DEFAULT_MEMORY_UPKEEP_PROMPT`（`migrations.ts:10-12`）未覆盖 `wiki/goals/` 与 `memory/` 每日日志（`init.ts:86`）；
   - `renderWikiIndex`（`prompt-composer.ts:159-177`）仅扫描 `projects/topics/goals`，忽略 `wiki/people/` 与 `wiki/preferences.md`（`init.ts:90,94`）。
6. **无差别暴露高危 MCP 工具给 Worker**：
   - `src/mcp/tools.ts:309-319` 向 `worker-<ticketId>` 暴露 `famlr_configure`、`famlr_route`、`famlr_goal`、`famlr_reply`（`role` 仅用于填充 `defaultActor`）。
7. **死文档与局部缺陷**：
   - `skills/famlr-self-programming/SKILL.md` 从未被注入、复制或引用；
   - `prompt-composer.ts:188` 将 `USER.md` 渲染在 `## Owner` 标题下却未标注文件名 `USER.md`，而 `main.md:12` 要求 Main 读取 `USER.md`；
   - `session-manager.ts:621-633` 的 `resolveTriggerMeta` 在合批多条输入时只保留**最后一条**的 `meta` 与 `attachments`；
   - `composeExecutorPrompt`（`prompt-composer.ts:277`）把面向 Main 准入与路由的 `PolicyConfig` 全量塞进 Worker System Prompt。

---

### 2.4 目标 Prompt 架构建议

1. **Kernel Prompt 与 Source Prompt Adapter 彻底分离**：
   - 从 `main.md`、`executor.md`、`prompt-composer.ts` 移除所有飞书/`lark-cli`/`otherChats`/`gh` 硬编码；
   - 引入 `SourcePromptContribution`（或 `sources/<id>/SKILL.md` + `renderPromptFragment(sources, policy)`），由已启用的 Source 自行贡献 scope 摘要、上下文拉取技能与通用 `trigger.meta.contextFields` / `attachment.downloadHint`。
2. **按角色裁剪 MCP 工具集（`src/mcp/tools.ts`）**：
   - `executor` 仅保留 `famlr_report`、`famlr_ack`、`famlr_subscription`（不含 `unsubscribe`）及按需受限工具，并强制锁定 `ticketId`；
   - `famlr_route`、`famlr_reply`、`famlr_configure`、`famlr_goal`、`famlr_query` 仅对 `main` / `cli` 开放。
3. **补全生命周期规范并统一 Wiki 路径**：
   - `main.md` 增加 `[Worker Report]` 处理、`famlr_goal` 与 `[Goal Auto-Paused]` 规范，明确 `USER.md` 对应关系；
   - `executor.md` 与 `DEFAULT_MEMORY_UPKEEP_PROMPT` 增加 `silent: true` 准则与 `wiki/goals/` 更新说明；
   - 移除 `workflowsDir` 注入与空目录创建，修正 `wiki/MEMORY.md` → `MEMORY.md`，精简 Worker 侧 `PolicyConfig` 注入（仅保留并发/工作区相关约束）。
4. **显式接线 Skills**：
   - 将 `skills/famlr-self-programming/SKILL.md` 拆分为通用 Bus 契约与独立 `feishu-adapter` Skill，并显式安装或注入路径到对应运行目录。

---

## 3. 架构与模块边界审计（Item 5A）

### 3.1 分层依赖违规与反向引用

| 违规类型                              | 具体位置                                                    | 问题描述                                                                                                                                                                 |
| ------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sources -> daemon` 反向引用          | `src/sources/cron.ts:11`                                    | 直接导入 `../daemon/attachments-retention.ts`（`daemon/daemon.ts:26` 再重导出），导致下层 Source 反向依赖 Daemon                                                         |
| `bus -> agent` 运行时耦合             | `src/bus/server.ts:2,23-27,313-335`                         | 传输层导入 `agent/driver.ts`（`asDriverKind`、`detectInstalledDrivers`、`resolveAvailableExecutorDrivers`）                                                              |
| `bus` 直接操作 Wiki 文件系统          | `src/bus/server.ts:525-546`                                 | `createGoalFromRpc` 内联调用 `ensureGoalWikiFile` 做 `fs` 写入与脚手架创建                                                                                               |
| `store` 承载领域裁决引擎              | `src/store/policy.ts`（764 行）                             | 混杂 Schema、合并逻辑、`buildPolicyView`、`evaluateGate`、`revalidateMandate` 裁决引擎，而非纯持久化层                                                                   |
| `store -> core` 运行时耦合            | `src/store/outbox.ts:3`                                     | `store` 层反向运行时导入 `core/` 的 `threadKey`                                                                                                                          |
| `store` 硬编码具体 Source             | `src/store/goals.ts:27-53`, `src/store/migrations.ts:35-65` | 直接硬编码 `'cron'` 配置结构 `cron.config.jobs`                                                                                                                          |
| `core` 硬编码 Feishu / 内置源         | `src/core/model.ts:49-58`, `src/core/intake.ts:22,55`       | `TriggerAttachment` 写死 `messageId`/`fileKey`/`resourceType`；`intake.ts` 写死 `trigger.source === 'local' \|\| trigger.source === 'cron'`                              |
| `store/policy.ts` 硬编码 Feishu Scope | `src/store/policy.ts:83,237-284,568,728-731`                | 嵌入 `ownerOpenId`、`resolveFeishuScope` / `resolveFeishuGroupScope`（`chatId`/`chats`/`allowedChats`/`otherChats`/`chatType === 'p2p'`）及 `'local' \| 'cron'` 信任判断 |
| `cli` 绕过 `store`/`bus` 边界         | `src/cli/trace.ts:6`, `src/bus/protocol.ts:2`               | `trace.ts` 直接打开 `DatabaseSync` 执行裸 SQL；`bus/protocol.ts` 直接依赖 `store/` 的 `SourceRecordSchema`                                                               |

---

### 3.2 安全与信任边界缺口（高危）

1. **`src/mcp/tools.ts` 零角色鉴权**：
   - `McpRole = 'main' | 'executor' | 'cli'`（`L11`）和 `options.role`（`L23`，由 `src/mcp/bin.ts:11` 与 `src/agent/driver.ts:125` 传入 `FAMLR_ROLE`）仅用于设置 `defaultActor`（`L312`）。`createMcpTools()`（`L309-319`）将 8 个工具全量暴露给 `executor`。
2. **跨工单越权（Cross-ticket Spoofing）**：
   - `famlr_reply`、`famlr_ack`、`famlr_report`、`famlr_subscription`（`src/mcp/tools.ts:141,194,206,233`）均使用 `arguments_.ticketId ?? defaultTicketId`，即使注入了 `FAMLR_TICKET_ID`，Worker 仍可传入其他 `ticketId` 伪造状态上报或回复。
3. **无鉴权 Unix Socket 导致 Daemon 权限 RCE 链**：
   - Worker 进程以无沙箱/免确认模式启动（`src/agent/driver.ts:236,276,414`）并继承 `FAMLR_SOCKET`（`L124`）；
   - `BusServer.listen()`（`src/bus/server.ts:709-737`）既不校验调用方 Token/Role，也未对 socket 文件执行 `chmod 0o600`；
   - `handleRpcPolicyAction`（`bus/server.ts:481-492`）在 `actor` 为空时直接 `return` 跳过权限检查；
   - 一旦 Worker 遭遇 Prompt 注入，即可绕过 MCP 直接向 `FAMLR_SOCKET` 发送 `famlr_configure` / `policyAction`，进而通过 `SourceSupervisor.spawnChild`（`src/supervisor/supervisor.ts:268` 执行 `/bin/sh -c entry.record.command`）或 `cron` `probeCommand`（`src/sources/cron.ts:301` 执行 `sh -c`）获得 Daemon 上下文任意命令执行权限。

---

### 3.3 超大模块与重复工具函数

- **Top 6 上帝模块（合计 6,134 行，占 `src/` 38.6%）**：
  - `src/sources/feishu.ts`（**2,155 行**）：Schema、`lark-cli` 封装、消息/富文本/卡片标准化、媒体下载、启动回补、Topic 轮询、Reaction、Outbox 发送、CLI 全混在一个文件；
  - `src/agent/session-manager.ts`（**1,059 行**）：`WorkerSlots`、Effect 处理器、`main` 启动参数持久化与回收、Pane 管理、Agent 锁、消息合批、告警、Hooks、轮询与启动对账；
  - `src/store/policy.ts`（**764 行**）、`src/bus/server.ts`（**761 行**）、`src/cli/commands.ts`（**699 行**）、`src/daemon/daemon.ts`（**696 行**），另有 `evals.ts`（627 行）、`cron.ts`（570 行）、`trace.ts`（570 行）、`supervisor.ts`（566 行）。
- **重复基础设施函数**：
  - `resolveExecutable` / `isBinaryOnPath` / `resolveCommandPath`：4 份拷贝（`cli/commands.ts:45-57`, `cli/init.ts:41-53`, `agent/driver.ts:18-42`, `sources/feishu.ts:105-120`，且 `existsSync` 与 `X_OK` 校验不一致）；
  - `isProcessAlive`：2 份拷贝（`daemon/daemon.ts:49-59`, `cli/commands.ts:33-43`）；
  - `FAMLR_HOME` / `FAMLR_SOCKET` 路径解析：6 份拷贝（`cli/commands.ts:21-27`, `cli/init.ts:28-30`, `daemon/daemon.ts:237-238`, `mcp/bin.ts:9-10`, `sources/cron.ts:543-547`, `sources/feishu.ts:1077,2088-2091`）；
  - `sleep` / `delay`：3 份拷贝（`cli/commands.ts:29-31`, `sources/local.ts:20-22`, `agent/terminal-host.ts:3`）；
  - Record/JSON 辅助函数（`asRecord`、`asString`、`optionalNonEmptyString`、`parseJsonRecord`）：分散在 `policy.ts:206`、`feishu.ts:178,185,249`、`prompt-composer.ts:288`、`terminal-host.ts:73`、`init.ts:202`；
  - 自有工单线程扫描（`!contextSet.has(id) && !stopped`）：3 份拷贝（`core/part.ts:114-145`, `core/model.ts:321-339`, `bus/server.ts:176-191`）。

---

## 4. 技术债与短期 Hack 清单（Item 5B）

### P0 — 运行时 Bug 与静默丢消息/丢数据

| #   | 问题                                       | 位置                                                                                          | 影响                                                                                                                                                                                                                        | 最小修复方案                                                                                                                                 |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `cron` 触发任务时以非零状态码退出          | `src/sources/cron.ts:550`（`cli/main.ts:373`, `supervisor/supervisor.ts:528`）                | `runCronSourceCli` 返回 `runCronTick(...)`（触发计数）而非 `0`，导致每次触发 >=1 个 job 就被 `SourceSupervisor` 判定为 `failing` 并进入指数退避                                                                             | `await runCronTick(...)` 后固定 `return 0`                                                                                                   |
| 2   | 启动回补阻塞飞书 WS 长连接与 Outbox        | `src/sources/feishu.ts:1928,1276-1296`                                                        | `start()` 串行等待所有群的 `--page-all` 与附件下载完成后才启动 WS（`1931-1937`）与 Outbox（`1947`）；且 `1283` 从未读取 `lastBackfillAt`（`1267`），每次重启重扫 24h                                                        | 先启动 WS 与 Outbox，将 `runStartupBackfill()` 改为后台异步执行，并用 `max(cursor.lastBackfillAt, now - backfillWindowHours)` 约束 `--start` |
| 3   | Topic 轮询每 15s 全量扫群历史              | `src/sources/feishu.ts:1638-1650,1657,1679`                                                   | `pollSingleTopic` 每次用 `im +chat-messages-list --order asc --page-all` 且无 `--start`/thread 过滤；`seenMap` 仅保留 `.slice(-200)` 导致 >200 条消息的老群重复触发并触发限流；`JSON.parse` 无 `try/catch` 会中断后续 topic | 改用 `im +threads-messages-list --thread <rootId>`（或按 per-topic 游标传 `--start`），包裹 `JSON.parse` 并记录时间戳水位                    |
| 4   | `dead` effects 与 `failed` outbox 静默丢弃 | `src/store/effects.ts:103-106`, `src/store/outbox.ts:198-205`, `src/daemon/daemon.ts:403-414` | effect 重试 5 次或 outbox 重试 3 次后静默转为 `dead` / `failed`，无任何日志、告警或补偿路径，静默丢失派发与回复                                                                                                             | 在状态转入 `dead`/`failed` 时输出结构化错误日志，并发出 `main.notice`（非 notice 类 effect）或告警                                           |
| 5   | `blockedAlertChannel` 未接线               | `src/daemon/daemon.ts:292-313`, `src/agent/session-manager.ts:50,792-795`                     | `FamlrDaemon.createSessionManager` 未传入 `blockedAlertChannel`，导致 `famlr-main` 或无关联渠道工单阻塞时 `emitBlockedAlert` 直接静默返回                                                                                   | 在 `daemon.ts` 从 `PolicyConfig` / `feishu` 源接线 `blockedAlertChannel`（如 Owner 私聊渠道）                                                |

### P1 — 未接线功能、失效参数与数据泄漏

| #   | 问题                                                    | 位置                                                                                   | 影响                                                                                                                                         | 最小修复方案                                                                                           |
| --- | ------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 6   | `extractMessageText` 泄漏原始 JSON                      | `src/sources/feishu.ts:435-444,213-226`                                                | 卡片/语音/表情/`share_chat`/空 `post` 回退返回原始 JSON 字符串；`extractPostLineText` 在缺少 `text` 时丢失 `@` 提及的 `user_name`            | `L443` 返回 `[${messageType}]` 占位符或 `''`；`extractPostLineText` 处理 `tag === 'at'` 的 `user_name` |
| 7   | `famlr-mcp` 忽略 `--home`/`--socket`；内部源丢 `--home` | `src/mcp/bin.ts:9-10`, `src/cli/commands.ts:689-694`                                   | `famlr-mcp --home /dir` 静默连到 `~/.famlr/famlr.sock`；`famlr --home /dir internal source-cron\|source-feishu` 丢失 `famlrHome`             | 在 `mcp/bin.ts` 解析 `--home`/`--socket`；在 `runInternalCommand` 透传 `--socket` 或 `FAMLR_HOME`      |
| 8   | `scheduleWaitingWakeup` 完全未接线                      | `src/sources/cron.ts:329-384`                                                          | `createWaitingWakeupJob`、`upsertCronJobInSource`、`scheduleWaitingWakeup` 在 `src/` 中零调用方，`waiting` 状态工单无自动唤醒                | 通过 MCP `report.wakeupAt` 接线或先移除死代码直至明确产品需求                                          |
| 9   | `Engine.threadClosed` 与 `Replies.withdraw` 未接线      | `src/core/engine.ts:74-76`, `src/core/tickets.ts:195-215`, `src/core/replies.ts:67-69` | `BusServer` 与各 source 均未调用 `threadClosed`，被 `follows` 挂起的 `ready` 工单不会随上游线程关闭而自动完结                                | 在 `BusServer` 暴露 RPC（或删除暂未启用的死代码）                                                      |
| 10  | `createBusServer` 忽略 `opts.wikiDir` 覆写              | `src/daemon/daemon.ts:374`                                                             | `createSessionManager`（`L303`）使用 `this.opts.wikiDir ?? ...`，但 `createBusServer` 硬编码 `<famlrHome>/wiki`，导致 Goal Markdown 写错目录 | `daemon.ts:374` 统一使用 `this.opts.wikiDir ?? path.join(this.famlrHome, 'wiki')`                      |

### P2 — 结构性债务与死脚手架

| #   | 问题                                 | 位置                                                                                                                       | 影响                                                                                                                           | 最小修复方案                                                                       |
| --- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 11  | `wiki/wiki/goals/` 双层 `wiki` 嵌套  | `src/cli/init.ts:89-96,306`, `src/bus/server.ts:538`, `src/agent/prompt-composer.ts:160-162`, `src/store/migrations.ts:10` | `wikiDir` 已是 `<home>/wiki`，内部再套一层 `wiki/{projects,people,topics,goals}`，导致 CLI、Agent 与文档路径认知频繁混淆       | 文档化现状，或扁平化至 `<wikiDir>/{projects,people,topics,goals}` 并提供一次性迁移 |
| 12  | 死目录 `workflows` 与 `workflowsDir` | `src/cli/init.ts:315`, `src/agent/prompt-composer.ts:227`                                                                  | 创建空目录并写入 Prompt，但零读取零执行                                                                                        | 从 `renderWorkspacePaths` 与 `init.ts` 移除直至实现 workflows 功能                 |
| 13  | 次要静默吞错与入口保护缺陷           | `src/daemon/daemon.ts:382`, `src/sources/cron.ts:555`, `src/sources/feishu.ts:2138`                                        | `syncMainPolicy().catch(() => {})` 静默吞错；入口检查写死 `basename === 'cron.ts'\|'feishu.ts'`（编译为 `.js` 后直接执行失效） | 记录 warn 日志；入口判断兼容 `.ts` / `.js`                                         |

---

## 5. 分阶段清理路线图（Phased Cleanup Roadmap）

为确保后续 **第 3 项（一键安装 + Docker 全隔离验证）** 与 **第 4 项（Web Dashboard）** 顺利推进，建议按以下 3 个 Phase（6 个小粒度 PR）分步清理：

### Phase 1 — P0 缺陷修复与信任边界加固（强烈建议在 Docker 安装与 Dashboard 之前完成）

- **PR-1（P0 运行时 Bug 与失效 CLI 参数）**：
  - 修复 `runCronSourceCli` 退出码归 `0`、飞书异步启动回补与 `lastBackfillAt`、Topic 轮询游标与 `JSON.parse` 保护、`dead` effects / `failed` outbox 日志与告警、`blockedAlertChannel` 接线、`famlr-mcp --home`/`--socket` 解析、`opts.wikiDir` 一致性、`extractMessageText` 原始 JSON 泄漏。
- **PR-2（MCP 角色隔离与 Unix Bus 鉴权）**：
  - 在 `src/mcp/tools.ts` 按 `McpRole` 严格裁剪可用工具并锁定 `FAMLR_TICKET_ID`（禁止跨工单伪造）；
  - 为 `BusServer` 增加 `0o600` socket 权限与按角色 Bearer Token / 双 Socket 隔离，强制 `handleRpcPolicyAction` 校验 `actor`，切断自主 Worker 通过 `FAMLR_SOCKET` 提权 RCE 的路径。

### Phase 2 — Prompt 与 Source Adapter 解耦（建议在 Dashboard 之前完成）

- **PR-3（Kernel 与 Source Adapter 解耦）**：
  - 抽象 `SourcePromptContribution`、`TriggerAttachment.downloadHint`、`trigger.meta.contextFields`、通用 `owners` 与 `SourceRecord.trustedBuiltin`，将飞书/`lark-cli`/`otherChats`/`gh` 从 `main.md`、`executor.md`、`prompt-composer.ts`、`core/model.ts`、`core/intake.ts`、`store/policy.ts` 中剥离。
- **PR-4（Prompt 生命周期补全与 Wiki 路径清理）**：
  - 补齐 `famlr_goal`、`[Goal Auto-Paused]`、`[Worker Report]`、`silent: true` / `silentUpkeep`、`wiki/goals/` 与 `MEMORY.md` 路径修复；移除 `workflowsDir` 死路径；精简 Worker `PolicyConfig`；拆分并接线 `skills/`；修复 `resolveTriggerMeta` 合批保留全部输入元信息。

### Phase 3 — 模块边界整理与上帝模块拆分（可与 Dashboard 并行或在之后渐进实施）

- **PR-5（共享基础层与 `store`/`bus` 解耦）**：
  - 新增 `src/shared/runtime.ts` 收拢 `resolveFamlrHome`、`resolveSocketPath`、`resolveExecutable`（统一 `X_OK`）、`isProcessAlive`、`sleep` 与 `pruneExpiredAttachments`（消除 `sources -> daemon`）；
  - 将 `buildPolicyView` / 门控与 Mandate 重验从 `store/policy.ts` 迁至 `core/policy.ts`；通过 `daemon.ts` 依赖注入消除 `bus -> agent` 耦合；为 `cli/trace.ts` 提供 `store` 只读查询接口。
- **PR-6（上帝模块拆分与死代码收敛）**：
  - 按职责拆分 `src/sources/feishu.ts`（normalizer / media-reactions / daemon-poller）与 `src/agent/session-manager.ts`（拆分 pane 与 launch-spec 管理）；
  - 明确处置或接线 `scheduleWaitingWakeup` 与 `Engine.threadClosed`，可选推进 `wiki/wiki/*` 扁平化迁移。
