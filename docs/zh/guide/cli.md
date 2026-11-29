# CLI 使用手册

所有命令均支持 `--home <dir>`（或环境变量 `FAMLR_HOME`），用于指定或隔离运行目录（默认 `~/.famlr`）。

## 统一服务启停

同时管理后台 `daemon` 与 `web` 控制台：

```bash
famlr start                       # 后台同时启动 daemon 与 Web 控制台
famlr stop                        # 停止 Web 控制台与 daemon
famlr restart                     # 重启全部服务
famlr status [--json]             # 查看运行状态、PID、访问地址与活跃工单
```

## 独立控制 Daemon 与 Web

```bash
famlr daemon start [--foreground]
famlr daemon stop
famlr daemon restart
famlr daemon status

famlr web [--foreground] [--host <host>] [--port <port>]
famlr web stop
famlr web status
```

## 发送消息

```bash
# 发送消息并等待结果
famlr send "帮我总结今天的提交记录。" --thread chat-1

# 异步投递不等待
famlr send "跑一遍完整测试。" --no-wait --timeout 10000
```

## 工单与目标管理

```bash
famlr tickets list
famlr tickets show <ticket-id>
famlr tickets stop <ticket-id>
famlr tickets retry <ticket-id>

famlr goals list
famlr goals show <goal-id-or-slug>
famlr goals pause <goal-id-or-slug>
famlr goals resume <goal-id-or-slug>
famlr goals close <goal-id-or-slug>
```

## 触发源、策略与可观测性

```bash
famlr sources list
famlr sources show <source-id>
famlr sources logs <source-id> [--lines 50] [-f]
famlr sources enable <source-id>
famlr sources disable <source-id>

famlr policy show
famlr policy pause
famlr policy resume
famlr policy history
famlr policy rollback <revision>

famlr trace [<id>] [--limit 20] [--json]
famlr logs [daemon | web | <source-id>] [--lines 100] [-f]
famlr attach [main | <ticket-id>]
```

## 环境诊断

```bash
famlr doctor [--json]
```
