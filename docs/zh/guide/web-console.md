# Web 控制台与移动端（Poteto-Mode）

`famlr` 内置基于 React + TypeScript + Vite 的本地控制台，默认监听 `http://127.0.0.1:4310`（通过 `famlr start` 或 `famlr web` 启动），支持**中英双语实时切换**与 **SSE 实时推送**。

## 桌面端视图

### 看板与列表（Board）

按「进行中 / 待确认 / 等待中 / 已完成」追踪全部工单，支持按来源或 Goal 过滤，并查看完整执行时间线与操作（停止 / 重试 / 追问）。

![Web 控制台看板](/images/web-board-desktop.png)

### 实时对话（Chat）

直接与 `famlr-main` 对话，支持流式 Markdown 渲染（表格、代码块、列表）及多行输入（`Shift+Enter` 或 `Cmd/Ctrl+Enter` 换行，`Enter` 发送）。

![Web 控制台对话](/images/web-chat-desktop.png)

### Wiki 记忆编辑器

在浏览器中直接浏览、编辑并提交 Git 托管的 `IDENTITY.md`、`USER.md`、`MEMORY.md` 与 `wiki/goals/*.md`。

![Web 控制台 Wiki 编辑器](/images/web-wiki-desktop.png)

### 控制面与插件面板（Control）

热更新运行时 `policy`（最大并发数、默认 Worker 驱动、接单模式）、启停触发源、查看平台运行态信息及插件注册的 `webPanels`。

![Web 控制台控制面](/images/web-control-desktop.png)

### 实时 Herdr 终端（Terminals）

通过 SSE `pane-delta` 流式渲染各 Agent 终端画面。终端默认开启**只读锁（Read-Only Lock）**防止误触输入，需要人工接管时可显式解锁键入。

---

## 移动端体验（Poteto-Mode）

针对手机竖屏（`375×812`）深度优化：侧边栏自动收起为抽屉菜单，卡片高度紧凑且零横向溢出，支持随时在手机上处理 `attention` 阻塞工单或直接对话：

| 移动端收件箱（待确认）                        | 移动端对话                                 |
| --------------------------------------------- | ------------------------------------------ |
| ![移动端收件箱](/images/web-mobile-inbox.png) | ![移动端对话](/images/web-mobile-chat.png) |
