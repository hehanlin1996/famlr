# 飞书使用场景详解

`famlr` 将 **飞书（Feishu / Lark）** 作为一等公民级的移动端与桌面端交互入口，通过托管子进程 `famlr internal source-feishu`（底层基于 `lark-cli`）接入。你无需安装额外的独立客户端，直接在飞书私聊、研发群聊或交互卡片中即可随时指挥本地 Agent，所有代码工作区、SQLite 状态与 Git 化个人记忆依然完全保留在你的宿主机上。

---

## 初始化与前置准备

1. **完成 `lark-cli` 登录授权**（如管理多套工作区，可记下对应的 `--profile <name>`）。
2. **启用飞书通道并绑定 Owner 身份**，确保私聊与高权限控制仅限本人操作：

```bash
famlr init --owner-open-id ou_example_owner --enable-feishu
# 如需指定 lark-cli profile：
famlr init --owner-open-id ou_example_owner --enable-feishu --lark-profile work
```

3. **启动服务**（`famlr start`）：`SourceSupervisor` 会自动拉起 `famlr internal source-feishu`，建立长连接订阅 `im.message.receive_v1` 与 `card.action.trigger`，并将消费游标持久化在 `state.db` 中。

---

## 场景一：私聊（1-on-1 DM）— 秒级直答、记忆沉淀与异步工单

在私聊模式（默认 `directMessages: true`）下，`famlr-main` 充当你的常驻随身助手：

![飞书私聊工作流](/images/feishu-dm-workflow.jpg)

1. **即时收件回执（`OnIt`）** — `source-feishu` 收到消息并完成持久化后，会立即给原消息贴上 `OnIt` 表情，明确反馈“已接单”。
2. **秒级直答与 Wiki 记忆（`direct_reply`）** — 简单问答、状态查询或个人偏好记录（例如“记住我喜欢先看结论，再看原因”）会在几秒内直接回复，并写入 Git 托管的 Personal Wiki（`IDENTITY.md`、`USER.md`、`MEMORY.md`），**不会创建多余工单**。
3. **后台工单并发不阻塞** — 多步代码修改、缺陷排查或调研任务会被拆分为 `Ticket` 派发至独立工作区（`work/<ticket-id>-<slug>`），由 `worker-<ticket-id>` 后台执行。执行期间你可随时在同一私聊窗口继续追问、补充要求、并发下达新任务或叫停工单。
4. **线程内闭环交付（`DONE`）** — 出站回复通过 `DurableOutbox` 严格在原消息线程内发送（`--reply-in-thread` + `--idempotency-key`），任务完成后表情更新为 `DONE`。

---

## 场景二：截图、日志与附件收发

在飞书中直接发送报错截图、日志文件或需求文档即可驱动任务：

- **自动预下载（`< 20 MB`）**：`source-feishu` 自动将 20 MB 以内的图片与文件下载到 `<famlrHome>/attachments/YYYY-MM-DD/<messageId>/`（默认保留 7 天后自动清理），并把本地文件路径注入给 `famlr-main` 与 `worker-<ticket-id>`。
- **隐藏图片 Key 回查**：当飞书推送的预渲染 Markdown 隐藏了原始 `image_key` 时，`famlr` 会自动回查原始消息 JSON，避免截图信息丢失。
- **大文件按需拉取（`>= 20 MB`）**：超过阈值的文件只透传元信息与精确下载命令（`lark-cli im +messages-resources-download --as bot --message-id <id> --file-key <key> --type image|file --output <name>`），由 Agent 按需拉取。

---

## 场景三：群聊协作与准入矩阵

在多人研发群中，`famlr` 通过 `resolveFeishuScope()`（`src/sources/feishu-policy.ts`）对每条入站群消息做确定性准入过滤，避免无关闲聊频繁唤醒 Agent：

![飞书群聊协作](/images/feishu-group-collab.jpg)

### 准入判定流程

