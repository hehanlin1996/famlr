#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

if [[ ! -f "$REPO_ROOT/dist/cli/main.js" || ! -f "$REPO_ROOT/dist/mcp/bin.js" || ! -f "$REPO_ROOT/dist/web/index.html" ]]; then
  echo "[ci-smoke] ERROR: compiled artifacts missing under dist/. Run 'pnpm build' before ci-smoke.sh." >&2
  exit 1
fi

chmod +x "$REPO_ROOT/dist/cli/main.js" "$REPO_ROOT/dist/mcp/bin.js"

BASE_TMP="${TMPDIR:-/tmp}"
BASE_TMP="${BASE_TMP%/}"
SMOKE_ROOT="$(mktemp -d "${BASE_TMP}/famlr-ci-smoke.XXXXXX")"
# Use a >120-byte nested FAMLR_HOME so compiled CLI, Web, and MCP exercise hashed socket & token sidecar resolution
LONG_SEGMENT="nested-ci-smoke-segment-0123456789abcdef-0123456789abcdef-0123456789abcdef-0123456789abcdef-0123456789abcdef"
FAMLR_HOME="$SMOKE_ROOT/$LONG_SEGMENT/home"
SMOKE_BIN="$SMOKE_ROOT/bin"
export FAMLR_HERDR_SESSION="famlr-ci-smoke-$$"

mkdir -p "$FAMLR_HOME" "$SMOKE_BIN"
ln -sf "$REPO_ROOT/dist/cli/main.js" "$SMOKE_BIN/famlr"
ln -sf "$REPO_ROOT/dist/mcp/bin.js" "$SMOKE_BIN/famlr-mcp"
if ! command -v herdr >/dev/null 2>&1; then
  printf '#!/usr/bin/env sh\ncase "$1" in\n  --version|-V|version) echo "herdr 0.9.5"; exit 0 ;;\n  *) exit 1 ;;\nesac\n' >"$SMOKE_BIN/herdr"
  chmod +x "$SMOKE_BIN/herdr"
fi
export PATH="$SMOKE_BIN:$PATH"

cleanup() {
  famlr --home "$FAMLR_HOME" stop >/dev/null 2>&1 || true
  rm -rf "$SMOKE_ROOT"
}
trap cleanup EXIT

echo "[ci-smoke] 1/7 Initializing >120-byte FAMLR_HOME (${#FAMLR_HOME} chars) and starting compiled daemon..."
famlr --home "$FAMLR_HOME" init --owner-open-id ou_ci_smoke >/dev/null
famlr --home "$FAMLR_HOME" daemon start >/dev/null

DOCTOR_JSON="$(famlr --home "$FAMLR_HOME" doctor --json)"
SOCKET_PATH="$(node --input-type=module -e '
  import fs from "node:fs";
  const doc = JSON.parse(process.argv[1]);
  if (!doc.ok || !doc.optional?.daemon?.running || !doc.optional?.daemon?.socketPath) {
    throw new Error("Expected healthy daemon in famlr doctor --json, got: " + JSON.stringify(doc));
  }
  const tokenStat = fs.statSync(process.argv[2]);
  if ((tokenStat.mode & 0o777) !== 0o600) {
    throw new Error("Expected 0600 permissions on runtime/bus.token");
  }
  process.stdout.write(String(doc.optional.daemon.socketPath));
' "$DOCTOR_JSON" "$FAMLR_HOME/runtime/bus.token")"

echo "[ci-smoke] 2/7 Verifying compiled famlr-mcp main/executor role isolation and Unix-socket 401 gate..."
node --input-type=module -e '
  import { spawnSync } from "node:child_process";
  import http from "node:http";

  const home = process.argv[1];
  const socketPath = process.argv[2];
  const initAndList = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "ci-smoke", version: "1.0.0" } } }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  ].join("\n") + "\n";

  const mainRes = spawnSync("famlr-mcp", ["--home", home, "--role", "main"], { input: initAndList, encoding: "utf8" });
  if (mainRes.status !== 0) throw new Error("famlr-mcp main failed: " + mainRes.stderr);
  const mainTools = mainRes.stdout.trim().split("\n").map(l => JSON.parse(l)).find(m => m.id === 2)?.result?.tools ?? [];
  if (mainTools.length !== 9) throw new Error("Expected 9 main MCP tools, got " + mainTools.length);

  const execRes = spawnSync("famlr-mcp", ["--home", home, "--role", "executor"], {
    input: initAndList,
    encoding: "utf8",
    env: { ...process.env, FAMLR_ROLE: "executor", FAMLR_TICKET_ID: "tkt_ci_pin" },
  });
  if (execRes.status !== 0) throw new Error("famlr-mcp executor failed: " + execRes.stderr);
  const execTools = execRes.stdout.trim().split("\n").map(l => JSON.parse(l)).find(m => m.id === 2)?.result?.tools ?? [];
  if (execTools.length !== 5) throw new Error("Expected 5 executor MCP tools, got " + execTools.length);

  const status = await new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: "/v1/rpc", method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ method: "daemonStatus" }));
  });
  if (status !== 401) throw new Error("Expected 401 on unauthenticated Unix-socket RPC, got " + status);
' "$FAMLR_HOME" "$SOCKET_PATH"

echo "[ci-smoke] 3/7 Verifying non-loopback 0.0.0.0 bind refusal without token..."
if famlr --home "$FAMLR_HOME" web start --host 0.0.0.0 --port 0 >/dev/null 2>&1; then
  echo "[ci-smoke] ERROR: web start --host 0.0.0.0 without token unexpectedly succeeded" >&2
  exit 1
fi

