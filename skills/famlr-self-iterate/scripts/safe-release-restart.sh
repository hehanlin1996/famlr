#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
HOST="127.0.0.1"
PORT="4310"
FAMLR_HOME_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --host)
      HOST="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    --home)
      FAMLR_HOME_ARG="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
cd "$REPO_ROOT"

PREV_HEAD="$(git rev-parse HEAD)"
HOME_FLAGS=()
if [[ -n "$FAMLR_HOME_ARG" ]]; then
  HOME_FLAGS+=(--home "$FAMLR_HOME_ARG")
fi

echo "[safe-release-restart] repo=$REPO_ROOT prev_head=$PREV_HEAD host=$HOST port=$PORT dry_run=$DRY_RUN"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] would run: pnpm build"
  echo "[dry-run] would run: node dist/cli/main.js ${HOME_FLAGS[*]:-} restart --host $HOST --port $PORT"
  echo "[dry-run] would verify: node dist/cli/main.js ${HOME_FLAGS[*]:-} doctor"
  echo "[dry-run] would verify: curl -fsS http://$HOST:$PORT/api/overview"
  echo "[dry-run] on failure, would rollback to $PREV_HEAD, rebuild, and restart"
  exit 0
fi

rollback() {
  echo "[safe-release-restart] verification failed, rolling back to $PREV_HEAD" >&2
  git checkout --detach "$PREV_HEAD"
  pnpm build
  node dist/cli/main.js "${HOME_FLAGS[@]}" restart --host "$HOST" --port "$PORT"
}

pnpm build
if ! node dist/cli/main.js "${HOME_FLAGS[@]}" restart --host "$HOST" --port "$PORT"; then
  rollback
  exit 1
fi

if ! node dist/cli/main.js "${HOME_FLAGS[@]}" doctor; then
  rollback
  exit 1
fi

CHECK_HOST="$HOST"
if [[ "$CHECK_HOST" == "0.0.0.0" ]]; then
  CHECK_HOST="127.0.0.1"
fi

if ! curl -fsS "http://$CHECK_HOST:$PORT/api/overview" >/dev/null; then
  rollback
  exit 1
fi

echo "[safe-release-restart] release verified and healthy at http://$CHECK_HOST:$PORT"
