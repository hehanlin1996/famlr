# Agent 运行时与事件源（`src/agent/`、`src/sources/`）

本页介绍包裹编码 CLI 并将 `famlr` 连接到外部世界的两个核心子系统：

- **`src/agent/`** — Driver 定义、终端宿主、会话管理与动态 Prompt 组装。
- **`src/sources/`** — 内置事件源（`local`、`cron`、`feishu`、`telemetry`）与源策略适配器。

---

## Agent 子系统（`src/agent/`）

```text
src/agent/
├── driver.ts             # Driver 类型与公共辅助逻辑
├── drivers/              # claude、codex、agy 驱动实现
├── prompt-composer.ts    # 按角色组装系统与轮次 Prompt
├── session/              # MainSession、ExecutorSession 生命周期与恢复
├── terminal/             # HerdrTerminalHost、TmuxTerminalHost、NullTerminalHost
└── terminal-host.ts      # TerminalHost 接口与工厂方法
```

### Driver 抽象（`src/agent/driver.ts`、`src/agent/drivers/`）

每个编码 CLI（`claude`、`codex`、`agy`）都通过 Driver 定义封装以下能力：

- 可执行文件名与宿主机 `PATH` 校验（供 `famlr doctor` 与派单前预检使用）。
- 非交互/恢复执行所需的 CLI 参数，以及 `famlr-mcp` 服务注册参数。
- 按 Driver 隔离的会话 ID 管理，确保 `main` 与 `worker-<ticket-id>` 在守护进程重启后恢复时不会混用不兼容的 Driver 状态。
- 模型覆盖支持（通过 `executorDrivers` 配置或派单时指定 `model`）。

### Prompt 组装器（`src/agent/prompt-composer.ts`）

`prompt-composer.ts` 按以下来源组装结构化上下文：

- 角色核心指令（区分 `famlr-main` 与 `worker-<ticket-id>`）。
- Personal Wiki 身份与记忆文件（`IDENTITY.md`、`USER.md`、`MEMORY.md`）。
- 活跃工单/目标摘要、会话线程上下文及最近触发器元数据。
- 插件注册的 Prompt 注入项（来自 `PluginRegistry` 的 `PromptContribution`）。

### 会话与终端宿主（`src/agent/session/`、`src/agent/terminal/`）

- **Main 会话** — 运行在 `famlr-main` 终端窗格中的常驻路由会话。
- **Executor 会话** — 按工单派发的 `worker-<ticket-id>` 会话，运行在独立工作区（`work/<ticket-id>-<slug>`）。
- **终端宿主** — `HerdrTerminalHost`（默认，基于 `herdr` 窗格与 `herdr-ctl`）、`TmuxTerminalHost`（可选 tmux 后端）以及 `NullTerminalHost`（无头测试桩）。

---

## 事件源子系统（`src/sources/`）

```text
src/sources/
├── local.ts              # 本地 CLI 对话 / ask 事件源
├── cron.ts               # Cron 调度与心跳入口
├── cron/                 # Cron 表达式与定时器辅助模块
├── feishu.ts             # 飞书 lark-cli 长连接消费者
├── feishu-policy.ts      # 飞书 SourceAdapter（@提及 / 私聊 / 群聊矩阵）
├── feishu/               # 飞书客户端、卡片、表情回应与媒体工具
└── telemetry/            # 遥测源与健康告警集成
```

### 内置事件源

| Source ID   | 模块                     | 传输方式                             | 核心职责                                  |
| :---------- | :----------------------- | :----------------------------------- | :---------------------------------------- |
| `local`     | `src/sources/local.ts`   | Unix Socket / `famlr ask` / Web Chat | 本地终端与 Web 控制台对话入口             |
| `cron`      | `src/sources/cron.ts`    | 进程内定时循环                       | 定时提醒、周期任务与心跳触发              |
| `feishu`    | `src/sources/feishu.ts`  | `lark-cli` 流式事件消费              | 飞书私聊/群聊消息、交互卡片回调、表情反馈 |
| `telemetry` | `src/sources/telemetry/` | 本地运行指标 / 看门狗                | 阈值告警与自迭代异常检测                  |

### 飞书策略适配器（`src/sources/feishu-policy.ts`）

`feishuSourceAdapter` 实现 `SourceAdapter` 接口，在唤醒 `famlr-main` 前依据持久化 `PolicyConfig` 对入站飞书事件做策略判定：

- **Owner 校验** — 校验 `ownerOpenId`，限制高权限卡片动作与私聊准入。
- **群聊准入** — 执行 `groupMode`（`mention`、`allowlist`、`all`）及 `groupAllowlist` 规则。
- **出站交互** — 发送话题回复、交互控制卡片，以及 `OnIt` / `DONE` 表情反馈。

### 自定义探针源

放置在 `<FAMLR_HOME>/sources/` 下的用户自定义探针脚本会作为 `SourceRecord` 注册到 SQLite（`state.db`）并由 `SourceSupervisor` 统一托管，仅在命中条件时才唤醒 `famlr-main`。
