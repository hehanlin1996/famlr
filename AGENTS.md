## Code Quality & Linting

- 每次修改代码后必须运行 `lint` 脚本，并修复所有报错。
- 严禁修改 `eslint.config.mjs` 来降级、放宽或关闭任何规则。
- 严禁通过添加 `eslint-disable`、`@ts-ignore`、`@ts-expect-error` 或 `as any` 绕过静态检查。

## Mobile Web & Poteto-Mode Verification (DoD)

- 任何涉及 `web/`、`src/web/` 或消息投递链路的改动，完成前必须执行：
  1. `pnpm build && pnpm lint`（含 `scripts/check-web-ux.mjs` 静态 UX 护栏）。
  2. 在隔离环境中运行 `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-mobile --env <verify.env>`（375x812 触控视口、无横向溢出、卡片高度/长度/脱敏红线、真实端到端消息发送→SSE 回复渲染），并目视检查生成的 `$EVIDENCE_DIR/web-mobile/mobile-*.png` 截图后方可 `cleanup` 收尾。
