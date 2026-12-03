#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"

usage() {
  cat <<'EOF'
Usage: verify-famlr.sh <subcommand> [--env <verify.env>]

Subcommands:
  launch             Create isolated FAMLR_HOME/VERIFY_BIN/EVIDENCE_DIR, init & start daemon
  doctor             Read-only isolation and health check
  configure-agy      Add a policy revision setting VERIFY_DRIVER (default: agy) and VERIFY_MODEL (default: gemini-4-hydrogen-medium)
  smoke-l1           Run 0-token L1 compiled CLI + Bus + famlr-mcp stdio JSON-RPC + retention smoke
  smoke-l3a-feishu   Run automated Feishu source smoke with a temporary mock lark-cli shim
  smoke-v05-goals    Run 0-token v0.5 Goal, probeCommand, and cascade-closeout smoke
  smoke-v06          Run 0-token v0.6 config, plugins, heartbeat, telemetry, and Herdr API smoke
  smoke-web          Run 0-token Web Dashboard API/SSE smoke
  smoke-web-browser  Run real Chrome + Playwright Web Dashboard E2E smoke
  smoke-web-mobile   Run 375x812 mobile Web E2E with deterministic reply stub & UX guardrails
  smoke-docker-install Run bare ubuntu:24.04 Docker full-isolation installer verification
  capture-evidence   Snapshot daemon.log, trace, CLI views, and state.db into EVIDENCE_DIR
  cleanup            Stop isolated daemon & Herdr session, delete temp dirs, preserve EVIDENCE_DIR
EOF
}

load_env_file() {
  local env_file=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --env)
        env_file="${2:-}"
        shift 2
        ;;
      *)
        shift
        ;;
    esac
  done
  if [[ -z "$env_file" && -n "${VERIFY_ENV_FILE:-}" ]]; then
    env_file="$VERIFY_ENV_FILE"
  fi
  if [[ -n "$env_file" ]]; then
    if [[ ! -f "$env_file" ]]; then
      echo "ERROR: env file not found: $env_file" >&2
      exit 1
    fi
    # shellcheck disable=SC1090
    source "$env_file"
  fi
}

resolve_chrome_bin() {
  if [[ -n "${CHROME_BIN:-}" && -x "${CHROME_BIN}" ]]; then
    printf '%s' "$CHROME_BIN"
    return 0
  fi
  local candidate
  for candidate in \
    "$(command -v google-chrome 2>/dev/null || true)" \
    "$(command -v google-chrome-stable 2>/dev/null || true)" \
    "$(command -v chromium 2>/dev/null || true)" \
    "$(command -v chromium-browser 2>/dev/null || true)" \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  return 1
}

assert_isolated() {
  local prod_home
  prod_home="$(cd "$HOME" && pwd)/.famlr"
  if [[ -z "${FAMLR_HOME:-}" ]]; then
    echo "ERROR: FAMLR_HOME is not set" >&2
    exit 1
  fi
  local resolved_home
  resolved_home="$(realpath -m "$FAMLR_HOME")"
  if [[ "$resolved_home" == "$prod_home" ]]; then
    echo "ERROR: refusing to run against production FAMLR_HOME ($prod_home)" >&2
    exit 1
  fi
  if [[ -z "${FAMLR_HERDR_SESSION:-}" || "$FAMLR_HERDR_SESSION" == "famlr" ]]; then
    echo "ERROR: FAMLR_HERDR_SESSION must be set to a non-'famlr' isolated session name" >&2
    exit 1
  fi
  if [[ -z "${VERIFY_BIN:-}" || ! -d "${VERIFY_BIN:-}" ]]; then
    echo "ERROR: VERIFY_BIN is missing or not a directory" >&2
    exit 1
  fi
  if [[ -z "${EVIDENCE_DIR:-}" ]]; then
    echo "ERROR: EVIDENCE_DIR is not set" >&2
    exit 1
  fi
  export PATH="$VERIFY_BIN:$PATH"
}

cmd_launch() {
  local cli_entry="$REPO_ROOT/dist/cli/main.js"
  local mcp_entry="$REPO_ROOT/dist/mcp/bin.js"
  if [[ ! -f "$cli_entry" || ! -f "$mcp_entry" ]]; then
    echo "ERROR: compiled artifacts missing in $REPO_ROOT/dist/. Run 'pnpm build' first." >&2
    exit 1
  fi
  chmod +x "$cli_entry" "$mcp_entry"

  local run_id
  run_id="$(date +%Y%m%d-%H%M%S)-$$"
  local base_tmp="${TMPDIR:-/tmp}"
  base_tmp="${base_tmp%/}"
  export FAMLR_HOME="${base_tmp}/famlr-verify-${run_id}"
  export FAMLR_HERDR_SESSION="famlr-verify-${run_id}"
  export VERIFY_BIN="${base_tmp}/famlr-verify-${run_id}-bin"
  export EVIDENCE_DIR="${base_tmp}/famlr-verify-evidence-${run_id}"

  mkdir -p "$FAMLR_HOME" "$VERIFY_BIN" "$EVIDENCE_DIR"
  ln -sf "$cli_entry" "$VERIFY_BIN/famlr"
  ln -sf "$mcp_entry" "$VERIFY_BIN/famlr-mcp"
  if ! command -v herdr >/dev/null 2>&1; then
    cat >"$VERIFY_BIN/herdr" <<'SHIM'
#!/usr/bin/env sh
case "$*" in
  *--version*|*-V*|version*) echo "herdr 0.9.5"; exit 0 ;;
  *"pane list"*) printf '{"panes":[{"pane_id":"%%0","title":"famlr-main","agent_name":"famlr-main","state":"idle","kind":"claude"}]}
'; exit 0 ;;
  *"pane read"*) printf '{"text":"famlr-main session ready\n"}
'; exit 0 ;;
  *"pane send-text"*|*"pane send-keys"*) exit 0 ;;
  *"--json"*) echo "[]"; exit 0 ;;
  *"session list"*|*"agent list"*|*"session stop"*|*"session delete"*) exit 0 ;;
  *) exit 1 ;;
esac
SHIM
    chmod +x "$VERIFY_BIN/herdr"
  fi
  export PATH="$VERIFY_BIN:$PATH"

  local env_file="$FAMLR_HOME/verify.env"
  cat >"$env_file" <<EOF
export REPO_ROOT="$REPO_ROOT"
export FAMLR_HOME="$FAMLR_HOME"
export FAMLR_HERDR_SESSION="$FAMLR_HERDR_SESSION"
export VERIFY_BIN="$VERIFY_BIN"
export EVIDENCE_DIR="$EVIDENCE_DIR"
EOF

  famlr --home "$FAMLR_HOME" init --owner-open-id ou_verify_owner >"$EVIDENCE_DIR/init.json"
  famlr --home "$FAMLR_HOME" daemon start >"$EVIDENCE_DIR/daemon-start.json"

  echo "VERIFY_ENV_FILE=$env_file"
  echo "FAMLR_HOME=$FAMLR_HOME"
  echo "FAMLR_HERDR_SESSION=$FAMLR_HERDR_SESSION"
  echo "VERIFY_BIN=$VERIFY_BIN"
  echo "EVIDENCE_DIR=$EVIDENCE_DIR"
}

