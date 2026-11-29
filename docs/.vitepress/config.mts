import { defineConfig } from 'vitepress'
import { withMermaid } from 'vitepress-plugin-mermaid'

export default withMermaid(
  defineConfig({
    title: 'famlr',
    description: 'Always-on Personal Agent & Task Orchestrator',
    base: '/famlr/',
    outDir: '../dist/docs',
    cacheDir: '../node_modules/.vitepress-cache',
    cleanUrls: true,
    lastUpdated: true,

    head: [
      ['meta', { name: 'theme-color', content: '#6366f1' }],
    ],

    themeConfig: {
      search: {
        provider: 'local',
      },
      socialLinks: [
        { icon: 'github', link: 'https://github.com/hehanlin1996/famlr' },
      ],
    },

    locales: {
      root: {
        label: 'English',
        lang: 'en-US',
        themeConfig: {
          nav: [
            { text: 'Guide', link: '/guide/getting-started' },
            { text: 'Architecture', link: '/architecture/overview' },
            { text: 'Modules', link: '/modules/' },
            { text: 'Development', link: '/development/contributing' },
            { text: 'Reference', link: '/reference/cli-and-env' },
          ],
          sidebar: {
            '/guide/': [
              {
                text: 'User Guide',
                items: [
                  { text: 'Getting Started', link: '/guide/getting-started' },
                  { text: 'Core Concepts', link: '/guide/concepts' },
                  { text: 'Comparison', link: '/guide/comparison' },
                  { text: 'CLI Usage', link: '/guide/cli' },
                  { text: 'Web Console & Mobile', link: '/guide/web-console' },
                  { text: 'Sources & Triggers', link: '/guide/sources' },
                  { text: 'Feishu Scenarios', link: '/guide/feishu' },
                  { text: 'Configuration & Wiki', link: '/guide/configuration' },
                  { text: 'Operations & Troubleshooting', link: '/guide/operations' },
                ],
              },
            ],
            '/architecture/': [
              {
                text: 'Architecture',
                items: [
                  { text: 'System Overview', link: '/architecture/overview' },
                  { text: 'Data Flow & State Machines', link: '/architecture/data-flow' },
                  { text: 'Security & Trust Boundaries', link: '/architecture/security' },
                  { text: 'Drivers & Terminal Hosts', link: '/architecture/drivers-and-terminals' },
                ],
              },
            ],
            '/modules/': [
              {
                text: 'Modules',
                items: [
                  { text: 'Module Map & Boundaries', link: '/modules/' },
                  { text: 'Core & Store', link: '/modules/core-and-store' },
                  { text: 'Daemon, Bus & MCP', link: '/modules/daemon-bus-mcp' },
                  { text: 'Agent & Sources', link: '/modules/agent-and-sources' },
                  { text: 'Web, Config & Plugins', link: '/modules/web-config-plugins' },
                ],
              },
            ],
            '/development/': [
              {
                text: 'Development',
                items: [
                  { text: 'Contributing & Gates', link: '/development/contributing' },
                  { text: 'Plugin Development', link: '/development/plugins' },
                  { text: 'Testing & Verification', link: '/development/testing' },
                  { text: 'Self-Iteration Workflow', link: '/development/self-iteration' },
                ],
              },
            ],
            '/reference/': [
              {
                text: 'Reference',
                items: [
                  { text: 'CLI & Environment', link: '/reference/cli-and-env' },
                  { text: 'MCP Tools & Web API', link: '/reference/mcp-and-api' },
                ],
              },
            ],
          },
          footer: {
            message: 'Self-hosted Always-on Personal Agent & Task Orchestrator',
            copyright: 'MIT License · famlr',
          },
        },
      },
      zh: {
        label: '简体中文',
        lang: 'zh-CN',
        link: '/zh/',
        description: '常驻个人 Agent 与任务编排器',
        themeConfig: {
          nav: [
            { text: '用户指南', link: '/zh/guide/getting-started' },
            { text: '架构设计', link: '/zh/architecture/overview' },
            { text: '模块详解', link: '/zh/modules/' },
            { text: '开发文档', link: '/zh/development/contributing' },
            { text: '参考手册', link: '/zh/reference/cli-and-env' },
          ],
          sidebar: {
            '/zh/guide/': [
              {
                text: '用户指南',
                items: [
                  { text: '快速开始', link: '/zh/guide/getting-started' },
                  { text: '核心概念', link: '/zh/guide/concepts' },
                  { text: '竞品与生态对比', link: '/zh/guide/comparison' },
                  { text: 'CLI 使用手册', link: '/zh/guide/cli' },
                  { text: 'Web 控制台与移动端', link: '/zh/guide/web-console' },
                  { text: '触发源与渠道接入', link: '/zh/guide/sources' },
                  { text: '飞书使用场景详解', link: '/zh/guide/feishu' },
                  { text: '配置与个人 Wiki', link: '/zh/guide/configuration' },
                  { text: '运维与故障排查', link: '/zh/guide/operations' },
                ],
              },
            ],
            '/zh/architecture/': [
              {
                text: '架构设计',
                items: [
                  { text: '四层总体架构', link: '/zh/architecture/overview' },
                  { text: '全链路数据流与状态机', link: '/zh/architecture/data-flow' },
                  { text: '安全与权限边界', link: '/zh/architecture/security' },
                  { text: '多驱动与终端后端', link: '/zh/architecture/drivers-and-terminals' },
                ],
              },
            ],
            '/zh/modules/': [
              {
                text: '模块详解',
                items: [
                  { text: '模块依赖与边界', link: '/zh/modules/' },
                  { text: 'Core 与 Store', link: '/zh/modules/core-and-store' },
                  { text: 'Daemon、Bus 与 MCP', link: '/zh/modules/daemon-bus-mcp' },
                  { text: 'Agent 与 Sources', link: '/zh/modules/agent-and-sources' },
                  { text: 'Web、Config 与 Plugins', link: '/zh/modules/web-config-plugins' },
                ],
              },
            ],
            '/zh/development/': [
              {
                text: '开发文档',
                items: [
                  { text: '贡献指南与质量门禁', link: '/zh/development/contributing' },
                  { text: '插件开发指南', link: '/zh/development/plugins' },
                  { text: '测试与端到端验证', link: '/zh/development/testing' },
                  { text: '自迭代闭环工作流', link: '/zh/development/self-iteration' },
                ],
              },
            ],
            '/zh/reference/': [
              {
                text: '参考手册',
                items: [
                  { text: 'CLI 与环境变量', link: '/zh/reference/cli-and-env' },
                  { text: 'MCP 工具与 Web API', link: '/zh/reference/mcp-and-api' },
                ],
              },
            ],
          },
          outline: { label: '本页目录' },
          docFooter: { prev: '上一页', next: '下一页' },
          lastUpdated: { text: '最后更新' },
          footer: {
            message: '自托管常驻个人 Agent 与任务编排器',
            copyright: 'MIT License · famlr',
          },
        },
      },
    },
  }),
)