echo "[ci-smoke] 4/7 Verifying compiled Web gateway auth, CSRF 403/415, security headers, and schema-validated API..."
WEB_PORT="$(node --input-type=module -e '
  import net from "node:net";
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
')"
SMOKE_TOKEN="ci-smoke-web-secret-token"
famlr --home "$FAMLR_HOME" web start --host 127.0.0.1 --port "$WEB_PORT" --auth-token "$SMOKE_TOKEN" >/dev/null

node --input-type=module -e '
  const base = `http://127.0.0.1:${process.argv[1]}`;
  const token = process.argv[2];

  const htmlRes = await fetch(`${base}/`);
  if (htmlRes.status !== 200) throw new Error(`Expected 200 for /, got ${htmlRes.status}`);
  if (htmlRes.headers.get("x-frame-options") !== "DENY") throw new Error("Missing X-Frame-Options: DENY");
  if (!htmlRes.headers.get("content-security-policy")?.includes("frame-ancestors")) {
    throw new Error("Missing Content-Security-Policy header");
  }

  const unauthRes = await fetch(`${base}/api/overview`);
  if (unauthRes.status !== 401) throw new Error(`Expected 401 for unauthed /api/overview, got ${unauthRes.status}`);

  const authedRes = await fetch(`${base}/api/overview`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (authedRes.status !== 200) throw new Error(`Expected 200 for authed /api/overview, got ${authedRes.status}`);
  const overview = await authedRes.json();
  if (overview.daemonStatus?.status !== "ok") throw new Error("Unexpected overview payload: " + JSON.stringify(overview));

  const csrfRes = await fetch(`${base}/api/policy`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      origin: "https://evil.example",
      "content-type": "application/json",
    },
    body: JSON.stringify({ paused: true }),
  });
  if (csrfRes.status !== 403) throw new Error(`Expected 403 for cross-origin POST, got ${csrfRes.status}`);

  const formRes = await fetch(`${base}/api/policy`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "paused=true",
  });
  if (formRes.status !== 415) throw new Error(`Expected 415 for form-encoded POST, got ${formRes.status}`);
' "$WEB_PORT" "$SMOKE_TOKEN"

echo "[ci-smoke] 5/7 Verifying safe-release-restart.sh preflight guard and authenticated dry-run..."
if bash "$REPO_ROOT/skills/famlr-self-iterate/scripts/safe-release-restart.sh" --dry-run --home "$FAMLR_HOME" --host 0.0.0.0 --port "$WEB_PORT" >/dev/null 2>&1; then
  echo "[ci-smoke] ERROR: safe-release-restart.sh allowed --host 0.0.0.0 without token" >&2
  exit 1
fi

DRY_OUT="$(bash "$REPO_ROOT/skills/famlr-self-iterate/scripts/safe-release-restart.sh" --dry-run --home "$FAMLR_HOME" --host 0.0.0.0 --port "$WEB_PORT" --auth-token "$SMOKE_TOKEN")"
if [[ "$DRY_OUT" == *"$SMOKE_TOKEN"* ]]; then
  echo "[ci-smoke] ERROR: safe-release-restart.sh leaked raw auth token in dry-run output" >&2
  exit 1
fi
if [[ "$DRY_OUT" != *"Authorization: Bearer ***"* ]]; then
  echo "[ci-smoke] ERROR: safe-release-restart.sh dry-run missing authenticated Bearer probe" >&2
  exit 1
fi

echo "[ci-smoke] 6/7 Verifying VitePress docs build emitted non-empty .lean.js chunks..."
if [[ ! -d "$REPO_ROOT/dist/docs/assets" ]]; then
  echo "[ci-smoke] ERROR: dist/docs/assets missing. Run 'pnpm docs:build' before ci-smoke.sh." >&2
  exit 1
fi
LEAN_COUNT="$(find "$REPO_ROOT/dist/docs/assets" -maxdepth 1 -name '*.lean.js' -size +0c | wc -l | tr -d ' ')"
if [[ "$LEAN_COUNT" -lt 10 ]]; then
  echo "[ci-smoke] ERROR: expected >= 10 non-empty .lean.js chunks under dist/docs/assets, got $LEAN_COUNT" >&2
  exit 1
fi

echo "[ci-smoke] 7/7 Verifying scripts/install.sh SHA-256 verification and tampered archive rejection..."
GOOD_TAR="$SMOKE_ROOT/herdr-good.tar.gz"
BAD_TAR="$SMOKE_ROOT/herdr-tampered.tar.gz"
printf "authentic-herdr-release-payload-v0.9.5" > "$GOOD_TAR"
cp "$GOOD_TAR" "$BAD_TAR"
EXPECTED_SHA="$(node --input-type=module -e '
  import crypto from "node:crypto";
  import fs from "node:fs";
  process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
' "$GOOD_TAR")"
bash -c '
  set -euo pipefail
  source "$1/scripts/install.sh"
  verify_sha256_checksum "$2" "$4"
  if [[ ! -f "$2" ]]; then
    echo "[ci-smoke] ERROR: valid archive was unexpectedly deleted" >&2
    exit 1
  fi
  if (verify_sha256_checksum "$3" "0000000000000000000000000000000000000000000000000000000000000000") >/dev/null 2>&1; then
    echo "[ci-smoke] ERROR: verify_sha256_checksum accepted a mismatched SHA-256 digest" >&2
    exit 1
  fi
  if [[ -e "$3" ]]; then
    echo "[ci-smoke] ERROR: tampered archive was not removed upon checksum failure" >&2
    exit 1
  fi
' _ "$REPO_ROOT" "$GOOD_TAR" "$BAD_TAR" "$EXPECTED_SHA"

echo "CI_SMOKE_OK"
