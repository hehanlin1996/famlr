# 参与贡献（Contributing）

感谢关注并参与 `famlr` 开发！本指南说明本地开发环境搭建、代码规范以及 Pull Request 提交要求。

---

## 本地开发环境

### 前置依赖

- **Node.js** `>= 22`（推荐 LTS / v24）
- **pnpm** `>= 9`
- **Herdr**（单元测试非必需，运行真实终端宿主集成测试时需要）

### 安装与构建

```bash
git clone https://github.com/hehanlin1996/famlr.git
cd famlr
pnpm install
pnpm build
```

该命令会同时编译 TypeScript 服务端（`tsc` -> `dist/`）与 React/Vite Web 前端（`web/` -> `dist/web/`）。

---

## 常用校验命令

提交 PR 前请确保以下命令全部通过：

```bash
# 类型检查与编译构建
pnpm build

# ESLint（零警告要求，含 UX 护栏检查）
pnpm lint

# 单元测试
pnpm test

# 完整检查（typecheck + lint + test）
pnpm check

# 隐私与邮箱自检
node scripts/check-privacy.mjs

# 构建 Wiki 文档站点
pnpm docs:build
```

---

## 编码规范（强制执行）

1. **禁止修改 ESLint 规则** — 严禁修改 `eslint.config.mjs` 来降级、放宽或关闭任何规则。
2. **禁止绕过静态检查** — 严禁使用 `eslint-disable`、`@ts-ignore`、`@ts-expect-error` 或 `as any`。
3. **变更聚焦** — 每个 PR 只聚焦单一功能、修复或文档改进。
4. **禁止提交敏感信息** — 严禁提交真实密钥、飞书 ID 或公司/个人隐私痕迹（可通过 `node scripts/check-privacy.mjs` 自检）。
5. **Web 与移动端 UX 验收标准** — 任何涉及 `web/`、`src/web/` 或消息投递链路的改动，均需通过 `pnpm build && pnpm lint` 及移动端视口（`375x812`、无横向溢出、SSE 端到端回复渲染）验证。

---

## Pull Request 流程

1. 基于 `master` 创建特性分支。
2. 完成代码改动，并在 `tests/` 中补充或更新对应测试。
3. 确认 `pnpm check` 与 `node scripts/check-privacy.mjs` 全部通过。
4. 提交 Pull Request，清晰说明改动动机（Why）与验证结果（How）。
