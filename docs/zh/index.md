---
layout: home

hero:
  name: famlr
  text: 真正属于自己的 24h Personal Agent
  tagline: 不是云端黑盒聊天框，而是 24 小时跑在自己机器上、基于 Codex / Claude Code 打造、100% 复用 AGENTS.md + Skills、支持 Main-Worker 异步工单与长期目标跟进的随身伙伴。
  image:
    src: /images/hero-architecture.jpg
    alt: famlr Personal Agent 架构主视觉
  actions:
    - theme: brand
      text: 快速开始
      link: /zh/guide/getting-started
    - theme: alt
      text: 飞书使用场景
      link: /zh/guide/feishu
    - theme: alt
      text: English
      link: /

features:
  - icon: 1️⃣
    title: 基于 Codex / Claude Code，资产 100% 复用
    details: 直接驱动本机 claude、codex 等编码 CLI，天然继承现有项目里的 AGENTS.md 与攒下来的全部 Skills，零迁移成本，平时怎么调教现在照样生效。
  - icon: 2️⃣
    title: Main-Worker 异步架构，聊天干活两不误
    details: 前台 Main 常驻随时秒回直聊，复杂需求自动拆成工单（Ticket）派给后台独立 Worker 并发执行，后台跑代码时前台照样追问加需求，完全不阻塞。
  - icon: 3️⃣
    title: 不止单次任务，长期跟进你的目标
    details: 除了用工单盯紧每个任务的完整生命周期，还内置 Goals（长期目标）+ 主动心跳巡检，跨天、跨周持续推进长期事项，不再“聊完就忘”。
  - icon: 4️⃣
    title: 飞书群直接 @ 派活，Web 看板全局盯进度
    details: 手机在飞书私聊或研发群直接 @famlr 甩需求、发截图，线程内回复不刷屏，关键操作发仅限本人可点的审批卡片；打开 Web 控制台一屏看清所有工单与日志。
  - icon: 5️⃣
    title: 记忆全部沉淀在自己机器上
    details: 偏好、决策与长期上下文全部沉淀为本地 Git 托管的 Markdown Personal Wiki，代码和 SQLite 状态库 100% 留在自己电脑，透明、可控、随时可查可回滚。
  - icon: 🧩
    title: 确定性微内核与 ESM 插件扩展
    details: 基于 SQLite WAL、持久化 Outbox、0600 Unix Socket 总线与 Herdr / tmux 双终端宿主，断线重启不丢现场，支持 ESM 插件扩展。
---

## 产品宣传视频

<video controls playsinline preload="metadata" poster="/images/hero-architecture.jpg" style="width: 100%; border-radius: 12px; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14);">
  <source src="/videos/famlr-promo.mp4" type="video/mp4" />
</video>

## 核心优势与解决的痛点

一直想要一个 **真正属于自己的 Personal Agent** —— 不是云端黑盒聊天框，而是 24 小时跑在自己机器上、懂你习惯、能替你长期推进事情的随身伙伴：

![Main-Worker 异步双平面编排](/images/concept-orchestration.jpg)

### 飞书群里直接 `@` 派活，Web 看板全局盯进度

在飞书私聊或研发群里直接 `@famlr` 派活、发报错截图，关键操作通过 **Owner 专属审批卡片** 把关；打开本地 Web 控制台（桌面与手机自适应），所有工单状态、目标、对话与终端日志一目了然：

![飞书群聊直接 @ 派活](/images/feishu-group-collab.jpg)

![famlr Web 工单看板](/images/web-board-desktop.png)

## 快速开始

```bash
# 一键安装（自动配置 Node >= 24、pnpm、herdr 与 famlr/famlr-mcp）
curl -fsSL https://raw.githubusercontent.com/hehanlin1996/famlr/master/scripts/install.sh | bash

# 检查环境并启用飞书通道、启动后台服务与 Web 控制台
famlr doctor
famlr init --owner-open-id <ou_xxx> --enable-feishu
famlr start
```
