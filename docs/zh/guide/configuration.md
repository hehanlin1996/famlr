# 配置与个人 Wiki

`famlr` 采用双层配置体系：将**静态基础设施配置**（`famlr.config.json` + `FAMLR_*` 环境变量）与**运行时治理策略**（SQLite `policy`，支持版本历史与秒级回滚）清晰分离。

## 第一层：静态基础设施配置（`famlr.config.json`）

位于 `$FAMLR_HOME/famlr.config.json`（首次 `init` 或 `start` 自动生成）：

```json
{
  "terminalHost": "herdr",
  "defaultDriver": "claude",
  "web": {
    "host": "127.0.0.1",
    "port": 4310,
    "allowTerminalInput": true
  },
  "limits": {
    "maxWorkers": 4,
    "workerTimeoutMs": 1800000,
    "pollIntervalMs": 5000,
    "logRetentionDays": 7
  },
  "heartbeat": {
    "enabled": true,
    "intervalMs": 1800000,
    "quietHours": { "start": "22:00", "end": "08:00" }
  },
  "drivers": {
    "dshProfile": "headless"
  },
  "plugins": []
}
```

常用环境变量覆盖：

- `FAMLR_HOME`：数据根目录（默认 `~/.famlr`）
- `FAMLR_SOCKET`：Unix Socket 路径（默认 `$FAMLR_HOME/famlr.sock`）
- `FAMLR_TERMINAL_HOST`：`herdr` 或 `tmux`
- `FAMLR_WEB_HOST` / `FAMLR_WEB_PORT`：Web 控制台监听地址与端口

## 第二层：运行时治理策略（SQLite `policy`）

可通过 `famlr policy`、Web 控制台 Control 页面或 `famlr_configure` 热更新：

- **`maxConcurrentExecutors`**：最大并行 Worker 槽位数
- **`defaultMainDriver` / `defaultMainModel`**：`famlr-main` 使用的驱动与模型（变更后会在空闲时自动重启生效）
- **`defaultExecutorDriver` / `executorDrivers`**：各 Worker 驱动的启用状态、默认模型与路由描述
- **`acceptMode`**：`auto` | `observe` | `manual`
- **`evalTimeoutMs`**：候选评估超时时间
- **`sourceCrudApproval`**：`require_approval` | `auto`

每次策略修改都会保留不可变版本号，随时可回滚：

```bash
famlr policy history
famlr policy rollback <revision>
```

## Git 托管的个人 Wiki（`~/.famlr/wiki/`）

`famlr-main` 以 `~/.famlr/wiki/` 为工作目录，所有长期记忆以纯文本 Markdown 落盘并受 Git 版本控制：

- `IDENTITY.md`：助手身份与回复风格
- `USER.md`：用户偏好、常用代码库别名、静默时段
- `MEMORY.md`：沉淀的长期事实与工程约定
- `memory/`：按日期记录的情景笔记
- `wiki/`：各项目专题知识库
- `goals/<slug>.md`：由 `famlr_goal` 管理的目标锚点文件
