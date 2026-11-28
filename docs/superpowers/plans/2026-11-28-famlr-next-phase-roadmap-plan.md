# famlr 下一阶段演进路线图（Multi-Phase / Multi-PR Plan）

- **状态**: Draft — 待操作者评审确认（仅规划，未修改任何源码）
- **基线**: `master` (`f4d3b54`)
- **对标来源**:
  - `references/docs/01–04`（《打造 Personal Agent》系列一～四）
  - `references/dsh-superagent-prototype/`（DeepSeek Super-agent 原型）
  - `src/`、`prompts/`、`skills/` 与 `docs/superpowers/specs/`

---

## 1. 现状差距矩阵（Gap Matrix）

`famlr`（v0.1–v0.4）已具备确定性 `Engine` 状态机、SQLite WAL 事务存储、策略版本与群聊准入矩阵、多 Driver（`claude`/`codex`/`agy`）`Herdr` 托管、`SourceSupervisor`、`cron` 与 `feishu` 长连接及 `famlr trace` 基础能力。对照参考资料与源码实测，当前核心差距集中在以下 3 个优先级层次：

| 优先级 | 主题                                     | 现状差距与证据                                                                                                                                                                               | 参考依据                                                                      |
| ------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **P0** | **MCP 角色权限隔离与配置边界**           | `createMcpTools`（`src/mcp/tools.ts`）向 `main` 与 `executor` 暴露全部 7 个 `famlr_*` 工具；`worker` 可调用 `famlr_configure` 注册任意 `/bin/sh -c` source 或修改 `PolicyConfig`             | Art. 02 §权限与凭据；DSH `src/app/settings.ts`                                |
| **P0** | **飞书话题轮询边界与启动就绪**           | `pollSingleTopic`（`src/sources/feishu.ts:1308-1356`）每次调用 `im +chat-messages-list --page-all` 且无时间窗口；`runStartupBackfill` 阻塞 WS consumer 启动                                  | Art. 03 §Subscription；DSH `src/sources/poll.ts`                              |
| **P0** | **Main 回执中继、阻塞告警与会话轮转**    | `prompts/main.md` 缺少 `[Worker Report]` 处理规范；`blockedAlertChannel`（`src/agent/session-manager.ts:52`）未在 `daemon.ts` 接线；`famlr-main` 无定时/上下文轮转与策略刷新通知             | Art. 01–03；`v0.3` spec 遗留项                                                |
| **P1** | **统一健康检查与 Operator CLI**          | 死信 `effects.state='dead'` 与 `outbox.status='failed'` 静默失败；无 `famlr doctor`；`ticketStage()`（`src/core/stage.ts:39`）未接入 CLI；缺少 `note`/`reevaluate`/`outbox`/`effects` 子命令 | Art. 03 §Panel；DSH `src/infra/health.ts`                                     |
| **P1** | **Ticket 生命周期加固与看门狗**          | `Intake` 忽略 `waitsForPerson`；`handback` 丢弃原因；`markUnrelated`/`endTicket` 未完整释放 follow-up；`validateAttachTarget` 拒绝恢复已结束工单；无 Worker 卡死看门狗                       | Art. 02–03；DSH `core/tickets.ts`, `executor/background.ts`                   |
| **P1** | **飞书交互卡片与多媒体提取**             | `FeishuSourceDaemon` 已支持卡片回调处理但 `src/` 中无卡片构建与发送逻辑（`attention`/`blocked`/`failed`/`ready`）；`extractMessageText` 仅解析 `text`/`post`，图片/文件退化为空或原始 JSON   | Art. 02–03；DSH `feishu-image.ts`                                             |
| **P2** | **Worker Worktree 绑定与 GitHub Source** | `ensureWorkerPane` 仅 `mkdir` 空目录，无目标仓库 `git worktree` 绑定或完结清理；`Engine.threadClosed` 无 Bus 入口；缺少内置 GitHub (`gh`) 事件源                                             | Art. 01 §Execution Environments；DSH `github*.ts`, `execution-environment.ts` |

