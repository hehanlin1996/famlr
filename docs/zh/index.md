---
layout: home

hero:
  name: famlr
  text: 常驻个人 Agent 与任务编排器
  tagline: 自托管（BYOC）确定性控制面：将成熟的编程 CLI（claude、codex、agy、traex、pi、dsh）运行在持久化 Herdr 或 tmux 终端中，由 SQLite 微内核与 MCP 桥接可靠调度。
  image:
    src: /images/hero-architecture.jpg
    alt: famlr 四层架构图
  actions:
    - theme: brand
      text: 快速开始
      link: /zh/guide/getting-started
    - theme: alt
      text: 架构设计
      link: /zh/architecture/overview
    - theme: alt
      text: English
      link: /

features:
  - icon: ⚡
    title: 前后台分离编排
    details: 前台 famlr-main 秒回日常对话与偏好记忆，复杂任务派发到独立 work/<ticket-id> 沙盒并行执行，互不阻塞。
  - icon: 🔌
    title: 多驱动与可插拔终端后端
    details: 支持 claude、codex、agy、traex、pi、dsh 六大驱动与分驱动模型路由，跨 Herdr 与 tmux 后端自动同步会话 ID 实现 --resume。
  - icon: 🛡️
    title: 确定性 SQLite 内核
    details: Trigger 幂等去重、EffectsQueue 与 DurableOutbox 持久化投递、0600 Unix Socket 鉴权、以及 Main 漏回自动兜底。
  - icon: 📱
    title: Web 控制台与移动端适配
    details: React + Vite 控制台提供看板、收件箱、目标管理、流式 Markdown 对话、Wiki 编辑器与带默认只读锁的实时终端。
  - icon: 💬
    title: 飞书、定时巡检与自检看门狗
    details: 集成 lark-cli 飞书长连接与交互卡片、带静默时段的 30 分钟主动心跳、以及内置 telemetry 异常自检源。
  - icon: 🧩
    title: ESM 插件扩展体系
    details: 通过 ~/.famlr/plugins 注册自定义触发源、Agent 驱动、终端宿主、告警渠道与声明式 Web 面板。
---

## 控制台预览

![famlr Web 控制台看板](/images/web-board-desktop.png)

```bash
# 一键安装（自动配置 Node >= 24、pnpm、herdr 与 famlr/famlr-mcp）
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash

# 检查环境并启动后台服务与 Web 控制台
famlr doctor
famlr init --owner-open-id <ou_xxx>
famlr start
```
