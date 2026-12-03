# 四层总体架构

`famlr` 采用严格的四层架构，将确定性的状态机与持久化控制面，与非确定性的 LLM 推理执行面彻底分离。

![famlr 四层架构图](/images/hero-architecture.jpg)

## 总体架构图

```mermaid
flowchart TB
  subgraph L1["1. 外部触发源层 (SourceSupervisor)"]
    S_Local["local (CLI / Web 对话)"]
    S_Feishu["feishu (lark-cli 长连接)"]
    S_Cron["cron (定时任务 / 30m 心跳)"]
    S_Tel["telemetry (自检看门狗)"]
  end

  subgraph L2["2. 确定性控制面 (famlr daemon)"]
    Bus["Unix Socket Bus (famlr.sock, 0600)"]
    Engine["Core Engine (Intake · Eval · Tickets · Replies)"]
    Effects["EffectsQueue & DurableOutbox"]
  end

  subgraph L3["3. Agent 执行面 (TerminalHost × AgentDriver × MCP)"]
    Host["HerdrHost / TmuxHost"]
    Main["famlr-main (前台协调器)"]
    Exec["worker-<ticketId> (隔离工作区)"]
    MCP["famlr-mcp + Stop/Notify Hooks"]
  end

  subgraph L4["4. 存储与记忆层 ($FAMLR_HOME)"]
    DB[("state.db (SQLite WAL)")]
    FS["wiki/ (Git) · work/ · sources/ · plugins/"]
  end

  S_Local & S_Feishu & S_Cron & S_Tel <-->|"Triggers / Outbox"| Bus
  Bus <--> Engine
  Engine <--> DB
  Engine <--> Effects
  Effects -->|"Deliver / Spawn"| Host
  Host --> Main & Exec
  Main & Exec -->|"famlr_decide_candidate / famlr_reply / famlr_complete"| MCP
  MCP --> Bus
  Main & Exec <--> FS
```

## 核心设计原则

1. **告别脆弱的终端抓屏**：Agent 全部通过正交强类型 `famlr-mcp` 工具（`famlr_decide_candidate`、`famlr_dispatch_ticket`、`famlr_reply`、`famlr_progress`、`famlr_complete`、`famlr_handback`、`famlr_wiki_save`、`famlr_context` 等）与生命周期 Hook 反向回调控制面。
2. **确定性持久化**：所有 Trigger、Eval、Ticket 变更、副作用队列和 Outbox 消息均在 SQLite WAL 事务内原子落盘。
3. **严格的模块边界**：由 ESLint `ts/no-restricted-imports` 与 `scripts/check-structure.mjs` 强制约束（`src/` 与 `web/src/` 下每个子目录最多 15 个源文件）。
4. **最小权限本地总线**：`BusServer` 监听 `0600` Unix Domain Socket，并按 `admin`（Main/CLI/Web）与 `executor`（Worker）角色隔离权限。
