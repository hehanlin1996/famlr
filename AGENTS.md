## Code Quality & Linting

- 每次修改代码后必须运行 `lint` 脚本，并修复所有报错。
- 严禁修改 `eslint.config.mjs` 来降级、放宽或关闭任何规则。
- 严禁通过添加 `eslint-disable`、`@ts-ignore`、`@ts-expect-error` 或 `as any` 绕过静态检查。

## Mobile Web & Poteto-Mode Verification (DoD)

- 任何涉及 `web/`、`src/web/` 或消息投递链路的改动，完成前必须执行：
  1. `pnpm build && pnpm lint`（含 `scripts/check-web-ux.mjs` 静态 UX 护栏）。
  2. 在隔离环境中运行 `.agents/skills/verify-famlr/scripts/verify-famlr.sh smoke-web-mobile --env <verify.env>`（375x812 触控视口、无横向溢出、卡片高度/长度/脱敏红线、真实端到端消息发送→SSE 回复渲染），并目视检查生成的 `$EVIDENCE_DIR/web-mobile/mobile-*.png` 截图后方可 `cleanup` 收尾。

## Architecture, Skills & Test Isolation

- 运行时对 Agent 生效的 Skill 统一维护在 `skills/`（通过 `projectRuntimeSkills` 在启动时动态软链投影至各 Agent 原生发现目录并用 `.git/info/exclude` 保持 Git 干净）；IDE 开发期如需共用，在 `.agents/skills/` 建相对软链指向 `../../skills/<name>`。
- Web 与服务端交互必须面向通用宿主抽象 `HostSessionBridge` 与 `/api/hosts/*` 接口，禁止在 `web/src/` 中硬编码 `/api/herdr/`。
- 所有单测与 E2E 测试必须通过 `tests/vitest-setup.ts` 隔离 `FAMLR_HERDR_SESSION` 与 `FAMLR_HOME`/`FAMLR_SOCKET`，严禁向仓库根目录（`process.cwd()`）写入任何临时文件（`.png`/`.db`/`.sock`/`.log`）。