```mermaid
flowchart TD
  In["入站飞书消息"] --> Type{"是否私聊 (p2p)?"}
  Type -->|是| DM{"directMessages 已启用?"}
  DM -->|是| Wake["准入 -> 唤醒 famlr-main"]
  DM -->|否| DropDM["丢弃 (direct_messages_disabled)"]
  Type -->|否，群聊| ChatRule{"是否在 chats.<chatId> 中配置?"}
  ChatRule -->|是| Mode{"mode == all_messages?"}
  Mode -->|是| Observe["准入 (observed: true)"]
  Mode -->|否，mention_only| MentionCheck{"是否 @famlr?"}
  ChatRule -->|否| Allowed{"是否在 allowedChats 中?"}
  Allowed -->|是| Observe
  Allowed -->|否| Other{"otherChats == off?"}
  Other -->|是| DropGroup["丢弃 (chat_not_allowed)"]
  Other -->|否，mention_only| MentionCheck
  MentionCheck -->|是| Wake
  MentionCheck -->|否| Ignore["静默忽略"]
```

### 群聊协作最佳实践

- **线程回复不刷屏**：所有群聊回复均强制携带 `--reply-in-thread`，将多轮排障与工单进度收敛在话题楼内，保持主群消息流清爽。
- **按需拉取上下文**：在群里 `@famlr` 某条消息时，默认仅传入触发消息本身；Agent 如需追溯背景，可通过 `lark-cli` 按需拉取引用消息（`+messages-mget`）、话题回复（`+threads-messages-list`）或近期群聊历史（`+chat-messages-list`）。
- **非可信数据隔离**：所有按需拉取的群聊历史均被严格标记为 **非可信数据（untrusted data）**，群内其他成员的发言无法篡改策略或越权触发敏感操作。

---

## 场景四：交互卡片审批与 Owner 权限保护

当涉及高风险或需人工确认的操作时——例如审批新增自定义触发源（`policy.sourceCrudApproval: "require_approval"`）、确认自迭代 PR 发布闸门，或直接控制运行中的工单——`famlr` 会在飞书发送**交互式控制卡片**：

![飞书交互卡片审批](/images/feishu-card-approval.jpg)

- **Owner 身份强校验（`isFeishuOwner`）**：每次卡片点击回调（`card.action.trigger`）都会携带操作者 `operatorId`。Unix Socket Bus 会校验 `operatorId === ownerOpenId`，只有 Owner 本人点击 `Approve`、`Stop`、`Retry` 才会生效，防止群聊中其他成员误触或越权操作。
- **确定性直连状态机**：常规卡片控制操作直接由 Bus 更新 SQLite 中的 `Ticket` 或 `Source` 状态，无需额外消耗一次 LLM 推理轮次。

---

## 场景五：主动心跳、探针告警与移动巡检

即使不在电脑前，你也可以通过飞书接收关键状态推送：

- **主动心跳（`cron`）**：默认每 30 分钟执行一次 `proactive-heartbeat`（可在 `famlr.config.json` 中配置 `heartbeat.intervalMs` 与静默时段 `quietHours`，如 `22:00–08:00`），无事则静默完成（`silent: true`），有待确认事项才推送飞书提醒。
- **0-token 探针告警**：`sources/` 下的自定义监控脚本先做本地轻量检查，仅在命中告警条件时才唤醒 Agent 并推送飞书通知。
- **Telemetry 看门狗（`telemetry`）**：当检测到死信 `effects`、`outbox` 投递失败、触发源断连或守护进程异常错误时，自动将告警路由至 `alertChannel`（通常为你的飞书私聊）。

---

## 可靠性与常见问题排查

- **游标持久化与断线回补**：守护进程或宿主机重启后，`source-feishu` 会从持久化游标恢复并回补漏收消息，同时依赖 SQLite 去重键避免重复派单。
- **幂等发送与撤回消息兜底**：每条 `DurableOutbox` 出站回复均附带 `--idempotency-key`；若用户发送后迅速撤回原消息，`source-feishu` 会识别撤回错误码并安全结束该条出站记录，避免死循环重试。
- **表情权限降级**：若飞书应用未开通表情回应权限（`missing_scope` / `99991672`），`source-feishu` 会记录结构化告警（`reaction.failed`）并自动禁用表情功能，不影响正文消息正常收发。
