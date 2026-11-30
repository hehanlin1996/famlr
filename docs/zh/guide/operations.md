# 运维与故障排查

## 崩溃恢复与无损重启

- 全部工单、触发事件、评估状态、出站队列与副作用均持久化在 `~/.famlr/state.db`（SQLite WAL）。
- 执行 `famlr restart` 或 `famlr daemon restart` **不会杀死**已经在 `Herdr` 或 `tmux` 中运行的 Agent 终端。
- 启动时 `FamlrDaemon` 会自动执行 `runCrashRecoverySweep()` 与 `reconcileInterruptedAssignments()`，清理超时评估并自动用 `--resume <sessionId>` 恢复意外退出的 Worker。
- Bus 鉴权令牌持久化在 `runtime/bus-auth.json`，重启 daemon 后存活中的旧终端依然可以正常调用 `famlr_*` MCP 工具。

## 日志、Trace 与实时接管

```bash
# 查看 daemon 与 web 综合状态
famlr status --json

# 追踪指定 trigger / eval / ticket 的全链路事件
famlr trace <id> --json

# 实时查看 daemon、web 或触发源日志
famlr logs daemon -f
famlr logs web --lines 100
famlr sources logs feishu -f

# 实时附着到主协调器或 Worker 终端
famlr attach main
famlr attach <ticket-id>
```

## 常见问题

### `famlr doctor` 提示找不到 `herdr` 或 `famlr-mcp`

请确认 `~/.local/bin` 已加入 `PATH`（或重新执行 `./scripts/install.sh`）。源码运行模式下 `famlr` 也会自动查找同目录 `dist/mcp/bin.js`。

### Worker 卡在交互式确认或需要人工介入

使用 `famlr attach <ticket-id>`，或在 Web 控制台的 **Terminals** 页面解锁只读锁后直接输入。

### 飞书消息收不到

运行 `famlr sources logs feishu --lines 50`，并检查 `lark-cli --profile <profile> event status` 的长连接状态。

## Web 控制台远程访问与信任边界

`famlr web` 默认仅监听回环地址 `127.0.0.1:4310`。由于 Web 服务端持有本地 Bus 管理员凭据，当监听地址改为非回环地址（如 `0.0.0.0`、`::` 或局域网 / Tailscale IP）且未配置独立鉴权令牌时，进程会在启动阶段直接拒绝绑定。远程访问或通过反向代理暴露控制台时，必须通过以下任一方式配置网关令牌：

- `~/.famlr/config.json` 中的 `web.authToken`
- `famlr web start` / `famlr up` 的 `--auth-token <token>` 参数
- 环境变量 `FAMLR_WEB_TOKEN=<token>`

启用令牌后，所有 `/api/*` 路由默认要求 `owner` 鉴权（支持 `Authorization: Bearer <token>`、`X-Famlr-Token: <token>`，或首次访问 `/?token=<token>` 种下的 `HttpOnly; SameSite=Strict` 会话 Cookie）。即便监听 `127.0.0.1` 但置于反向代理之后，也必须配置 `authToken`。

## 投递与崩溃恢复保证边界

Famlr 提供**至少一次（at-least-once）重试 + 显式幂等去重**，不把存在重试窗口的外部副作用包装成“恰好一次”：

- **Daemon 生命周期（`DaemonResourceStack`）**：状态显式收敛为 `idle -> starting -> recovering -> running -> stopping -> stopped | failed`。每项资源在获取当下注册 LIFO 释放回调，半途启动失败会自动回滚锁文件、Token、Socket 与子进程；调度入口统一捕获异常，可恢复异常仅记账并保留下一轮调度，致命存储损坏（`SQLITE_CORRUPT` / `SQLITE_NOTADB`）触发有序停机。
- **Effects 队列（`effects`）**：重启时 `recoverInflight()` 会将崩溃前处于 `running` 的任务重置回 `pending`。若进程在向终端宿主（`Herdr` / `tmux`）投递完 Worker 提示词后、本地尚未落库完成前崩溃，恢复阶段 `SessionManager` 会核对宿主窗格实时状态（`working` / `starting`）与 `assignment.startedAt`，直接补齐本地账本而不会向同一窗格重复注入启动提示词。
- **持久化发件箱（`outbox`）**：入队阶段通过主键 `idempotencyKey` 去重；重启时 `sending` 状态回退为 `pending`。若外部渠道已完成发送、但进程在 `settle('sent')` 落盘前崩溃，重启后会携带同一 `idempotencyKey` 重试一次——支持请求幂等键的下游接口会去重，不支持服务端幂等的外部命令在该极窄崩溃窗口内可能出现一次重复投递。
