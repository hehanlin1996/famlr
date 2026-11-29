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
