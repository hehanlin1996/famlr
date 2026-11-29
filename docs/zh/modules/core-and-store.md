# Core 与 Store 模块

## `src/core/`

按职责拆分为三个子层：

- **`src/core/domain/`**：纯领域模型（`Trigger`、`Eval`、`Ticket`、`Assignment`、`Goal`、`WorkerReport`）、状态阶段推导（`stage.ts`）与端口接口定义（`ports.ts`）。
- **`src/core/policy/`**：`PolicyView` 策略求值器，负责 Owner 判定、工单控制权限、群聊准入与并发上限计算。
- **`src/core/engine/`**：确定性状态机实现，拆分为高内聚子模块：
  - `intake.ts`：Trigger 幂等入库、门控过滤与追问挂载
  - `evals.ts`：Eval 批处理窗口、超时处理与路由决策落库
  - `tickets.ts`：工单创建、未读追问退回与 `endTicket()` 终态收敛
  - `assignments.ts`：Assignment 生命周期、`report()`、`ack()`、`handback()`、`stopTicket()`、`retryTicket()`
  - `replies.ts`：出站回复校验与 Outbox 入队

## `src/store/`

基于 Node.js 24 原生 `node:sqlite`（WAL 模式）的持久化层：

- **`store.ts`（`SqliteStore`）**：提供 `atomic()` 事务包装与 `afterCommit()` 钩子，管理 `triggers`、`evals`、`tickets`、`goals`、`sources` 与策略版本历史。
- **`outbox.ts`（`DurableOutbox`）**：按 `(ticketId, channelKey)` 保证 FIFO 顺序的持久化出站队列，支持幂等键去重、`hasTicketReplySince()` 检测与指数退避重试。
- **`effects.ts`（`EffectsQueue`）**：持久化异步副作用队列（`assessor.deliver`、`executor.start`、`executor.deliver`、`executor.stop`、`main.notice`），支持 `Later` 延迟重排与死信记录。
- **`goals.ts` / `trace.ts`**：Goal 级联禁用与全链路 Trace 查询构建器。
