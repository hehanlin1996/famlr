#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
HOST="127.0.0.1"
PORT="4310"
FAMLR_HOME_ARG=""
AUTH_TOKEN_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --host)
      HOST="${2:-}"
      shift 2
      ;;
    --port)
      PORT="${2:-}"
      shift 2
      ;;
    --home)
      FAMLR_HOME_ARG="${2:-}"
      shift 2
      ;;
    --auth-token)
      AUTH_TOKEN_ARG="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$REPO_ROOT"

EFFECTIVE_HOME="${FAMLR_HOME_ARG:-${FAMLR_HOME:-$HOME/.famlr}}"

resolve_web_auth_token() {
  if [[ -n "$AUTH_TOKEN_ARG" ]]; then
    printf '%s' "$AUTH_TOKEN_ARG"
    return
  fi
  if [[ -n "${FAMLR_WEB_TOKEN:-}" ]]; then
    printf '%s' "$FAMLR_WEB_TOKEN"
    return
  fi
  local cfg_file="$EFFECTIVE_HOME/famlr.config.json"
  if [[ -f "$cfg_file" ]]; then
    node -e '
      const fs = require("node:fs");
      try {
        const parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const tok = parsed?.web?.authToken;
        if (typeof tok === "string" && tok.trim() !== "") process.stdout.write(tok.trim());
      } catch {}
    ' "$cfg_file"
  fi
}

is_loopback_host() {
  local h
  h="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  [[ "$h" == "localhost" || "$h" == "::1" || "$h" == "[::1]" || "$h" =~ ^127\.([0-9]{1,3}\.){2}[0-9]{1,3}$ ]]
}

RESOLVED_TOKEN="$(resolve_web_auth_token)"
if ! is_loopback_host "$HOST" && [[ -z "$RESOLVED_TOKEN" ]]; then
  echo "[safe-release-restart] ERROR: Refusing non-loopback host '$HOST' without Web authentication token." >&2
  echo "[safe-release-restart] Pass --auth-token <token>, export FAMLR_WEB_TOKEN, or set web.authToken in $EFFECTIVE_HOME/famlr.config.json." >&2
  exit 2
fi

PREV_HEAD="$(git rev-parse HEAD)"
HOME_FLAGS=()
if [[ -n "$FAMLR_HOME_ARG" ]]; then
  HOME_FLAGS+=(--home "$FAMLR_HOME_ARG")
fi
AUTH_FLAGS=()
if [[ -n "$AUTH_TOKEN_ARG" ]]; then
  AUTH_FLAGS+=(--auth-token "$AUTH_TOKEN_ARG")
fi

CHECK_HOST="$HOST"
if [[ "$CHECK_HOST" == "0.0.0.0" || "$CHECK_HOST" == "::" || "$CHECK_HOST" == "[::]" ]]; then
  CHECK_HOST="127.0.0.1"
fi

AUTH_PREVIEW="none"
if [[ -n "$RESOLVED_TOKEN" ]]; then
  AUTH_PREVIEW="Bearer ***"
fi

echo "[safe-release-restart] repo=$REPO_ROOT prev_head=$PREV_HEAD host=$HOST port=$PORT auth=$AUTH_PREVIEW dry_run=$DRY_RUN"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] would run: pnpm build"
  echo "[dry-run] would run: node dist/cli/main.js ${HOME_FLAGS[*]:-} restart --host $HOST --port $PORT ${AUTH_TOKEN_ARG:+--auth-token ***}"
  echo "[dry-run] would verify: node dist/cli/main.js ${HOME_FLAGS[*]:-} doctor"
  echo "[dry-run] would verify: curl -fsS ${RESOLVED_TOKEN:+-H 'Authorization: Bearer ***' }http://$CHECK_HOST:$PORT/api/overview"
  echo "[dry-run] on failure, would rollback to $PREV_HEAD, rebuild, and restart"
  exit 0
fi

rollback() {
  echo "[safe-release-restart] verification failed, rolling back to $PREV_HEAD" >&2
  git checkout --detach "$PREV_HEAD"
  pnpm build
  node dist/cli/main.js "${HOME_FLAGS[@]}" restart --host "$HOST" --port "$PORT" "${AUTH_FLAGS[@]}"
}

pnpm build
if ! node dist/cli/main.js "${HOME_FLAGS[@]}" restart --host "$HOST" --port "$PORT" "${AUTH_FLAGS[@]}"; then
  rollback
  exit 1
fi

if ! node dist/cli/main.js "${HOME_FLAGS[@]}" doctor; then
  rollback
  exit 1
fi

CURL_HEADERS=()
if [[ -n "$RESOLVED_TOKEN" ]]; then
  CURL_HEADERS+=(-H "Authorization: Bearer $RESOLVED_TOKEN")
fi

if ! curl -fsS "${CURL_HEADERS[@]}" "http://$CHECK_HOST:$PORT/api/overview" >/dev/null; then
  rollback
  exit 1
fi

echo "[safe-release-restart] release verified and healthy at http://$CHECK_HOST:$PORT"