### 明确延后项（Non-Goals for v0.5–v0.7）

- **Web 监督面板（HTTP + 前端 UI）**：保持 CLI + `Herdr` + 飞书交互卡片形态，不引入前端构建复杂度。
- **内嵌 QuickJS CodeAct 沙箱**：底层编码 CLI（`claude`/`codex`/`agy`）已原生具备本地脚本与工具执行能力，不重复造沙箱。
- **向量数据库 / FTS5 与微服务拆分**：继续沿用单进程微内核 + `ripgrep` 检索 Git 化 `wiki/`。
- **独立 `workflows/` 执行引擎**：暂不引入 Restricted-JS workflow daemon，待具体高频编排场景成熟后再评估。

---

## 2. 落地顺序与依赖图（Landing Order & Dependency Graph）

```mermaid
flowchart LR
  Master["master (f4d3b54)"]
  PR1["PR-1: p0-mcp-role-boundary"]
  PR2["PR-2: p0-feishu-poll-window-and-startup"]
  PR3["PR-3: p0-main-relay-blocked-alerts-and-rotation"]
  PR4["PR-4: p1-health-doctor-and-cli"]
  PR5["PR-5: p1-ticket-lifecycle-hardening"]
  PR6["PR-6: p1-feishu-cards-and-media"]
  PR7["PR-7: p2-worker-worktree-and-github-source"]

  Master --> PR1
  Master --> PR2
  Master --> PR3
  Master --> PR4
  PR3 --> PR5
  PR2 --> PR6
  PR1 --> PR7
  PR5 --> PR7
```

- **可并行从 `master` 拉起**：`PR-1`、`PR-2`、`PR-3`、`PR-4`
- **存在前置依赖**：`PR-5`（依赖 `PR-3`）、`PR-6`（依赖 `PR-2`）、`PR-7`（依赖 `PR-1`、`PR-5`）
- **需人工 Review Gate 后方可合并**：`PR-3`、`PR-4`、`PR-6`、`PR-7`（涉及用户交互、CLI 输出契约、飞书卡片与宿主机工作区/外部命令边界）

---

## 3. 分 PR 详细计划

### PR-1: `p0-mcp-role-boundary`（MCP 角色边界与策略配置保护）

- [ ] **Depends on**: `master`（独立分支）
- [ ] **Files it edits**:
  - `src/mcp/tools.ts`
  - `src/mcp/server.ts`
  - `src/bus/server.ts`
  - `tests/mcp/mcp-and-daemon.test.ts`
  - `tests/bus/bus-and-supervisor.test.ts`
- [ ] **The one change it builds**: 按 `FAMLR_ROLE`（`main` vs `executor`）限制 `createMcpTools` 暴露的工具集合（`executor` 仅保留 `famlr_report`、`famlr_reply`、`famlr_query`，禁止 `famlr_route` 与 `famlr_configure`），并在 `BusServer` 对策略/Source 变更增加受保护字段与角色校验。
- [ ] **The result you see**: `executor` 会话通过 `famlr-mcp` 调用 `tools/list` 时看不到 `famlr_configure` 与 `famlr_route`；即使直接调用也会在 MCP/Bus 边界被结构化拒绝，同时 `main` 角色保持完整能力。
- [ ] **Verification**:
  - **Unit**: `pnpm lint && pnpm check`；在 `tests/mcp/mcp-and-daemon.test.ts` 新增 `executor role excludes famlr_configure and famlr_route` 与 `BusServer rejects protected policy patch from executor` 用例。
  - **Live (`/verify-famlr`)**: 使用 `.agents/skills/verify-famlr/scripts/verify-famlr.sh launch` 与 `doctor` 启动隔离实例，分别以 `FAMLR_ROLE=main` 与 `FAMLR_ROLE=executor` 向编译产物 `famlr-mcp` 发送 stdio JSON-RPC `tools/list` 与越权 `tools/call`，验证返回集合与拒绝错误；最后运行 `cleanup` 并确认 `EVIDENCE_DIR` 保留。
  - **Perf**:
    - 指标：`famlr-mcp` `tools/list` 响应耗时（ms）。
    - 探针：通过 `node` 脚本向 `famlr-mcp` 发送 `initialize` + `tools/list` 测量往返时间。
    - 基线：改动前在 `master` 实测基线（预计 `< 150ms`）。
    - 失败阈值：超过基线 `+50ms` 或单次 `> 300ms`。