cmd_doctor() {
  assert_isolated
  [[ -f "$REPO_ROOT/dist/cli/main.js" ]] || { echo "ERROR: dist/cli/main.js missing" >&2; exit 1; }
  [[ -f "$REPO_ROOT/dist/mcp/bin.js" ]] || { echo "ERROR: dist/mcp/bin.js missing" >&2; exit 1; }

  local resolved_famlr resolved_mcp
  resolved_famlr="$(command -v famlr)"
  resolved_mcp="$(command -v famlr-mcp)"
  if [[ "$resolved_famlr" != "$VERIFY_BIN/famlr" || "$resolved_mcp" != "$VERIFY_BIN/famlr-mcp" ]]; then
    echo "ERROR: famlr/famlr-mcp not resolving to $VERIFY_BIN (got $resolved_famlr, $resolved_mcp)" >&2
    exit 1
  fi

  local status_json
  status_json="$(famlr --home "$FAMLR_HOME" daemon status)"
  node -e '
    const fs = require("node:fs");
    const status = JSON.parse(process.argv[1]);
    if (status.running !== true) throw new Error("daemon not running: " + JSON.stringify(status));
    const lockPid = Number(fs.readFileSync(process.argv[2], "utf8").trim());
    if (!Number.isFinite(lockPid) || lockPid <= 0) throw new Error("invalid lock pid");
    process.kill(lockPid, 0);
  ' "$status_json" "$FAMLR_HOME/famlr.lock"

  [[ -f "$FAMLR_HOME/state.db" ]] || { echo "ERROR: state.db missing" >&2; exit 1; }
  git -C "$FAMLR_HOME/wiki" log --oneline -n 1 >/dev/null

  echo "DOCTOR_OK famlr=$resolved_famlr session=$FAMLR_HERDR_SESSION home=$FAMLR_HOME"
}

cmd_configure_agy() {
  assert_isolated
  local driver="${VERIFY_DRIVER:-agy}"
  local model="${VERIFY_MODEL:-gemini-4-hydrogen-medium}"

  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    const driver = process.argv[2];
    const model = process.argv[3];
    const row = db.prepare("SELECT revision, payload FROM versions WHERE scope = ? ORDER BY revision DESC LIMIT 1").get("policy");
    if (!row) throw new Error("No policy revision found");
    const nextRev = Number(row.revision) + 1;
    const config = JSON.parse(String(row.payload));
    config.defaultMainDriver = driver;
    config.defaultMainModel = model;
    config.defaultExecutorDriver = driver;
    config.defaultExecutorModel = model;
    config.executorDrivers = {
      ...(config.executorDrivers ?? {}),
      [driver]: { enabled: true, defaultModel: model, description: "Verification driver" },
    };
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO versions (scope, revision, origin, created_at, payload) VALUES (?, ?, ?, ?, ?)"
    ).run("policy", nextRev, "verify-famlr", now, JSON.stringify(config));
    db.close();
    console.log(JSON.stringify({ revision: nextRev, driver, model }));
  ' "$FAMLR_HOME/state.db" "$driver" "$model"

  famlr --home "$FAMLR_HOME" daemon restart >/dev/null
  famlr --home "$FAMLR_HOME" policy show
}

