> **源码优先兜底条款（Code-Precedence Clause）**：当本文件任何描述与仓库现有源码、测试或门禁配置冲突时，一律以现有源码为准（Trust the source code when conflicts arise），并同步修正或删除过期条目。

## 1. 架构红线与契约网关

<!-- 原因与日期：2026-12 复盘 Issue #57，仅靠静态 Schema 文件而未绑定收发端会导致 HTTP 200 字段漂移与前端渲染 undefined -->

- **端到端契约闭环**：新增或修改 Web API 时，必须按单向无环顺序维护 `src/shared/web-dto-schemas.ts` → `src/shared/web-response-schemas.ts` → `src/shared/web-contract.ts`（禁止反向 import 触发 ESM 暂时性死区），在 `src/web/routes.ts` 的 `WEB_ROUTES` 中显式绑定 `responseSchema`，并在前端通过 `web/src/api.ts` 的 `apiFetch(url, Schema, init)` 或 SSE Schema `.safeParse()` 校验；`scripts/check-contracts.mjs` 会阻断死 Schema 与裸泛型强转。
- **分层解耦边界**：`src/web/` 仅做纯 Bus/Host 代理（禁引 `cli`/`sources`/`store`/`agent` 运行时），`src/store/` 仅封装 SQLite（禁引 `core` 运行时，统一用 `src/store/sqlite-rows.ts` 读取列值），`web/src/` 统一面向 `/api/hosts/*` 通信（禁硬编码 `/api/herdr/`）。

<!-- 原因与日期：2026-12 纵深安全加固，回环无口令模式仍受跨站表单/no-cors 与 DNS Rebinding 威胁，且 >120 字节路径会切换哈希 Socket -->

- **安全与长路径不变量**：非回环绑定必须配置鉴权 Token；状态变更接口受 `src/shared/permissions.ts`（`Origin`/`Sec-Fetch-Site`/`Host`）与 `src/web/http-utilities.ts`（拒绝表单 `415`）双重保护；解析守护进程 `bus.token` 必须经由 `src/daemon/auth-tokens.ts` 兼容超长 `FAMLR_HOME` 哈希 Socket。

## 2. 质量门禁与测试分层纪律

<!-- 原因与日期：2026-12 清理 e2e-gap-* 伪 E2E 刷分与 53 处 as unknown as 双层强转 -->

- **零绕过硬护栏**：严禁降级或放宽 `eslint.config.mjs`、`vitest.config.ts`（`95/95/95/95`）或 `vitest.e2e.config.ts`；严禁使用 `eslint-disable`、`@ts-ignore`、`@ts-expect-error`、`v8 ignore`、`as any`、双层断言或模块级 Mock（由 `eslint.config.mjs` 与 `scripts/check-no-bypass.mjs` 双重拦截）。跨层测试替身应提取窄接口（ISP）。
- **测试分层与可移植性**：`tests/e2e/` 仅存放真实 HTTP / Unix Socket / SQLite 全栈验收测试（禁调 `setMockFetch`），组件与模块单测按领域归入 `tests/web/`、`tests/cli/`、`tests/daemon/` 等目录，禁止新增 `*gap*` 补洞命名（由 `scripts/check-structure.mjs` 守护）。生成可执行测试桩必须使用 `tests/helpers/short-temporary.ts` 以兼容 `noexec` `/tmp` 宿主。

## 3. 完成定义（DoD）与技能路由

- **全量必跑验证**：每次代码变更收尾前必须顺序通过：
  1. `pnpm build && pnpm typecheck && pnpm lint && pnpm docs:build`
  2. `bash scripts/ci-smoke.sh`（验证真实 `dist/` 编译产物、MCP 角色隔离、Web 鉴权/CSRF 与超长路径启动）
- **Web / 移动端真机验证**：涉及 `web/`、`src/web/` 或消息投递链路的改动，还须在隔离环境中运行 `.agents/skills/verify-famlr/` 下的 `verify-famlr.sh` 的 `smoke-web-browser` 与 `smoke-web-mobile`（自动探测 `$CHROME_BIN` 或系统 Chrome/Chromium），目视核验截图无裁切、无溢出、无 `undefined` 泄漏后执行 `cleanup`。
- **运行时技能投影**：对 Agent 生效的技能统一维护在 `skills/`（如自迭代安全重启脚本 `skills/famlr-self-iterate/scripts/safe-release-restart.sh`），严禁向仓库根目录写入 `.png`/`.db`/`.sock`/`.log`/`.lock` 临时产物。
