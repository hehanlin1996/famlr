# 触发源与渠道接入

`famlr` 通过 `SourceSupervisor` 统一托管常驻守护型（daemon）与定时轮询型（interval/probe）触发源，支持自动重启与指数退避。

## 内置触发源

### 1. 飞书（`feishu`）

以托管子进程 `famlr internal source-feishu` 运行，底层复用 `lark-cli`：

- **长连接事件订阅**：实时监听 `im.message.receive_v1` 与 `card.action.trigger`，支持游标持久化与启动回补。
- **富媒体与附件**：自动预下载 `< 20 MB` 附件到 `<famlrHome>/attachments/YYYY-MM-DD/<messageId>/`（默认保留 7 天），大文件透传元数据；当飞书返回预渲染 Markdown 时自动回查原始消息 JSON 提取图片与附件。
- **线程回复与表情**：收到消息自动贴 `OnIt` 表情，通过 `DurableOutbox` 线程内回复，完成后更新为 `DONE`。
- **群聊与权限控制**：默认 `groupChatMode: "mention_only"`，交互卡片按钮仅限 Owner 操作。

关于飞书私聊、富媒体附件、群聊准入矩阵、交互卡片审批及排障的图文详解，请参阅 [飞书使用场景详解](/zh/guide/feishu)。

### 2. 定时任务与主动心跳（`cron`）

通过 `famlr internal source-cron` 调度 `sources/cron.json` 中的定时任务：

- 支持 **0-token `probeCommand`**：先执行轻量探测脚本，仅在探测命中条件时才唤醒 Agent。
- 内置 **30 分钟 `proactive-heartbeat`**：由 `famlr.config.json` 中的 `heartbeat` 控制，支持静默时段（`quietHours`，如 `22:00–08:00`）和无感巡检（`silent: true`）。

### 3. 本地对话（`local`）

供 `famlr send` 与 Web 控制台 Chat 视图使用的内置通道，基于 SQLite `local_chat` 表与 SSE 实时流式推送。

### 4. 遥测自检看门狗（`telemetry`）

通过 `famlr internal source-telemetry` 周期性巡检系统健康度：

- 死信 `effects` 队列记录
- 失败或积压的 `outbox` 出站消息
- 触发源报错或心跳失联
- 长时间卡住的活跃工单
- `logs/daemon.log` 中的异常错误突增

告警通过 `famlr.config.json` 中的 `alertChannel` 投递给 Owner。

## 触发源增删治理

通过 `famlr_configure` 新增或删除自定义触发源受 `policy.sourceCrudApproval`（默认 `require_approval`）约束，防止未审批的外部自动化源被静默接入。