cmd_smoke_l1() {
  assert_isolated
  local out_dir="$EVIDENCE_DIR/l1"
  mkdir -p "$out_dir"

  famlr --home "$FAMLR_HOME" doctor --json >"$out_dir/famlr-doctor.json"
  node --input-type=module -e '
    import fs from "node:fs";
    const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (!doc.ok || !doc.optional?.home?.initialized || !doc.optional?.daemon?.running) {
      throw new Error("Unexpected famlr doctor output: " + JSON.stringify(doc));
    }
  ' "$out_dir/famlr-doctor.json"

  famlr --home "$FAMLR_HOME" policy show >"$out_dir/policy-show-initial.json"
  famlr --home "$FAMLR_HOME" policy pause >"$out_dir/policy-pause.json"
  famlr --home "$FAMLR_HOME" send "paused check" --thread verify-pause-1 --no-wait >"$out_dir/paused-send.json"
  famlr --home "$FAMLR_HOME" trace --json >"$out_dir/trace-paused.json"
  node --input-type=module -e '
    import fs from "node:fs";
    const trace = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const serialized = JSON.stringify(trace);
    if (!serialized.includes("paused")) {
      throw new Error("Expected paused gate trace entry, got: " + serialized.slice(0, 400));
    }
  ' "$out_dir/trace-paused.json"

  # Seed expired + current attachment dirs to verify 7-day retention pruning on daemon restart
  local old_att="$FAMLR_HOME/attachments/2000-01-01/om_old"
  local today_att
  today_att="$FAMLR_HOME/attachments/$(date -u +%F)/om_today"
  mkdir -p "$old_att" "$today_att"
  printf 'old' >"$old_att/old.png"
  printf 'new' >"$today_att/new.png"

  local bus_auth_before
  bus_auth_before="$(cat "$FAMLR_HOME/runtime/bus-auth.json")"

  famlr --home "$FAMLR_HOME" daemon restart >"$out_dir/daemon-restart.json"
  famlr --home "$FAMLR_HOME" daemon status >"$out_dir/daemon-status-after-restart.json"
  if [[ -d "$FAMLR_HOME/attachments/2000-01-01" || ! -f "$today_att/new.png" ]]; then
    echo "ERROR: attachment 7-day retention pruning failed on daemon restart" >&2
    exit 1
  fi

  if [[ -d "$FAMLR_HOME/workflows" ]]; then
    echo "ERROR: obsolete workflows directory should not be created" >&2
    exit 1
  fi

  local sock_mode token_mode auth_mode bus_auth_after
  sock_mode="$(node -e 'const fs = require("node:fs"); console.log((fs.statSync(process.argv[1]).mode & 0o777).toString(8));' "$FAMLR_HOME/famlr.sock")"
  token_mode="$(node -e 'const fs = require("node:fs"); console.log((fs.statSync(process.argv[1]).mode & 0o777).toString(8));' "$FAMLR_HOME/runtime/bus.token")"
  auth_mode="$(node -e 'const fs = require("node:fs"); console.log((fs.statSync(process.argv[1]).mode & 0o777).toString(8));' "$FAMLR_HOME/runtime/bus-auth.json")"
  if [[ "$sock_mode" != "600" || "$token_mode" != "600" || "$auth_mode" != "600" ]]; then
    echo "ERROR: expected 600 perms on famlr.sock ($sock_mode), runtime/bus.token ($token_mode), and runtime/bus-auth.json ($auth_mode)" >&2
    exit 1
  fi
  bus_auth_after="$(cat "$FAMLR_HOME/runtime/bus-auth.json")"
  node -e '
    const before = JSON.parse(process.argv[1]);
    const after = JSON.parse(process.argv[2]);
    if (!before.admin || !before.executor || before.admin !== after.admin || before.executor !== after.executor) {
      throw new Error("Expected admin/executor tokens in runtime/bus-auth.json to persist unchanged across restart");
    }
  ' "$bus_auth_before" "$bus_auth_after"

  grep -q '## Repositories' "$FAMLR_HOME/wiki/USER.md"
  test -f "$FAMLR_HOME/wiki/wiki/goals/.gitkeep"
  famlr --home "$FAMLR_HOME" goals list >"$out_dir/goals-list.json"

  famlr --home "$FAMLR_HOME" policy resume >"$out_dir/policy-resume.json"
  famlr --home "$FAMLR_HOME" policy history >"$out_dir/policy-history.json"
  famlr --home "$FAMLR_HOME" policy rollback 1 >"$out_dir/policy-rollback.json"

  famlr --home "$FAMLR_HOME" sources list >"$out_dir/sources-list.json"
  famlr --home "$FAMLR_HOME" sources show local >"$out_dir/sources-show-local.json"
  famlr --home "$FAMLR_HOME" sources disable cron >"$out_dir/sources-disable-cron.json"
  famlr --home "$FAMLR_HOME" sources enable cron >"$out_dir/sources-enable-cron.json"
  famlr --home "$FAMLR_HOME" sources logs cron --lines 20 >"$out_dir/sources-logs-cron.txt" 2>&1 || true

  famlr --home "$FAMLR_HOME" trace --json >"$out_dir/trace.json"
  famlr --home "$FAMLR_HOME" logs --lines 50 >"$out_dir/logs-tail.txt" 2>&1 || true

  # Verify famlr-mcp --home flag, executor 3-tool isolation + ticketId pinning, and BusServer 401/403 gates
  node --input-type=module -e '
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import http from "node:http";

    async function callMcp(args, envOverrides, reqs) {
      const cleanEnv = { ...process.env, ...envOverrides };
      if (envOverrides.FAMLR_HOME === undefined) delete cleanEnv.FAMLR_HOME;
      if (envOverrides.FAMLR_SOCKET === undefined) delete cleanEnv.FAMLR_SOCKET;
      const child = spawn("famlr-mcp", args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: cleanEnv,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      for (const r of reqs) {
        child.stdin.write(JSON.stringify(r) + "\n");
      }
      const lastId = reqs[reqs.length - 1].id;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (stdout.includes(`"id":${lastId}`)) break;
        await new Promise(r => setTimeout(r, 50));
      }
      child.stdin.end();
      child.kill("SIGTERM");
      return { stdout, stderr };
    }

    const famlrHome = process.argv[1];
    const adminRes = await callMcp(["--home", famlrHome], {}, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify-famlr", version: "1.0.0" } } },
      { jsonrpc: "2.0", id: 2, method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
    ]);
    if (!adminRes.stdout.includes("\"id\":1") || !adminRes.stdout.includes("\"id\":3") || !adminRes.stdout.includes("famlr_decide_candidate") || !adminRes.stdout.includes("famlr_goal") || !adminRes.stdout.includes("famlr_dispatch_ticket")) {
      throw new Error("Unexpected famlr-mcp --home output: stdout=" + adminRes.stdout + " stderr=" + adminRes.stderr);
    }

    const busAuth = JSON.parse(fs.readFileSync(`${famlrHome}/runtime/bus-auth.json`, "utf8"));
    const noTokenExecRes = await callMcp(["--home", famlrHome], { FAMLR_ROLE: "executor", FAMLR_TICKET_ID: "ticket-pin-1" }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify-famlr", version: "1.0.0" } } },
      { jsonrpc: "2.0", id: 2, method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "famlr_complete", arguments: { ticketId: "ticket-pin-1", outcome: "ready", summary: "no-token" } } },
    ]);
    const noTokenLines = noTokenExecRes.stdout.trim().split("\n").map(l => JSON.parse(l));
    if (!noTokenLines.find(m => m.id === 3)?.result?.isError) {
      throw new Error("Expected executor without FAMLR_BUS_TOKEN to refuse runtime/bus.token fallback: " + noTokenExecRes.stdout);
    }

    const execRes = await callMcp(["--home", famlrHome], { FAMLR_ROLE: "executor", FAMLR_TICKET_ID: "ticket-pin-1", FAMLR_BUS_TOKEN: busAuth.executor }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify-famlr", version: "1.0.0" } } },
      { jsonrpc: "2.0", id: 2, method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "famlr_configure", arguments: { action: "unsubscribeThread", threadKey: "t1" } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "famlr_complete", arguments: { ticketId: "ticket-other", outcome: "ready", summary: "spoof" } } },
    ]);
    const lines = execRes.stdout.trim().split("\n").map(l => JSON.parse(l));
    const listMsg = lines.find(m => m.id === 3);
    const toolNames = (listMsg?.result?.tools ?? []).map(t => t.name).sort();
    if (JSON.stringify(toolNames) !== JSON.stringify(["famlr_complete", "famlr_context", "famlr_handback", "famlr_progress", "famlr_wiki_save"])) {
      throw new Error("Expected 5 executor tools, got: " + JSON.stringify(toolNames));
    }
    const unsubMsg = lines.find(m => m.id === 4);
    const spoofMsg = lines.find(m => m.id === 5);
    if (!unsubMsg?.error || !spoofMsg?.result?.isError) {
      throw new Error("Expected executor privileged tool rejection and cross-ticket spoof to fail: " + execRes.stdout);
    }

    function postRpc(body, token) {
      return new Promise((resolve, reject) => {
        const headers = { "content-type": "application/json" };
        if (token) headers.authorization = `Bearer ${token}`;
        const req = http.request({ socketPath: `${famlrHome}/famlr.sock`, path: "/v1/rpc", method: "POST", headers }, (res) => {
          let data = "";
          res.on("data", c => { data += c; });
          res.on("end", () => resolve({ status: res.statusCode, body: data }));
        });
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
    }

    const unauth = await postRpc({ method: "daemonStatus" });
    if (unauth.status !== 401) {
      throw new Error("Expected HTTP 401 for unauthenticated bus RPC, got: " + JSON.stringify(unauth));
    }
    const adminToken = fs.readFileSync(`${famlrHome}/runtime/bus.token`, "utf8").trim();
    const missingActor = await postRpc({ method: "policyAction", action: "stopTicket", ticketId: "t_missing" }, adminToken);
    if (missingActor.status !== 403) {
      throw new Error("Expected HTTP 403 for stopTicket without actor, got: " + JSON.stringify(missingActor));
    }

    fs.writeFileSync(process.argv[2], adminRes.stdout, "utf8");
  ' "$FAMLR_HOME" "$out_dir/mcp-tools.jsonl"

  echo "SMOKE_L1_OK evidence=$out_dir"
}

cmd_smoke_l3a_feishu() {
  assert_isolated
  local out_dir="$EVIDENCE_DIR/l3a"
  mkdir -p "$out_dir"

  local mock_lark="$VERIFY_BIN/lark-cli"
  local cleanup_mock=1
  trap 'if [[ "$cleanup_mock" -eq 1 ]]; then rm -f "$mock_lark"; fi' RETURN

  cat >"$mock_lark" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == "--profile" ]]; then
  shift 2
