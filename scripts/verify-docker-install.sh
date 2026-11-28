#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

CLEANUP_IMAGE=0
for arg in "$@"; do
  case "$arg" in
    --cleanup)
      CLEANUP_IMAGE=1
      ;;
    -h|--help)
      cat <<'EOF'
Usage: verify-docker-install.sh [--cleanup]

Builds a bare ubuntu:24.04 Docker image, runs scripts/install.sh --from-local /src --non-interactive,
and verifies famlr doctor, init, daemon lifecycle, CLI commands, and famlr-mcp stdio JSON-RPC
in a fresh login shell.

Options:
  --cleanup   Remove the temporary verification Docker image after completion
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

RUN_ID="$(date +%Y%m%d-%H%M%S)-$$"
IMAGE_TAG="famlr-verify-install:${RUN_ID}"
CONTAINER_NAME="famlr-verify-install-${RUN_ID}"
TMP_CONTEXT="$(mktemp -d /tmp/famlr-docker-ctx.XXXXXX)"

cleanup() {
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  if [[ "$CLEANUP_IMAGE" -eq 1 ]]; then
    docker rmi -f "$IMAGE_TAG" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_CONTEXT"
}
trap cleanup EXIT

echo "[verify-docker-install] Preparing clean build context in $TMP_CONTEXT..."
tar \
  --exclude=node_modules \
  --exclude=dist \
  --exclude=.worktrees \
  --exclude=.git \
  --exclude=.superpowers \
  -cf - -C "$REPO_ROOT" . | tar -xf - -C "$TMP_CONTEXT"

BUILD_ARGS=()
for var in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
  if [[ -n "${!var:-}" ]]; then
    BUILD_ARGS+=(--build-arg "${var}=${!var}")
  fi
done

echo "[verify-docker-install] Building bare ubuntu:24.04 image ($IMAGE_TAG)..."
docker build \
  --network=host \
  "${BUILD_ARGS[@]}" \
  -f "$TMP_CONTEXT/docker/Dockerfile.verify-install" \
  -t "$IMAGE_TAG" \
  "$TMP_CONTEXT"

RUN_ENV_ARGS=()
for var in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
  if [[ -n "${!var:-}" ]]; then
    RUN_ENV_ARGS+=(-e "${var}=${!var}")
  fi
done

echo "[verify-docker-install] Running full-isolation install & smoke in container ($CONTAINER_NAME)..."
docker run -i \
  --name "$CONTAINER_NAME" \
  --network=host \
  "${RUN_ENV_ARGS[@]}" \
  "$IMAGE_TAG" \
  /bin/bash -s <<'DOCKER_EOF'
set -euo pipefail
/src/scripts/install.sh --from-local /src --non-interactive

bash -lc '
  set -euo pipefail
  which famlr famlr-mcp herdr
  node -v
  herdr --version

  famlr doctor --json
  famlr init --owner-open-id ou_docker_verify
  famlr policy pause >/dev/null
  famlr daemon start
  famlr daemon status
  famlr policy show
  famlr sources list
  famlr goals list
  famlr trace --json

  node --input-type=module <<'\''NODE_EOF'\''
    import { spawn } from "node:child_process";
    const child = spawn("famlr-mcp", [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const reqs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "docker-verify", version: "1.0.0" } } },
      { jsonrpc: "2.0", id: 2, method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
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
    if (!stdout.includes("\"id\":1") || !stdout.includes("\"id\":3") || !stdout.includes("famlr_goal")) {
      throw new Error("Unexpected famlr-mcp output: stdout=" + stdout + " stderr=" + stderr);
    }
NODE_EOF

  famlr daemon stop
  echo "DOCKER_INSTALL_VERIFY_OK"
'
DOCKER_EOF