- [ ] **Review Gate**: 否（内部安全边界，测试全绿即可合入）。

---

### PR-2: `p0-feishu-poll-window-and-startup`（飞书话题增量轮询与非阻塞启动）

- [ ] **Depends on**: `master`（独立分支）
- [ ] **Files it edits**:
  - `src/sources/feishu.ts`
  - `tests/sources/feishu.test.ts`
- [ ] **The one change it builds**: 将 `pollSingleTopic` 从无界 `im +chat-messages-list --page-all` 改为基于增量游标时间窗（`--start`）或 `+threads-messages-list` 的有界查询（并记录每话题 `pollError`）；将 `runStartupBackfill` 改为在 WS consumer `ready` 之后异步执行，不阻塞启动就绪。
- [ ] **The result you see**: `famlr internal source-feishu` 启动后更快到达 `[feishu] ws.ready`；话题轮询不再拉取整群全量历史消息，且单话题 API 报错会写入可追踪状态而不拖垮其余话题。
- [ ] **Verification**:
  - **Unit**: `pnpm lint && pnpm check`；在 `tests/sources/feishu.test.ts` 新增增量时间窗参数断言、单话题 `pollError` 隔离与 WS 先于 backfill 就绪的测试。
  - **Live (`/verify-famlr`)**: 运行 `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-l3a-feishu`，在 mock `lark-cli` 中校验 `im +messages-search` / `+chat-messages-list` 传参带 `--start` 时间窗且 `[feishu] ws.ready` 正常记录，检查 `$EVIDENCE_DIR/l3a/` 证据后执行 `cleanup`。
  - **Perf**:
    - 指标：`source-feishu` 从 spawn 到 `[feishu] ws.ready` 耗时（ms）及单轮话题轮询调用参数体积。
    - 探针：解析 `$EVIDENCE_DIR/l3a/feishu-source.log` 时间戳差值与 mock `lark-cli` 参数日志。
    - 基线：改动前在 `master` 实测 `smoke-l3a-feishu` 时间戳差值。
    - 失败阈值：就绪耗时增加 `> 200ms` 或出现无 `--start` 的 `--page-all` 轮询调用。
- [ ] **Review Gate**: 否。

---

### PR-3: `p0-main-relay-blocked-alerts-and-rotation`（Main 回执中继、阻塞告警与会话轮转）

- [ ] **Depends on**: `master`（独立分支）
- [ ] **Files it edits**:
  - `prompts/main.md`
  - `src/agent/prompt-composer.ts`
  - `src/agent/session-manager.ts`
  - `src/daemon/daemon.ts`
  - `src/daemon/notices.ts`
  - `tests/agent/session-manager.test.ts`
  - `tests/e2e/famlr-e2e.test.ts`