fi
cmd="${1:-}"
sub="${2:-}"
if [[ "$cmd" == "event" && "$sub" == "consume" ]]; then
  event_key="${3:-}"
  echo "[event] ready event_key=${event_key}" >&2
  if [[ "$event_key" == "im.message.receive_v1" ]]; then
    sleep 0.5
    now_ms="$(( $(date +%s) * 1000 ))"
    printf '%s\n' "{\"schema\":\"2.0\",\"header\":{\"event_id\":\"evt_l3a_owner_1\",\"event_type\":\"im.message.receive_v1\",\"create_time\":\"${now_ms}\"},\"event\":{\"sender\":{\"sender_id\":{\"open_id\":\"ou_verify_owner\"},\"sender_type\":\"user\"},\"message\":{\"message_id\":\"om_l3a_owner_1\",\"chat_id\":\"oc_l3a_1\",\"chat_type\":\"p2p\",\"message_type\":\"text\",\"content\":\"{\\\"text\\\":\\\"l3a feishu smoke\\\"}\"}}}"
    printf '%s\n' "{\"schema\":\"2.0\",\"header\":{\"event_id\":\"evt_l3a_img_1\",\"event_type\":\"im.message.receive_v1\",\"create_time\":\"${now_ms}\"},\"event\":{\"sender\":{\"sender_id\":{\"open_id\":\"ou_verify_owner\"},\"sender_type\":\"user\"},\"message\":{\"message_id\":\"om_l3a_img_1\",\"chat_id\":\"oc_l3a_1\",\"chat_type\":\"p2p\",\"message_type\":\"image\",\"content\":\"{\\\"image_key\\\":\\\"img_l3a_1\\\"}\"}}}"
    printf '%s\n' "{\"schema\":\"2.0\",\"header\":{\"event_id\":\"evt_l3a_bigfile_1\",\"event_type\":\"im.message.receive_v1\",\"create_time\":\"${now_ms}\"},\"event\":{\"sender\":{\"sender_id\":{\"open_id\":\"ou_verify_owner\"},\"sender_type\":\"user\"},\"message\":{\"message_id\":\"om_l3a_bigfile_1\",\"chat_id\":\"oc_l3a_1\",\"chat_type\":\"p2p\",\"message_type\":\"file\",\"content\":\"{\\\"file_key\\\":\\\"file_l3a_big_1\\\",\\\"file_name\\\":\\\"archive.zip\\\",\\\"file_size\\\":26214400}\"}}}"
    printf '%s\n' "{\"schema\":\"2.0\",\"header\":{\"event_id\":\"evt_l3a_echo_1\",\"event_type\":\"im.message.receive_v1\",\"create_time\":\"${now_ms}\"},\"event\":{\"sender\":{\"sender_id\":{\"open_id\":\"ou_verify_bot\"},\"sender_type\":\"app\"},\"message\":{\"message_id\":\"om_l3a_echo_1\",\"chat_id\":\"oc_l3a_1\",\"chat_type\":\"p2p\",\"message_type\":\"text\",\"content\":\"{\\\"text\\\":\\\"bot self echo\\\"}\"}}}"
  fi
  while IFS= read -r _line; do
    :
  done
  exit 0
