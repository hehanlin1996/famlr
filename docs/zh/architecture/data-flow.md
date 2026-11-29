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
  Main->>Bus: famlr_route(accept / direct_reply / attach)
  alt direct_reply（直接回复）
    Eng->>Out: 入队 direct_reply
    Out-->>Src: 投递给用户
  else accept（创建后台工单）
    Eng->>Out: 入队 ack
    Eng->>Wrk: 拉起隔离终端并投递 [FAMLR WORKER INPUTS]
    Wrk->>Bus: famlr_report(progress / ready / attention)
    alt ready 或 dropped
      Eng->>Wrk: 立即关闭 Worker 终端并释放槽位
      Eng->>Main: 投递 [Worker Report]
      alt Main 正常调用 famlr_reply
        Main->>Bus: famlr_reply(purpose="result")
      else Main 漏调 famlr_reply 或中途异常退出
        Eng->>Out: Daemon 确定性兜底入队
      end
      Out-->>Src: 投递最终结果
    end
  end
```

## 确定性兜底回传（方案 A）

当 Worker 上报 `ready`、`attention`、`blocked`、`failed` 或 `dropped` 时，Daemon 会给 `famlr-main` 投递 `[Worker Report]` 并附带结构化的 `ReportReplyFallback`：

- 若 `famlr-main` 在本轮内调用了 `famlr_reply` 润色回复，`DurableOutbox.hasTicketReplySince()` 检测到已有出站记录，直接跳过兜底，绝不重复发送。
- 若 `famlr-main` 本轮结束（或中途崩溃）仍未调用 `famlr_reply`，`DeliveryQueue.ensureMainReportFallback()` 会自动将 Worker 的 `summary` / `question` 写入 `DurableOutbox`，确保用户 100% 收到结果。

## 终态回收与实时会话同步

- Worker 调用 `famlr_report(state: 'ready' | 'dropped')` 结束工单时，Engine 立即触发 `executor.stopTicket()` 回收终端并释放并发槽位，避免模型在收尾请求卡死时长期占用资源。
- `DeliveryQueue.pollSingleAgent()` 在轮询期间实时同步 Herdr 观测到的真实 `sessionId`，确保 `agy` 与 `codex` 在正常关闭或崩溃恢复时都能精确 `--resume` / `codex resume`。
