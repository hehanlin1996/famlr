# 多驱动与终端后端

`famlr` 将**Agent CLI 的启动参数与配置协议**（`AgentDriver`）与**PTY 终端面板管理**（`TerminalHost`）解耦。

## 支持的 Agent 驱动

| 驱动     | CLI 命令 | MCP 注入方式                                | 生命周期回调                                       | 会话恢复                              |
| -------- | -------- | ------------------------------------------- | -------------------------------------------------- | ------------------------------------- |
| `claude` | `claude` | `--mcp-config mcp.json --strict-mcp-config` | `--settings hooks.json`（`Stop` / `Notification`） | `--session-id <id>` / `--resume <id>` |
| `codex`  | `codex`  | `-c mcp_servers.famlr.*`                    | `-c notify=[...]`                                  | `codex resume <id>`                   |
| `agy`    | `agy`    | `.agents/plugins/famlr/mcp_config.json`     | `.agents/plugins/famlr/hooks.json`                 | `--resume <id>`                       |
| `traex`  | `traex`  | 工作区 MCP 配置                             | 生命周期 Hook                                      | `--resume <id>`                       |
| `pi`     | `pi`     | 扩展 MCP 配置                               | 生命周期 Hook                                      | 会话恢复                              |
| `dsh`    | `dsh`    | 无头 Profile（`drivers.dshProfile`）        | 生命周期 Hook                                      | 会话恢复                              |

### 动态驱动选择与模型路由

- `famlr-main` 使用 `policy.defaultMainDriver` 与 `policy.defaultMainModel`；策略更新后会在当前轮次结束空闲时自动热重启切换。
- 接单或派单时 `famlr-main` 可在 `famlr_decide_candidate`（`decision.kind: 'accept'`）或 `famlr_dispatch_ticket` 中按任务特性指定 `driver`、`model` 与 `repo`，由 `validateExecutorRouteDriver()` 校验策略启用状态与宿主机 `PATH` 可用性。
- `findSavedSessionId()` 按驱动隔离保存 `sessionId`，避免跨驱动误用会话 ID。

## 终端宿主后端

- **`HerdrHost`（`terminalHost: "herdr"`，默认）**：
  - 所有面板运行在 `herdr --session famlr` 中。
  - 原生支持 `agent get/state/start/prompt`、`pane list/read` 以及 Web 控制台实时 `pane-delta` 流式终端。
- **`TmuxHost`（`terminalHost: "tmux"`）**：
  - 标准 `tmux` 备选后端，适用于仅安装了 `tmux` 的无头服务器环境。
