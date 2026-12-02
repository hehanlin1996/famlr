# 全链路数据流与状态机

## 端到端消息与工单流转

```mermaid
sequenceDiagram
  autonumber
  participant Src as 触发源 (Feishu / CLI / Web)
  participant Bus as BusServer (famlr.sock)
  participant Eng as Core Engine (SQLite)
  participant Main as famlr-main
  participant Wrk as worker-<ticketId>
  participant Out as DurableOutbox

  Src->>Bus: POST /v1/triggers（幂等去重）
  Bus->>Eng: engine.receive(trigger)
  Note over Eng: 等待 evalWindowMs 聚合连续消息
  Eng->>Main: 投递 [FAMLR CANDIDATE]
  Main->>Bus: famlr_decide_candidate(accept / direct_reply / attach)
  alt direct_reply（直接回复）
    Eng->>Out: 入队 direct_reply
    Out-->>Src: 投递给用户
  else accept（创建后台工单）
    Eng->>Out: 入队 ack
    Eng->>Wrk: 拉起隔离终端并投递 [FAMLR WORKER INPUTS]
    Wrk->>Bus: famlr_progress / famlr_complete
    alt deliveryMode = engine_auto 且 outcome = ready
      Eng->>Wrk: 立即关闭 Worker 终端并释放槽位
      Eng->>Out: 单出口直投最终结果（绑定 assignment_id 幂等锁）
      Out-->>Src: 投递最终结果（零冗余唤醒 Main）
    else deliveryMode = main_review 或需介入态（attention/blocked/failed）
      Eng->>Main: 投递 [Worker Report]
      Main->>Bus: famlr_reply(purpose="result" | "attention")
      Out-->>Src: 投递审阅后回复
    end
  end
```

## 单出口状态机交付与确定性兜底

每张工单在创建时确定 `deliveryMode`（默认 `engine_auto`；关联长期 `goalId` 或显式指定时为 `main_review`）：

- **`engine_auto` 直投快路径**：Worker 调用 `famlr_complete({ outcome: 'ready', summary, attachments? })` 时，Engine 直接将结果与富媒体附件写入 `DurableOutbox`（按 `(ticketId, assignmentId)` 唯一锁定），不再额外唤醒 `famlr-main` 做二传手。
- **`main_review` 审阅与兜底**：在 `main_review` 模式或 `attention` / `blocked` / `failed` / `requestFollowup` 场景下，Daemon 向 `famlr-main` 投递 `[Worker Report]`；若 `famlr-main` 未调用 `famlr_reply` 即结束轮次，`DeliveryQueue.ensureMainReportFallback()` 自动完成确定性兜底入队，同时 `Replies.send` 对同一 `(ticketId, assignmentId)` 的 `result` 实施硬幂等锁，杜绝双重播报。

## 终态回收与实时会话同步

- Worker 调用 `famlr_complete(outcome: 'ready' | 'dropped')` 结束工单时，Engine 立即触发 `executor.stopTicket()` 回收终端（并在无未提交改动时自动清理独立 `git worktree`），释放并发槽位。
- `DeliveryQueue.pollSingleAgent()` 在轮询期间实时同步 Herdr 观测到的真实 `sessionId`，确保 `agy` 与 `codex` 在正常关闭或崩溃恢复时都能精确 `--resume` / `codex resume`。
