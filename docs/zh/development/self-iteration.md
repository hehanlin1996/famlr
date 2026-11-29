# 自迭代工作流（Self-Iteration）

`famlr` 内置闭环 **自迭代工作流**（`.agents/skills/famlr-self-iterate/`），使其能够在隔离工作区中诊断自身缺陷、编写修复、验证真实编译产物，并在自动回滚保护下安全重启生产守护进程。

---

## 闭环生命周期

```mermaid
flowchart LR
  Alert["Telemetry 告警 / 缺陷反馈"] --> Ticket["派发工单 (work/<id>)"]
  Ticket --> Fix["实现修复并运行 pnpm check"]
  Fix --> Verify["在隔离 Home 中执行 verify-famlr"]
  Verify --> Gate["Owner 审批闸门 (PR / 卡片)"]
  Gate --> Release["安全发布与守护进程重启"]
  Release -->|健康检查失败| Rollback["自动回滚至上一稳定版本"]
  Release -->|健康通过| Done["标记工单完成"]
```

### 关键安全保障

1. **隔离开发与验证** — 所有改动均在工单工作区（`work/<ticket-id>-<slug>`）及临时 `FAMLR_HOME`（`verify-famlr`）中完成，实验阶段绝不污染运行中的 `~/.famlr`。
2. **Owner 审批闸门** — 代码合并与生产发布前必须经过 Owner 显式确认。
3. **安全发布与自动回滚** — 发布脚本构建 `dist/`、重启守护进程并执行健康检查；一旦启动或探活失败，立即回滚到上一个可用版本。
4. **Telemetry 看门狗（`src/sources/telemetry/`）** — 持续监测运行异常并在超出阈值时生成诊断触发器。