- [ ] **The one change it builds**: 在 `prompts/main.md` 明确 `[Worker Report]` 聚合与对外交付指令；在 `FamlrDaemon.createSessionManager` 接线 `blockedAlertChannel`（指向 Owner 渠道）；补充 `famlr-main` 轮次/时长上限自动轮转与策略/Source 变更时的实时刷新通知。
- [ ] **The result you see**: Worker 完工后 `famlr-main` 稳定向用户汇总交付结果；`famlr-main` 卡在权限/阻塞提示时会向 Owner 发送可操作告警；长期运行的 `famlr-main` 在达到轮次阈值或策略更新后自动重建干净上下文而不丢失 `wiki/` 记忆。
- [ ] **Verification**:
  - **Unit**: `pnpm lint && pnpm check`；在 `tests/agent/session-manager.test.ts` 验证 `blockedAlertChannel` 触发、`main` 会话轮转触发与策略变更通知投递。
  - **Live (`/verify-famlr`)**: 执行 `launch` → `doctor` → `configure-agy`（使用 `agy` + `gemini-4-hydrogen-medium`），按 `.agents/skills/verify-famlr/features/ticket-worker-and-drivers.md` 跑通一条后台 Ticket 直到 `famlr-main` 真实汇总交付用户并保留 `$EVIDENCE_DIR/snapshot/`，随后 `cleanup`。
  - **Perf**:
    - 指标：`famlr-main` 单次直接对话响应延迟（ms）与系统 Prompt 字节数。
    - 探针：`famlr --home "$FAMLR_HOME" send "..." --wait` 耗时与 `runtime/famlr-main/prompt.md` 字节数。
    - 基线：改动前在 `master` 使用 `configure-agy` 实测单次直聊延迟与 `prompt.md` 大小。
    - 失败阈值：`prompt.md` 膨胀超过 `+30%` 或直聊延迟劣化 `> 25%`。
- [ ] **Review Gate**: **是**（变更 `prompts/main.md` 行为与主会话生命周期策略，需操作者评审后合入）。

---

### PR-4: `p1-health-doctor-and-cli`（统一健康面板、`famlr doctor` 与运维 CLI）

- [ ] **Depends on**: `master`（独立分支）
- [ ] **Files it edits**:
  - `src/cli/main.ts`
  - `src/cli/commands.ts`
  - `src/cli/trace.ts`
  - `src/store/effects.ts`
  - `src/store/outbox.ts`
  - `src/daemon/daemon.ts`
  - `tests/cli/trace.test.ts`
  - `tests/mcp/mcp-and-daemon.test.ts`
- [ ] **The one change it builds**: 新增 `famlr doctor` 预检命令（检查 `herdr`、`lark-cli`、已安装 Driver、`dead` effects、`failed` outbox 与锁/Socket 状态）；让 `famlr tickets list` 默认输出人类可读视图（复用 `src/core/stage.ts:ticketStage`）并提供 `--json`；补齐 `outbox`/`effects` 查看与重试 CLI，以及日志文件轮转上限。
- [ ] **The result you see**: 操作者运行 `famlr doctor` 可一屏诊断全部外部依赖与死信故障；`famlr tickets list` 清晰展示工单阶段与活跃 Driver，不再只吐原始 JSON。
- [ ] **Verification**:
  - **Unit**: `pnpm lint && pnpm check`；在 `tests/cli/trace.test.ts` 与 `tests/mcp/mcp-and-daemon.test.ts` 覆盖 `famlr doctor`、`ticketStage` 列表格式化与死信 `effects`/`outbox` 重试逻辑。
  - **Live (`/verify-famlr`)**: 运行 `verify-famlr.sh launch` → `smoke-l1`，额外执行编译产物 `famlr --home "$FAMLR_HOME" doctor --json` 与 `famlr --home "$FAMLR_HOME" tickets list`，验证退出码 0、结构化健康摘要与无异常死信；同步更新 `.agents/skills/verify-famlr/features/init-daemon-mcp.md`。
  - **Perf**:
    - 指标：`famlr doctor` 端到端执行耗时（ms）。
    - 探针：`time famlr --home "$FAMLR_HOME" doctor --json`。
    - 基线：对比改动前 `famlr daemon status` + `sources list` 组合耗时。
    - 失败阈值：`famlr doctor` 耗时 `> 2000ms`。