fi
if [[ "$cmd" == "im" && "$sub" == "+messages-resources-download" ]]; then
  out_file=""
  while [[ $# -gt 0 ]]; do
    if [[ "$1" == "--output" ]]; then
      out_file="${2:-}"
      shift 2
      continue
    fi
    shift
  done
  if [[ -z "$out_file" ]]; then
    echo "missing --output" >&2
    exit 1
  fi
  printf 'mock-feishu-media' >"./$out_file"
  printf '{"code":0,"data":{}}\n'
  exit 0
fi
if [[ "$cmd" == "im" && ( "$sub" == "+messages-search" || "$sub" == "+chat-messages-list" ) ]]; then
  printf '{"code":0,"data":{"items":[]}}\n'
  exit 0
fi
printf '{"code":0,"data":{}}\n'
EOF
  chmod +x "$mock_lark"

  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    const row = db.prepare("SELECT payload FROM sources WHERE id = ?").get("feishu");
    const sourceRecord = row ? JSON.parse(String(row.payload)) : {};
    sourceRecord.config = {
      ...(sourceRecord.config ?? {}),
      botOpenId: "ou_verify_bot",
      topicPollIntervalMs: 0,
    };
    sourceRecord.enabled = true;
    db.prepare("UPDATE sources SET payload = ?, enabled = 1 WHERE id = ?").run(JSON.stringify(sourceRecord), "feishu");
    db.close();
  ' "$FAMLR_HOME/state.db"

  famlr --home "$FAMLR_HOME" daemon restart >"$out_dir/daemon-restart.json"

  local ok=0
  for _ in $(seq 1 40); do
    if node --input-type=module -e '
      import fs from "node:fs";
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      const rows = db.prepare("SELECT id, source, payload FROM triggers WHERE source = ?").all("feishu");
      db.close();
      const parsed = rows.map(r => {
        try { return JSON.parse(String(r.payload)); } catch { return {}; }
      });
      const texts = parsed.map(p => String(p.text ?? ""));
      const attachments = parsed.flatMap(p => Array.isArray(p.meta?.attachments) ? p.meta.attachments : []);
      const hasOwner = texts.some(t => t.includes("l3a feishu smoke"));
      const hasEcho = texts.some(t => t.includes("bot self echo"));
      const imgAtt = attachments.find(a => (a.sourceMeta?.fileKey ?? a.fileKey) === "img_l3a_1");
      const bigAtt = attachments.find(a => (a.sourceMeta?.fileKey ?? a.fileKey) === "file_l3a_big_1");
      const hasImageLocal = Boolean(imgAtt?.localPath && fs.existsSync(imgAtt.localPath));
      const hasBigPending = Boolean(bigAtt?.pendingDownload === true && !bigAtt?.localPath && typeof bigAtt?.downloadHint === "string" && bigAtt.downloadHint.includes("lark-cli"));
      if (hasEcho) process.exit(2);
      if (hasOwner && hasImageLocal && hasBigPending) process.exit(0);
      process.exit(1);
    ' "$FAMLR_HOME/state.db"; then
      ok=1
      break
    fi
    sleep 0.25
  done

  famlr --home "$FAMLR_HOME" sources logs feishu --lines 100 >"$out_dir/feishu-source.log" 2>&1 || true
  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    import fs from "node:fs";
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const rows = db.prepare("SELECT id, source, external_id, at, disposition, payload FROM triggers WHERE source = ?").all("feishu");
    db.close();
    fs.writeFileSync(process.argv[2], JSON.stringify(rows, null, 2), "utf8");
  ' "$FAMLR_HOME/state.db" "$out_dir/feishu-triggers.json"

  famlr --home "$FAMLR_HOME" sources disable feishu >"$out_dir/sources-disable-feishu.json"
  rm -f "$mock_lark"
  cleanup_mock=0

  if [[ "$ok" -ne 1 ]]; then
    echo "ERROR: L3a feishu smoke did not ingest owner trigger within timeout. See $out_dir/feishu-source.log" >&2
    exit 1
  fi

  echo "SMOKE_L3A_FEISHU_OK evidence=$out_dir"
}

cmd_smoke_v05_goals() {
  assert_isolated
  local out_dir="$EVIDENCE_DIR/v05-goals"
  mkdir -p "$out_dir"

  # 1. Create a Goal via real famlr-mcp famlr_goal tool
  node --input-type=module -e '
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    const child = spawn("famlr-mcp", [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, FAMLR_HOME: process.argv[1] },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "verify-famlr", version: "1.0.0" } } },
      { jsonrpc: "2.0", id: 2, method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "famlr_goal", arguments: { action: "create", slug: "verify-goal", title: "Verify Goal" } } },
    ];
    for (const r of reqs) {
      child.stdin.write(JSON.stringify(r) + "\n");
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (stdout.includes("\"id\":3")) break;
      await new Promise(r => setTimeout(r, 50));
    }
    child.stdin.end();
    child.kill("SIGTERM");
    if (!stdout.includes("verify-goal")) {
      throw new Error("famlr_goal create failed: stdout=" + stdout + " stderr=" + stderr);
    }
    fs.writeFileSync(process.argv[2], stdout, "utf8");
  ' "$FAMLR_HOME" "$out_dir/mcp-goal-create.jsonl"

  test -f "$FAMLR_HOME/wiki/wiki/goals/verify-goal.md"
  famlr --home "$FAMLR_HOME" goals show verify-goal >"$out_dir/goal-show-active.json"

  # 2. Seed silent & hit probeCommand heartbeat jobs linked to goalId and run source-cron
  local goal_id
  goal_id="$(node -e 'const g = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); console.log(g.id ?? g.goal?.id ?? "");' "$out_dir/goal-show-active.json")"
  if [[ -z "$goal_id" ]]; then
    echo "ERROR: failed to read goal_id from goal-show-active.json" >&2
    exit 1
  fi

  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    const goalId = process.argv[2];
    const row = db.prepare("SELECT payload FROM sources WHERE id = ?").get("cron");
    const src = JSON.parse(String(row.payload));
    const jobs = Array.isArray(src.config?.jobs) ? src.config.jobs : [];
    jobs.push(
      { id: "verify-probe-silent", kind: "heartbeat", enabled: true, intervalMs: 1000, prompt: "silent probe", respectQuietHours: false, probeCommand: "printf SILENT", meta: { goalId } },
      { id: "verify-probe-hit", kind: "heartbeat", enabled: true, intervalMs: 1000, prompt: "hit probe", respectQuietHours: false, probeCommand: "printf '\''probe hit ok'\''", meta: { goalId } }
    );
    src.config = { ...(src.config ?? {}), jobs };
    src.cursor = {
      ...(src.cursor ?? {}),
      jobs: {
        ...(src.cursor?.jobs ?? {}),
        "verify-probe-silent": { lastTriggeredAt: "2020-01-01T00:00:00.000Z" },
        "verify-probe-hit": { lastTriggeredAt: "2020-01-01T00:00:00.000Z" },
      },
    };
    db.prepare("UPDATE sources SET payload = ? WHERE id = ?").run(JSON.stringify(src), "cron");
    db.close();
  ' "$FAMLR_HOME/state.db" "$goal_id"

  famlr --home "$FAMLR_HOME" internal source-cron >/dev/null

  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    import fs from "node:fs";
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const rows = db.prepare("SELECT id, source, payload FROM triggers WHERE source = ?").all("cron");
    db.close();
    const parsed = rows.map(r => JSON.parse(String(r.payload)));
    const hasSilent = parsed.some(p => p.meta?.jobId === "verify-probe-silent");
    const hit = parsed.find(p => p.meta?.jobId === "verify-probe-hit");
    if (hasSilent) throw new Error("SILENT probeCommand unexpectedly emitted a trigger");
    if (!hit || !String(hit.text ?? "").includes("[Probe output]") || !String(hit.text ?? "").includes("probe hit ok")) {
      throw new Error("Hit probeCommand trigger missing [Probe output]: " + JSON.stringify(parsed));
    }
    fs.writeFileSync(process.argv[2], JSON.stringify(parsed, null, 2), "utf8");
  ' "$FAMLR_HOME/state.db" "$out_dir/probe-triggers.json"

  # 3. Cascade closeout via famlr goals close
  famlr --home "$FAMLR_HOME" goals close verify-goal --cancel >"$out_dir/goal-close.json"
  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const goalRow = db.prepare("SELECT status FROM goals WHERE slug = ?").get("verify-goal");
    const cronRow = db.prepare("SELECT payload FROM sources WHERE id = ?").get("cron");
    db.close();
    if (goalRow?.status !== "cancelled") throw new Error("Expected cancelled goal, got " + JSON.stringify(goalRow));
    const jobs = JSON.parse(String(cronRow.payload)).config?.jobs ?? [];
    for (const jobId of ["verify-probe-silent", "verify-probe-hit"]) {
      const j = jobs.find(item => item.id === jobId);
      if (!j || j.enabled !== false) throw new Error("Expected cascaded disabled job for " + jobId);
    }
  ' "$FAMLR_HOME/state.db"

  echo "SMOKE_V05_GOALS_OK evidence=$out_dir"
}

