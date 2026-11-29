# CLI 与环境变量参考

本页列出 `famlr` 的完整命令行指令与 `FAMLR_*` 环境变量。

---

## CLI 命令（`src/cli/`）

| 命令                    | 说明                                                                          |
| :---------------------- | :---------------------------------------------------------------------------- |
| `famlr init`            | 初始化 `<FAMLR_HOME>`（`state.db`、Personal Wiki 模板、`famlr.config.json`）  |
| `famlr start`           | 启动 `famlr` 守护进程、`SourceSupervisor` 与 `famlr-main` 终端会话            |
| `famlr stop`            | 优雅停止运行中的守护进程                                                      |
| `famlr restart`         | 重启守护进程（保留 `Herdr` 中活跃的 Agent 窗格）                              |
| `famlr status`          | 查看守护进程状态、活跃工单与事件源健康状况                                    |
| `famlr ask <prompt>`    | 通过 `local` 源发送问题/指令并等待或流式接收回复                              |
| `famlr web`             | 启动或连接 Web 控制台 HTTP/SSE 服务（默认 `127.0.0.1:3721`）                  |
| `famlr attach [target]` | 交互式接管 `famlr-main` 或指定 `worker-<ticket-id>` 终端窗格                  |
| `famlr tickets`         | 列出工单（支持 `--ended`、`--limit`）或查看工单详情                           |
| `famlr goals`           | 管理长期目标（`list`、`create`、`pause`、`resume`、`achieve`、`cancel`）      |
| `famlr sources`         | 查看或管理已注册的事件源                                                      |
| `famlr policy`          | 查看或更新入站准入策略（`ownerOpenId`、`groupMode`、`groupAllowlist`）        |
| `famlr logs`            | 跟踪或查询 daemon / supervisor / source 结构化日志                            |
| `famlr trace`           | 追踪 触发器 -> 决策 -> 工单 -> Outbox 全链路因果（支持 `--json`）             |
| `famlr doctor`          | 运行环境预检（Node、`herdr`、`PATH` 中的 Driver、`lark-cli`、配置与目录权限） |

---

## 环境变量

| 变量名                       | 默认值     | 说明                                                                        |
| :--------------------------- | :--------- | :-------------------------------------------------------------------------- |
| `FAMLR_HOME`                 | `~/.famlr` | 状态根目录（`state.db`、`famlr.config.json`、`wiki/`、`logs/`、`sources/`） |
| `FAMLR_TERMINAL_HOST`        | `herdr`    | 覆盖 `terminalHost`（`herdr`、`tmux` 或 `null`）                            |
| `FAMLR_DEFAULT_DRIVER`       | `claude`   | 覆盖 `defaultDriver`（`claude`、`codex`、`agy`）                            |
| `FAMLR_ALLOW_TERMINAL_INPUT` | `false`    | 设为 `true` 时允许通过 Web 控制台 `POST /api/herdr/*` 发送终端输入          |
| `FAMLR_HERDR_SESSION`        | —          | 覆盖 `Herdr` 会话名（常用于 `verify-famlr` 隔离测试）                       |