- [ ] **Review Gate**: **是**（变更 `famlr tickets list` 默认输出格式与新增面向用户的 `doctor` 命令，需操作者确认）。

---

### PR-5: `p1-ticket-lifecycle-hardening`（Ticket 生命周期闭环与 Worker 看门狗）

- [ ] **Depends on**: `PR-3`
- [ ] **Files it edits**:
  - `src/core/intake.ts`
  - `src/core/evals.ts`
  - `src/core/tickets.ts`
  - `src/core/assignments.ts`
  - `src/agent/session-manager.ts`
  - `src/daemon/notices.ts`
  - `tests/core/engine.test.ts`
  - `tests/agent/session-manager.test.ts`
- [ ] **The one change it builds**: 对齐 DSH 成熟生命周期语义：在 `Intake` 中增加 `waitsForPerson` 门控与暂停期间触发暂存恢复；保留 `handback` 原因并传递至 Main；完善 `markUnrelated` 与 `endTicket` 对未读 follow-up 的释放；支持对已结束（非 stopped）Ticket 的追问恢复；在 `SessionManager` 中为无进度超时的 Worker 增加卡死看门狗与结构化中断通知。
- [ ] **The result you see**: 工单在等待人工回复时不会被无关消息误唤醒；被误路由的追问可安全退回 Main 重新评估；卡死 Worker 能被自动识别并向 Main/Owner 报告，避免长期挂起。
- [ ] **Verification**:
  - **Unit**: `pnpm lint && pnpm check`；在 `tests/core/engine.test.ts` 与 `tests/agent/session-manager.test.ts` 补齐 `waitsForPerson`、暂停暂存恢复、`handback` 原因透传、`endTicket` 释放非 Owner 订阅消息及卡死看门狗测试。
  - **Live (`/verify-famlr`)**: 按 `.agents/skills/verify-famlr/features/restart-recovery-and-policy-gates.md` 在隔离环境中执行 `policy pause` → 发送触发 → `policy resume` → `daemon restart` 验证暂存恢复与生命周期状态保留，并执行 `cleanup`。
  - **Perf**:
    - 指标：Daemon 单次 `runPass()` 周期耗时（ms）。
    - 探针：在 `tests/e2e/famlr-e2e.test.ts` 对比 50 个活跃订阅/工单下 `runPass()` 耗时的前后测量。
    - 基线：改动前在 `master` 同夹具实测 `runPass()` 平均耗时。
    - 失败阈值：单次 `runPass()` 超过基线 `2x` 或 `> 50ms`（内存态）。
- [ ] **Review Gate**: 否（核心状态机遵循既定 DSH 语义，测试与 E2E 验证充分）。

---

### PR-6: `p1-feishu-cards-and-media`（飞书交互卡片构建与多媒体内容提取）

- [ ] **Depends on**: `PR-2`
- [ ] **Files it edits**:
  - `src/sources/feishu.ts`
  - `src/daemon/daemon.ts`
  - `tests/sources/feishu.test.ts`
  - `tests/e2e/famlr-e2e.test.ts`
- [ ] **The one change it builds**: 为 `attention`/`blocked`/`failed`/`ready` 状态构建并发送标准化飞书交互卡片（带 `Stop`/`Retry` 回调按钮，复用已有 `handleCardActionEvent`）；扩展 `extractMessageText` 与附件读取，支持图片/文件/转发消息的可读摘要与本地临时下载指引。
- [ ] **The result you see**: 飞书端收到工单阻塞、失败或完成时直接呈现带操作按钮的交互卡片，点击即可控制工单；用户发送图片或文件给 Bot 时，Agent 能拿到结构化附件信息而非空文本。
- [ ] **Verification**:
  - **Unit**: `pnpm lint && pnpm check`；在 `tests/sources/feishu.test.ts` 验证卡片 JSON 生成、按钮回调载荷、图片/文件消息解析。
  - **Live (`/verify-famlr`)**: 运行 `verify-famlr.sh smoke-l3a-feishu`（扩展 mock `lark-cli` 覆盖图片消息入站与 `+reply` 卡片输出校验）+ 可选 L3b 真机飞书端手动点按卡片确认。
  - **Perf**:
    - 指标：飞书单条入站消息归一化与出站发送耗时（ms）。
    - 探针：对比 L3a mock `lark-cli` 下 `trigger.inbound` 到 `outbox.sent` 日志时间差。
    - 基线：改动前 L3a 文本消息处理时间差。
    - 失败阈值：文本消息处理延迟增加 `> 100ms`。
