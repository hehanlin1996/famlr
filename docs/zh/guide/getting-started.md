# 快速开始

`famlr` 运行在你自己的开发机或云主机（BYOC）上，直接复用你已登录和配置好的编程 Agent CLI。

## 环境前置要求

- **操作系统**：Linux 或 macOS
- **Node.js**：`>= 24.0.0`（使用内置 `node:sqlite`）
- **pnpm**：包管理器
- **终端宿主**：`herdr`（默认）或 `tmux`（需在 `PATH` 中）
- **编程 Agent CLI**（至少安装其中一个）：`claude`、`codex`、`agy`、`traex`、`pi` 或 `dsh`
- **可选**：已完成认证的 `lark-cli`（用于飞书消息与卡片交互）

## 安装方式

### 方式一：一键安装脚本（推荐）

```bash
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash
```

或在本地仓库根目录执行：

```bash
./scripts/install.sh
```

安装脚本会自动检查并配置 Node.js >= 24、`pnpm`、`herdr`，构建产物并将 `famlr` 与 `famlr-mcp` 软链到 `~/.local/bin`。

### 方式二：源码构建

```bash
git clone https://github.com/hehanlin1996/famlr.git
cd famlr
pnpm install
pnpm build
```

## 环境自检（`famlr doctor`）

运行 `famlr doctor` 检查核心依赖、可用 Agent 驱动和工作区状态：

```bash
famlr doctor
# 输出 JSON 供脚本解析：
famlr doctor --json
```

## 初始化工作区（`famlr init`）

初始化 `~/.famlr`（可通过 `--home <dir>` 指定隔离目录）：

```bash
# 仅本地 CLI / Web 控制台使用
famlr init --owner-open-id <ou_xxx>

# 同时启用飞书长连接
famlr init --owner-open-id <ou_xxx> --enable-feishu --lark-profile <profile>
```

初始化后会生成：

- `~/.famlr/state.db`（SQLite WAL 状态库）
- `~/.famlr/famlr.config.json`（静态基础设施配置）
- `~/.famlr/wiki/`（Git 托管的个人记忆与目标索引）

## 启动并发送第一条指令

```bash
# 一键启动后台 daemon 与 Web 控制台（默认 http://127.0.0.1:4310）
famlr start

# 查看统一服务状态
famlr status

# 向 famlr-main 发送轻量对话（直接回复并写入记忆）
famlr send "记住：以后所有汇报先给结论，再列依据。" --thread chat-1

# 派发后台任务（自动创建 Ticket 并由独立 Worker 执行）
famlr send "排查 /workspace/demo/app 的接口错误码并输出修复建议。" --thread chat-1
```

## 下一步

- 阅读 [核心概念](/zh/guide/concepts) 了解前台协调器与后台 Worker 的协作机制。
- 查看 [Web 控制台与移动端](/zh/guide/web-console) 了解实时看板与终端控制。
- 配置 [触发源与飞书接入](/zh/guide/sources)。