cmd_smoke_web() {
  assert_isolated
  local out_dir="$EVIDENCE_DIR/web"
  mkdir -p "$out_dir"

  local web_port
  web_port="$(node --input-type=module -e '
    import net from "node:net";
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
  ')"

  FAMLR_HERDR_SESSION="$FAMLR_HERDR_SESSION" famlr --home "$FAMLR_HOME" web --host 127.0.0.1 --port "$web_port" >"$out_dir/server.log" 2>&1 &
  local web_pid=$!
  trap 'kill "$web_pid" 2>/dev/null || true; wait "$web_pid" 2>/dev/null || true' RETURN

  local ready=0
  for _ in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:${web_port}/api/overview" >"$out_dir/overview.json" 2>/dev/null; then
      ready=1
      break
    fi
    sleep 0.15
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "ERROR: famlr web did not become ready on port $web_port" >&2
    cat "$out_dir/server.log" >&2 || true
    exit 1
  fi

  node --input-type=module -e '
    import fs from "node:fs";
    const base = `http://127.0.0.1:${process.argv[1]}`;
    const outDir = process.argv[2];

    const htmlRes = await fetch(base + "/");
    if (htmlRes.status !== 200) throw new Error(`Expected 200 for /, got ${htmlRes.status}`);
    const html = await htmlRes.text();
    const assetPaths = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(m => m[1]);
    if (assetPaths.length === 0) throw new Error("Expected /assets/ script or stylesheet in HTML");
    for (const assetPath of assetPaths) {
      const r = await fetch(base + assetPath);
      if (r.status !== 200) throw new Error(`Expected 200 for ${assetPath}, got ${r.status}`);
    }
    const r404 = await fetch(base + "/nope-missing");
    if (r404.status !== 404) throw new Error(`Expected 404 for unknown asset, got ${r404.status}`);

    const overview = JSON.parse(fs.readFileSync(`${outDir}/overview.json`, "utf8"));
    if (overview.daemonStatus?.status !== "ok") {
      throw new Error("Unexpected overview daemonStatus: " + JSON.stringify(overview));
    }

    const sseRes = await fetch(base + "/api/events");
    if (sseRes.status !== 200 || !sseRes.headers.get("content-type")?.includes("text/event-stream")) {
      throw new Error("Expected SSE text/event-stream");
    }
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseHead = "";
    const sseDeadline = Date.now() + 4000;
    while (Date.now() < sseDeadline && !sseHead.includes("event: overview")) {
      const { value, done } = await reader.read();
      if (done) break;
      sseHead += decoder.decode(value ?? new Uint8Array(), { stream: true });
    }
    await reader.cancel();
    if (!sseHead.includes("event: overview")) {
      throw new Error("Expected initial SSE overview frame, got: " + sseHead);
    }
    fs.writeFileSync(`${outDir}/sse-head.txt`, sseHead, "utf8");

    const goalCreate = await (await fetch(base + "/api/goals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "web-smoke-goal", title: "Web Smoke Goal" }),
    })).json();
    if (goalCreate.status !== "active") throw new Error("Goal create failed: " + JSON.stringify(goalCreate));
    const goalPause = await (await fetch(`${base}/api/goals/${goalCreate.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "paused", reason: "smoke" }),
    })).json();
    if ((goalPause.goal?.status ?? goalPause.status) !== "paused") throw new Error("Goal pause failed: " + JSON.stringify(goalPause));
    await fetch(`${base}/api/goals/${goalCreate.id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "cancelled", reason: "smoke cleanup" }),
    });

    const initialRev = overview.policy.revision;
    const polUp = await (await fetch(base + "/api/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxWorkers: 5 }),
    })).json();
    if ((polUp.value?.maxWorkers ?? polUp.maxWorkers) !== 5) throw new Error("Policy update failed: " + JSON.stringify(polUp));
    const polRb = await (await fetch(base + "/api/policy/rollback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revision: initialRev }),
    })).json();
    if (polRb.revision <= initialRev) throw new Error("Policy rollback did not create new revision");

    const srcOff = await (await fetch(base + "/api/sources/cron/toggle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    })).json();
    if ((srcOff.source?.enabled ?? srcOff.enabled) !== false) throw new Error("Source disable failed: " + JSON.stringify(srcOff));
    await fetch(base + "/api/sources/cron/toggle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });

    const wikiPut = await (await fetch(base + "/api/wiki/file", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "notes/smoke-web.md", content: "# Web Smoke\nok\n" }),
    })).json();
    if (!wikiPut.committed) throw new Error("Expected wiki PUT to commit: " + JSON.stringify(wikiPut));
    const wikiGet = await (await fetch(base + "/api/wiki/file?path=notes/smoke-web.md")).json();
    if (!String(wikiGet.content ?? "").includes("Web Smoke")) throw new Error("Wiki GET mismatch");
    for (const bad of ["../state.db", ".git/HEAD"]) {
      const rBad = await fetch(`${base}/api/wiki/file?path=${encodeURIComponent(bad)}`);
      if (rBad.status !== 400) throw new Error(`Expected 400 for ${bad}, got ${rBad.status}`);
    }

    const logsOk = await fetch(base + "/api/logs?target=daemon&lines=20");
    const logsBad = await fetch(base + "/api/logs?target=invalid");
    if (logsOk.status !== 200 || logsBad.status !== 400) throw new Error("Unexpected logs status");

    await fetch(base + "/api/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    const chatRes = await (await fetch(base + "/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "web paused check", wait: false }),
    })).json();
    if (!chatRes.triggerId) throw new Error("Expected triggerId from /api/chat");
    await fetch(base + "/api/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paused: false }),
    });

    const missingTicket = await fetch(base + "/api/tickets/tkt_missing");
    if (missingTicket.status !== 404) throw new Error("Expected 404 for missing ticket");
  ' "$web_port" "$out_dir"

  git -C "$FAMLR_HOME/wiki" log -n 1 --oneline >"$out_dir/wiki-git-log.txt"
  echo "SMOKE_WEB_OK evidence=$out_dir"
}