- [ ] **Review Gate**: **是**（直接改变飞书客户端呈现卡片与交互样式，需操作者真机确认后合入）。

---

### PR-7: `p2-worker-worktree-and-github-source`（Worker Git Worktree 绑定与 GitHub Source）

- [ ] **Depends on**: `PR-1`、`PR-5`
- [ ] **Files it edits**:
  - `src/mcp/tools.ts`
  - `src/bus/server.ts`
  - `src/core/engine.ts`
  - `src/agent/session-manager.ts`
  - `src/sources/github.ts`（新增）
  - `src/cli/init.ts`
  - `tests/agent/session-manager.test.ts`
  - `tests/sources/local-and-cron.test.ts`
- [ ] **The one change it builds**: 为 `famlr_route(kind: 'accept')` 与 `SessionManager.ensureWorkerPane` 增加可选目标仓库 `cwd` / `git worktree` 创建与完结清理机制；为 `Engine.threadClosed` 暴露 Bus HTTP/Socket 端点；新增基于 `gh` CLI 的内置 `github` 事件源（PR/Issue/CI 变更轮询）。
- [ ] **The result you see**: 后台研发工单可直接在指定代码库的独立 `git worktree` 中并行施工并在结束后清理临时 worktree；订阅 PR/Issue 状态变化可按事件驱动自动触发或闭环结束工单。
- [ ] **Verification**:
  - **Unit**: `pnpm lint && pnpm check`；新增 `git worktree` 准备/清理单测、`threadClosed` Bus RPC 测试及 `github` Source mock `gh` 测试。
  - **Live (`/verify-famlr`)**: 在隔离 `FAMLR_HOME` 中初始化一个临时 Git 仓库，通过 `verify-famlr` 验证工单创建独立 worktree、执行改动及结束后清理，同时验证 `sources enable github`（配 mock `gh` shim）能正常发射 trigger。
  - **Perf**:
    - 指标：Worker worktree 创建与清理耗时（ms）。
    - 探针：记录 `SessionManager.ensureWorkerPane` 在本地测试仓库创建 worktree 的耗时。
    - 基线：当前 `mkdir` 创建空目录基线（`< 10ms`）。
    - 失败阈值：新建 worktree 耗时 `> 3000ms` 或清理后残留 `git worktree list` 幽灵引用。
- [ ] **Review Gate**: **是**（涉及宿主机真实代码库 `git worktree` 写入/清理与新增内置外部集成，需操作者确认后合入）。

---

## 4. 执行前尚待实证的边界（What Stays Unproven）

1. **真实飞书客户端卡片与媒体渲染（`PR-6`）**：L3a 使用 mock `lark-cli` 验证协议与入站过滤，真实飞书客户端的交互卡片布局与文件/图片权限范围需在执行 `PR-6` 时通过 L3b 人工联调实证。
2. **Trunk 性能基线数值（`PR-2`、`PR-3`、`PR-4`、`PR-5`、`PR-7`）**：计划中各 PR 的对比基线数字需在对应 PR 动手修改前，于 `master` 上使用探针命令现场实测记录。
3. **跨仓库复杂 `git worktree` 状态（`PR-7`）**：目标仓库存在未提交改动、锁文件或子模块时的 worktree 创建与回收行为需在实现期通过集成测试实证。
