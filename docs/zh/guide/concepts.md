# 核心概念

`famlr` 不重复造一套脆弱的 Agent 循环或终端抓屏解析器，而是将**确定性状态机与持久化调度**（TypeScript + SQLite）与**推理执行**（成熟编程 CLI + 持久化终端）彻底解耦。

![前后台分离编排概念图](/images/concept-orchestration.jpg)

## 前台 Main 与后台 Worker 分离

- **`famlr-main`（前台协调器）**：
  - 常驻单个终端会话（工作目录为 `~/.famlr/wiki`）。
  - 接收聚合后的 `[FAMLR CANDIDATE]` 批次，通过 `famlr_decide_candidate` 决策：轻量问答直接 `direct_reply`；噪声直接 `ignore`；追问挂载到已有工单 `attach`；复杂任务 `accept` 创建后台工单。
  - 后台有多个 Worker 在跑时，前台依然保持秒级响应。
- **`worker-<ticketId>`（隔离执行器）**：
  - 按需在独立工作区（`~/.famlr/work/<ticketId>-<slug>` 或自动创建的目标仓库 `git worktree`）拉起。
  - 仅获得**最小权限**的 `famlr-mcp` 工具集，且 `ticketId` 强绑定，无法越权操作其他工单或全局配置。
  - 通过 `famlr_progress` 上报阶段状态（`working`、`waiting`、`attention`），通过 `famlr_complete` 提交终态结果（`ready`、`blocked`、`failed`、`dropped`）。

## 核心领域对象

| 对象               | 说明                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| **Trigger**        | 来自触发源（`feishu`、`cron`、`local`、`telemetry` 或插件）的原始事件，按 `(source, externalId)` 幂等去重。             |
| **Eval**           | 线程维度的短聚合窗口（`evalWindowMs`），将连续刷屏消息合并为一次候选评估。                                              |
| **Ticket**         | 后台任务工单，包含授权范围 `mandate`、回传渠道 `channels`、输入记录 `inputs`、执行记录 `assignments` 与结束态 `ended`。 |
| **Assignment**     | 工单的单次执行尝试，记录选用的 `driver`、`model`、`paneId`、用于断点续传的 `sessionId` 以及 `report`。                  |
| **Goal**           | 长期目标锚点，对应 `wiki/goals/<slug>.md`，可绑定 `cron` 巡检与自定义 Source，支持级联暂停/关闭与连续失败自动熔断。     |
| **Outbox**         | 按 `(ticketId, channelKey)` 保证 FIFO 顺序的持久化出站队列，具备幂等键与指数退避重试。                                  |
| **Wiki (`wiki/`)** | Git 托管的 Markdown 记忆目录（`IDENTITY.md`、`USER.md`、`MEMORY.md`、`memory/`、`wiki/`、`goals/`）。                   |

## 工单生命周期

```mermaid
stateDiagram-v2
  [*] --> Queued: famlr_decide_candidate(accept)
  Queued --> Running: 拉起 Worker 终端并投递任务
  Running --> Waiting: famlr_progress(waiting) 并关闭空闲终端
  Waiting --> Running: Owner 追问触发 --resume 恢复
  Running --> Attention: famlr_progress(attention) / famlr_complete(blocked)
  Attention --> Running: Owner 回复后继续执行
  Running --> Ready: famlr_complete(ready) 立即结束并回收终端
  Running --> Failed: famlr_complete(failed) 或连续中断 3 次
  Running --> Stopped: famlr tickets stop
  Ready --> [*]
  Failed --> Running: famlr tickets retry
  Stopped --> [*]
```
