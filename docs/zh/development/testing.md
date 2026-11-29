# 测试与验证

`famlr` 使用 **Vitest** 运行单元测试与集成测试，并通过隔离环境脚本（`.agents/skills/verify-famlr/scripts/verify-famlr.sh`）对真实编译产物执行端到端验证。

---

## 测试命令一览

| 命令                     | 覆盖范围                            | 说明                                         |
| :----------------------- | :---------------------------------- | :------------------------------------------- |
| `pnpm test`              | 单元与集成测试（`tests/*.test.ts`） | 使用临时目录 SQLite 与 `NullTerminalHost` 桩 |
| `pnpm test:coverage`     | 带 V8 覆盖率报告的单元测试          | 报告输出至 `coverage/`                       |
| `pnpm test:e2e:coverage` | 端到端覆盖率测试                    | 覆盖守护进程、Bus 与 MCP 链路                |
| `pnpm check`             | `typecheck` + `lint` + `test`       | 标准合入前门禁                               |

---

## 隔离端到端验证（`verify-famlr`）

切勿直接用实验分支覆盖日常使用的 `~/.famlr` 目录。请通过 `.agents/skills/verify-famlr/scripts/verify-famlr.sh` 在独立的 `FAMLR_HOME` 与 `FAMLR_HERDR_SESSION` 中验证：

1. **先编译产物**：运行 `pnpm build`，确保 `dist/` 与 `dist/web/` 为最新构建。
2. **初始化隔离环境**：创建临时 `FAMLR_HOME` 与独立 `herdr` 会话。
3. **执行专项冒烟验证**：
   - `smoke-web-mobile` — 使用无头 Chromium 在 `375x812` 移动端视口打开 Web 控制台，校验零横向溢出、卡片高度/长度/脱敏红线，验证真实消息发送 -> SSE 回复渲染，并保存截图（`mobile-*.png`）。
   - 守护进程 + `famlr-mcp` + Driver 派单链路验证。
4. **清理收尾**：执行 `cleanup` 清理临时守护进程、`herdr` 会话与临时目录。

---

## 静态 UX 与隐私护栏

- **`pnpm lint`** 会在 ESLint 检查之外联动 `scripts/check-web-ux.mjs`，拦截移动端布局退化与违规 UX 模式。
- **`node scripts/check-privacy.mjs`** 校验 `git config user.name`/`user.email` 非企业邮箱，并扫描所有已跟踪文件（`git ls-files`），防止内部域名、账号或真实 ID 泄露。