cmd_smoke_web_browser() {
  assert_isolated
  local detected_chrome=""
  if [[ -z "${CHROME_BIN:-}" ]] && detected_chrome="$(resolve_chrome_bin)"; then
    export CHROME_BIN="$detected_chrome"
  fi
  python3 -c "import playwright" 2>/dev/null || {
    echo "ERROR: python3 playwright package not installed" >&2
    exit 1
  }

  local out_dir="$EVIDENCE_DIR/web-browser"
  mkdir -p "$out_dir" "$FAMLR_HOME/logs" "$FAMLR_HOME/wiki/wiki/goals"
  printf '[daemon] smoke-web-browser initialized\n' >>"$FAMLR_HOME/logs/daemon.log"
  printf '[cron] smoke-web-browser cron log ready\n' >>"$FAMLR_HOME/logs/cron.log"
  printf '# Browser Paused Goal\n\nSeeded for E2E verification.\n' >"$FAMLR_HOME/wiki/wiki/goals/browser-paused-goal.md"

  # Seed realistic Goal & Tickets (1 active feishu, 1 attention cron) into state.db
  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    const now = new Date().toISOString();

    const pausedGoal = {
      id: "goal_browser_paused",
      slug: "browser-paused-goal",
      title: "Browser Paused Goal",
      status: "paused",
      wikiPath: "wiki/goals/browser-paused-goal.md",
      channel: { source: "local", thread: { source: "local", id: "goal:browser-paused-goal" } },
      consecutiveFailures: 2,
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      "INSERT OR REPLACE INTO goals (id, slug, status, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(pausedGoal.id, pausedGoal.slug, pausedGoal.status, now, now, JSON.stringify(pausedGoal));

    const activeTicket = {
      id: "tkt_browser_active",
      slug: "browser-active-ticket",
      title: "Browser Active Ticket",
      scope: "Active ticket for board and modal E2E verification",
      mandate: { source: "feishu" },
      origin: { triggerId: "trg_browser_1", triggerIds: ["trg_browser_1"] },
      channels: [{ source: "feishu", thread: { source: "feishu", id: "oc_browser_1" } }],
      inputs: [{ kind: "trigger", at: now, text: "Initial feishu trigger" }],
      undelivered: [],
      assignments: [{
        id: "asgn_browser_1",
        driver: "claude",
        state: "running",
        assignedAt: now,
        report: { state: "working", summary: "Running browser E2E checks" },
      }],
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      "INSERT OR REPLACE INTO tickets (id, slug, ended, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(activeTicket.id, activeTicket.slug, 0, now, now, JSON.stringify(activeTicket));

    const attnTicket = {
      id: "tkt_browser_attn",
      slug: "browser-attention-ticket",
      title: "Browser Attention Ticket",
      scope: "Attention ticket for inbox E2E verification",
      goalId: pausedGoal.id,
      mandate: { source: "cron" },
      origin: { triggerId: "trg_browser_2", triggerIds: ["trg_browser_2"] },
      channels: [{ source: "cron", thread: { source: "cron", id: "cron_browser_1" } }],
      inputs: [{ kind: "trigger", at: now, text: "Cron probe triggered attention" }],
      undelivered: [],
      assignments: [{
        id: "asgn_browser_2",
        driver: "codex",
        state: "done",
        assignedAt: now,
        report: { state: "attention", summary: "Needs human confirmation to proceed" },
      }],
      attention: { question: "Approve browser deployment step?", raisedAt: now },
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      "INSERT OR REPLACE INTO tickets (id, slug, ended, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(attnTicket.id, attnTicket.slug, 0, now, now, JSON.stringify(attnTicket));
    db.close();
  ' "$FAMLR_HOME/state.db"

  local web_port
  web_port="$(node --input-type=module -e '
    import net from "node:net";
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
  ')"

  FAMLR_HERDR_SESSION="$FAMLR_HERDR_SESSION" famlr --home "$FAMLR_HOME" web start --host 127.0.0.1 --port "$web_port" >"$out_dir/web-start.json"
  trap 'famlr --home "$FAMLR_HOME" web stop >/dev/null 2>&1 || true' RETURN

  local ready=0
  for _ in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:${web_port}/api/overview" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.15
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "ERROR: famlr web start did not become ready on port $web_port" >&2
    exit 1
  fi

  python3 "$SCRIPT_DIR/verify-web-browser.py" --url "http://127.0.0.1:${web_port}" --out-dir "$out_dir"
  echo "SMOKE_WEB_BROWSER_OK evidence=$out_dir"
}

cmd_smoke_web_mobile() {
  assert_isolated
  local detected_chrome=""
  if [[ -z "${CHROME_BIN:-}" ]] && detected_chrome="$(resolve_chrome_bin)"; then
    export CHROME_BIN="$detected_chrome"
  fi
  python3 -c "import playwright" 2>/dev/null || {
    echo "ERROR: python3 playwright package not installed" >&2
    exit 1
  }

  local out_dir="$EVIDENCE_DIR/web-mobile"
  mkdir -p "$out_dir" "$FAMLR_HOME/logs" "$FAMLR_HOME/wiki/wiki/goals"
  printf '# Mobile Paused Goal\n\nSeeded for mobile E2E verification.\n' >"$FAMLR_HOME/wiki/wiki/goals/mobile-paused-goal.md"

  # Seed adversarial fixtures (long protocol-laden scope, raw IDs/paths, paused goal)
  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    const now = new Date().toISOString();

    const pausedGoal = {
      id: "goal_mobile_paused",
      slug: "mobile-paused-goal",
      title: "Mobile Paused Goal",
      status: "paused",
      wikiPath: "wiki/goals/mobile-paused-goal.md",
      channel: { source: "local", thread: { source: "local", id: "goal:mobile-paused-goal" } },
      consecutiveFailures: 2,
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      "INSERT OR REPLACE INTO goals (id, slug, status, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(pausedGoal.id, pausedGoal.slug, pausedGoal.status, now, now, JSON.stringify(pausedGoal));

    const longScope = [
      "[FAMLR WORKER INPUTS]",
      "ticketId: tkt_mobile_adv_1",
      "assignmentId: asg_mobile_adv_1",
      "chatId: oc_2bdc32e193061838f28dcbadb9d7fe85",
      "Target repo: /workspace/demo/famlr",
      "Investigate and summarize mobile dashboard card rendering, SSE delivery latency, and layout bounds across all views so users only see crisp summaries without internal IDs or overly long raw protocol dumps.",
    ].join(" ");

    const activeTicket = {
      id: "tkt_mobile_adv_1",
      slug: "mobile-adv-active",
      title: "Mobile UX check for tkt_mobile_adv_1 in /workspace/demo/famlr",
      scope: longScope,
      mandate: { source: "feishu" },
      origin: { triggerId: "trg_mobile_1", triggerIds: ["trg_mobile_1"] },
      channels: [{ source: "feishu", thread: { source: "feishu", id: "oc_2bdc32e193061838f28dcbadb9d7fe85" } }],
      inputs: [{ kind: "trigger", at: now, text: longScope }],
      undelivered: [],
      assignments: [{
        id: "asgn_mobile_1",
        driver: "claude",
        state: "running",
        assignedAt: now,
        report: { state: "working", summary: longScope },
      }],
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      "INSERT OR REPLACE INTO tickets (id, slug, ended, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(activeTicket.id, activeTicket.slug, 0, now, now, JSON.stringify(activeTicket));

    const attnTicket = {
      id: "tkt_mobile_adv_2",
      slug: "mobile-adv-attn",
      title: "Approve rollout for oc_936ee2d477f550249dc316b0067387e1",
      scope: longScope,
      goalId: pausedGoal.id,
      mandate: { source: "cron" },
      origin: { triggerId: "trg_mobile_2", triggerIds: ["trg_mobile_2"] },
      channels: [{ source: "cron", thread: { source: "cron", id: "cron_mobile_adv_1" } }],
      inputs: [{ kind: "trigger", at: now, text: "Cron probe triggered attention for tkt_mobile_adv_2" }],
      undelivered: [],
      assignments: [{
        id: "asgn_mobile_2",
        driver: "codex",
        state: "done",
        assignedAt: now,
        report: { state: "attention", summary: longScope },
      }],
      attention: {
        question: "Confirm deploy after reviewing ticket_c1411aaa67bbcd31 in /workspace/demo/famlr?",
        raisedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      "INSERT OR REPLACE INTO tickets (id, slug, ended, created_at, updated_at, payload) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(attnTicket.id, attnTicket.slug, 0, now, now, JSON.stringify(attnTicket));
    db.close();
  ' "$FAMLR_HOME/state.db"

  local web_port
  web_port="$(node --input-type=module -e '
    import net from "node:net";
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
  ')"

  famlr --home "$FAMLR_HOME" policy pause >/dev/null
  FAMLR_HERDR_SESSION="$FAMLR_HERDR_SESSION" famlr --home "$FAMLR_HOME" web start --host 127.0.0.1 --port "$web_port" >"$out_dir/web-start.json"
  trap 'famlr --home "$FAMLR_HOME" web stop >/dev/null 2>&1 || true; famlr --home "$FAMLR_HOME" policy resume >/dev/null 2>&1 || true' RETURN

  local ready=0
  for _ in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:${web_port}/api/overview" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.15
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "ERROR: famlr web start did not become ready on port $web_port" >&2
    exit 1
  fi

  python3 "$SCRIPT_DIR/verify-web-mobile.py" --url "http://127.0.0.1:${web_port}" --out-dir "$out_dir" --famlr-home "$FAMLR_HOME"
  echo "SMOKE_WEB_MOBILE_OK evidence=$out_dir"
}

cmd_capture_evidence() {
  assert_isolated
  local snap_dir="$EVIDENCE_DIR/snapshot"
  mkdir -p "$snap_dir"

  cp -f "$FAMLR_HOME/logs/daemon.log" "$snap_dir/daemon.log" 2>/dev/null || true
  famlr --home "$FAMLR_HOME" trace --json >"$snap_dir/trace.json" 2>&1 || true
  famlr --home "$FAMLR_HOME" policy show >"$snap_dir/policy-show.json" 2>&1 || true
  famlr --home "$FAMLR_HOME" sources list >"$snap_dir/sources-list.json" 2>&1 || true
  famlr --home "$FAMLR_HOME" tickets list >"$snap_dir/tickets-list.json" 2>&1 || true
  famlr --home "$FAMLR_HOME" goals list >"$snap_dir/goals-list.json" 2>&1 || true
  herdr --session "$FAMLR_HERDR_SESSION" agent list >"$snap_dir/herdr-agents.txt" 2>&1 || true
  git -C "$FAMLR_HOME/wiki" status -sb >"$snap_dir/wiki-status.txt" 2>&1 || true
  git -C "$FAMLR_HOME/wiki" diff >"$snap_dir/wiki-diff.txt" 2>&1 || true

  node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    import fs from "node:fs";
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const tables = ["triggers", "decisions", "tickets", "goals", "outbox", "sources", "versions"];
    const counts = {};
    for (const t of tables) {
      counts[t] = db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c;
    }
    const latestPolicy = db.prepare("SELECT revision, origin, created_at FROM versions WHERE scope = ? ORDER BY revision DESC LIMIT 1").get("policy");
    db.close();
    fs.writeFileSync(process.argv[2], JSON.stringify({ counts, latestPolicy }, null, 2), "utf8");
  ' "$FAMLR_HOME/state.db" "$snap_dir/state-summary.json"

  echo "EVIDENCE_CAPTURED dir=$snap_dir"
}

cmd_cleanup() {
  assert_isolated
  if [[ -x "$VERIFY_BIN/famlr" && -d "$FAMLR_HOME" ]]; then
    famlr --home "$FAMLR_HOME" daemon stop >/dev/null 2>&1 || true
  fi
  if command -v herdr >/dev/null 2>&1; then
    if herdr session list 2>/dev/null | grep -Fwq "$FAMLR_HERDR_SESSION"; then
      herdr session stop "$FAMLR_HERDR_SESSION" >/dev/null 2>&1 || true
      herdr session delete "$FAMLR_HERDR_SESSION" >/dev/null 2>&1 || true
    fi
  fi
  rm -rf "$FAMLR_HOME" "$VERIFY_BIN"
  echo "CLEANUP_OK evidence_preserved=$EVIDENCE_DIR"
  ls -la "$EVIDENCE_DIR"
}

cmd_smoke_v06() {
  assert_isolated
  local out_dir="$EVIDENCE_DIR/v06"
  mkdir -p "$out_dir"

  test -f "$FAMLR_HOME/famlr.config.json"

  local sources_json
  sources_json="$(famlr --home "$FAMLR_HOME" sources list)"
  printf '%s\n' "$sources_json" >"$out_dir/sources.json"

  node --input-type=module -e '
    import fs from "node:fs";
    const sources = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const byId = new Map(sources.map(s => [s.id, s]));
    if (!byId.has("telemetry")) throw new Error("Expected seeded telemetry source");
    const cron = byId.get("cron");
    if (!cron) throw new Error("Expected seeded cron source");
    const jobs = cron.config?.jobs ?? [];
    if (!jobs.some(j => j.id === "proactive-heartbeat" && j.kind === "heartbeat")) {
      throw new Error("Expected proactive-heartbeat job in cron config");
    }
  ' "$out_dir/sources.json"

  famlr --home "$FAMLR_HOME" internal source-telemetry >"$out_dir/telemetry-tick.json"

  # Verify tiered sourceCrudApproval blocks unapproved external source creation via famlr-mcp
  node --input-type=module -e '
    import { spawnSync } from "node:child_process";
    const reqs = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "v06", version: "1.0.0" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "famlr_configure",
          arguments: {
            action: "upsertSource",
            source: { id: "v06-blocked-probe", title: "Blocked", kind: "interval", command: "echo hi", schedule: "60000", mode: "auto", enabled: true, config: {} }
          }
        }
      })
    ].join("\n") + "\n";
    const res = spawnSync("famlr-mcp", ["--home", process.argv[1], "--role", "main"], { input: reqs, encoding: "utf8" });
    if (res.status !== 0) throw new Error("famlr-mcp failed: " + res.stderr);
    const lines = res.stdout.trim().split("\n").map(l => JSON.parse(l));
    const toolRes = lines.find(l => l.id === 2);
    const text = toolRes?.result?.content?.[0]?.text ?? "";
    if (!text.includes("approvalRequired") || !text.includes("approvalId")) {
      throw new Error("Expected approvalRequired + approvalId from unapproved external source creation, got: " + text);
    }
  ' "$FAMLR_HOME"

  local web_port
  web_port="$(node --input-type=module -e '
    import net from "node:net";
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });
  ')"

  FAMLR_HERDR_SESSION="$FAMLR_HERDR_SESSION" famlr --home "$FAMLR_HOME" web --host 127.0.0.1 --port "$web_port" >"$out_dir/web.log" 2>&1 &
  local web_pid=$!
  trap 'kill "$web_pid" 2>/dev/null || true; wait "$web_pid" 2>/dev/null || true' RETURN

  local ready=0
  for _ in $(seq 1 40); do
    if curl -fsS "http://127.0.0.1:${web_port}/api/overview" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.15
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "ERROR: famlr web did not become ready for smoke-v06" >&2
    exit 1
  fi

  curl -fsS "http://127.0.0.1:${web_port}/api/plugins/panels" >"$out_dir/plugin-panels.json"
  curl -fsS "http://127.0.0.1:${web_port}/api/hosts/sessions" >"$out_dir/host-sessions.json"

  node --input-type=module -e '
    import fs from "node:fs";
    const panels = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (!Array.isArray(panels.panels) || panels.panels.length < 1) {
      throw new Error("Expected at least 1 builtin plugin panel");
    }
    const hosts = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    if (!Array.isArray(hosts.sessions)) {
      throw new Error("Expected sessions array from /api/hosts/sessions");
    }
  ' "$out_dir/plugin-panels.json" "$out_dir/host-sessions.json"

  echo "SMOKE_V06_OK"
}

subcommand="${1:-}"
if [[ -z "$subcommand" ]]; then
  usage
  exit 1
fi
shift
load_env_file "$@"

case "$subcommand" in
  launch) cmd_launch ;;
  doctor) cmd_doctor ;;
  configure-agy) cmd_configure_agy ;;
  smoke-l1) cmd_smoke_l1 ;;
  smoke-l3a-feishu) cmd_smoke_l3a_feishu ;;
  smoke-v05-goals) cmd_smoke_v05_goals ;;
  smoke-v06) cmd_smoke_v06 ;;
  smoke-web) cmd_smoke_web ;;
  smoke-web-browser) cmd_smoke_web_browser ;;
  smoke-web-mobile) cmd_smoke_web_mobile ;;
  smoke-docker-install) bash "$REPO_ROOT/scripts/verify-docker-install.sh" --cleanup ;;
  capture-evidence) cmd_capture_evidence ;;
  cleanup) cmd_cleanup ;;
  -h|--help|help) usage ;;
  *)
    echo "Unknown subcommand: $subcommand" >&2
    usage
    exit 1
    ;;
esac
