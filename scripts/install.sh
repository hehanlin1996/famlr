#!/usr/bin/env bash
set -euo pipefail

FAMLR_REPO_URL="${FAMLR_REPO_URL:-https://github.com/hehanlin1996/famlr.git}"
FAMLR_REF="${FAMLR_REF:-master}"

PREFIX="${HOME}/.local/share/famlr"
BIN_DIR="${HOME}/.local/bin"
FROM_LOCAL=""
NON_INTERACTIVE=0
MODIFY_PATH=1

log() {
  printf '[famlr-install] %s\n' "$*"
}

warn() {
  printf '[famlr-install] WARN: %s\n' "$*" >&2
}

die() {
  printf '[famlr-install] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
famlr one-click installer

Usage:
  install.sh [options]

Options:
  --prefix <dir>        Installation prefix (default: ~/.local/share/famlr)
  --bin-dir <dir>       Directory for famlr / famlr-mcp shims (default: ~/.local/bin)
  --from-local <path>   Install from a local famlr checkout instead of cloning GitHub
  --non-interactive     Do not prompt for confirmation
  --no-modify-path      Do not append BIN_DIR to shell rc files (~/.profile, ~/.bashrc, ~/.zshrc)
  -h, --help            Show this help message
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --prefix)
        PREFIX="${2:-}"
        [[ -n "$PREFIX" ]] || die "--prefix requires a directory argument"
        shift 2
        ;;
      --bin-dir)
        BIN_DIR="${2:-}"
        [[ -n "$BIN_DIR" ]] || die "--bin-dir requires a directory argument"
        shift 2
        ;;
      --from-local)
        FROM_LOCAL="${2:-}"
        [[ -n "$FROM_LOCAL" ]] || die "--from-local requires a directory argument"
        shift 2
        ;;
      --non-interactive)
        NON_INTERACTIVE=1
        shift
        ;;
      --no-modify-path)
        MODIFY_PATH=0
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown argument: $1 (run with --help for usage)"
        ;;
    esac
  done
}

detect_local_checkout() {
  if [[ -n "$FROM_LOCAL" ]]; then
    [[ -d "$FROM_LOCAL" ]] || die "--from-local directory does not exist: $FROM_LOCAL"
    FROM_LOCAL="$(cd "$FROM_LOCAL" && pwd)"
    return
  fi

  local source_path="${BASH_SOURCE[0]:-}"
  if [[ -n "$source_path" && -f "$source_path" ]]; then
    local script_dir candidate_repo
    script_dir="$(cd "$(dirname "$source_path")" && pwd)"
    candidate_repo="$(cd "$script_dir/.." && pwd)"
    if [[ -f "$candidate_repo/package.json" && -f "$candidate_repo/src/cli/main.ts" ]]; then
      if grep -q '"name": "famlr"' "$candidate_repo/package.json"; then
        FROM_LOCAL="$candidate_repo"
      fi
    fi
  fi
}

run_privileged() {
  if [[ "$(id -u)" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    die "Missing privileges to run: $*. Re-run as root or install sudo."
  fi
}

ensure_base_tools() {
  local need_install=0
  for cmd in curl git tar xz; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      need_install=1
      break
    fi
  done

  if [[ "$(uname -s)" == "Linux" ]]; then
    if [[ ! -f /etc/ssl/certs/ca-certificates.crt && ! -f /etc/pki/tls/certs/ca-bundle.crt ]]; then
      need_install=1
    fi
  fi

  if [[ "$need_install" -eq 0 ]]; then
    return
  fi

  log "Installing missing base tools (curl, git, tar, xz, ca-certificates)..."
  if command -v apt-get >/dev/null 2>&1; then
    run_privileged env DEBIAN_FRONTEND=noninteractive apt-get update
    run_privileged env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      curl git tar xz-utils ca-certificates
  elif command -v apk >/dev/null 2>&1; then
    run_privileged apk add --no-cache curl git tar xz ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    run_privileged dnf install -y curl git tar xz ca-certificates
  elif command -v brew >/dev/null 2>&1; then
    brew install curl git xz
  else
    die "Missing base tools (curl, git, tar, xz, ca-certificates) and no supported package manager (apt-get/apk/dnf/brew) found."
  fi
}

node_major_version() {
  local node_bin="$1"
  local raw
  raw="$("$node_bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  printf '%s' "$raw"
}

verify_sha256_checksum() {
  local file_path="$1"
  local expected_hex="$2"
  local label="${3:-artifact}"

  if [[ ! "$expected_hex" =~ ^[0-9a-fA-F]{64}$ ]]; then
    die "Invalid expected SHA-256 digest for ${label}: ${expected_hex}"
  fi
  [[ -f "$file_path" ]] || die "Missing file for SHA-256 verification (${label}): $file_path"

  local actual_hex=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual_hex="$(sha256sum "$file_path" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual_hex="$(shasum -a 256 "$file_path" | awk '{print $1}')"
  elif command -v openssl >/dev/null 2>&1; then
    actual_hex="$(openssl dgst -sha256 "$file_path" | awk '{print $NF}')"
  else
    die "Cannot verify SHA-256 checksum for ${label}: neither sha256sum, shasum, nor openssl is installed."
  fi

  local norm_expected norm_actual
  norm_expected="$(printf '%s' "$expected_hex" | tr '[:upper:]' '[:lower:]')"
  norm_actual="$(printf '%s' "$actual_hex" | tr '[:upper:]' '[:lower:]')"
  if [[ "$norm_actual" != "$norm_expected" ]]; then
    rm -f "$file_path"
    die "SHA-256 checksum mismatch for ${label}! Expected ${norm_expected}, got ${norm_actual}."
  fi
  log "Verified SHA-256 checksum for ${label} (${norm_actual:0:16}...)"
}

ensure_node24() {
  local existing_node=""
  if command -v node >/dev/null 2>&1; then
    existing_node="$(command -v node)"
    local major
    major="$(node_major_version "$existing_node")"
    if [[ "$major" -ge 24 ]] && "$existing_node" -e 'import("node:sqlite")' >/dev/null 2>&1; then
      NODE_BIN="$existing_node"
      log "Using existing Node.js $("$NODE_BIN" -v) at $NODE_BIN"
      return
    fi
    warn "Existing node at $existing_node (v$("$existing_node" -v 2>/dev/null || echo unknown)) is < 24 or lacks node:sqlite; installing Node.js 24 LTS..."
  fi

  local os_raw arch_raw os_name arch_name
  os_raw="$(uname -s)"
  arch_raw="$(uname -m)"

  case "$os_raw" in
    Linux) os_name="linux" ;;
    Darwin) os_name="darwin" ;;
    *) die "Unsupported OS for automatic Node.js 24 install: $os_raw" ;;
  esac

  case "$arch_raw" in
    x86_64|amd64) arch_name="x64" ;;
    aarch64|arm64) arch_name="arm64" ;;
    *) die "Unsupported architecture for automatic Node.js 24 install: $arch_raw" ;;
  esac

  local dist_base_url="${FAMLR_NODE_DIST_URL:-https://nodejs.org/dist/latest-v24.x}"
  dist_base_url="${dist_base_url%/}"
  local shasums_url="${dist_base_url}/SHASUMS256.txt"
  local shasums_content shasums_line expected_sha256 tarball_name
  shasums_content="$(curl -fsSL "$shasums_url")" || die "Failed to download Node.js checksums from $shasums_url"
  shasums_line="$(printf '%s\n' "$shasums_content" | grep -E "^[0-9a-fA-F]{64}[[:space:]]+\*?node-v24\.[0-9]+\.[0-9]+-${os_name}-${arch_name}\.tar\.xz$" | head -n 1 || true)"
  [[ -n "$shasums_line" ]] || die "Failed to resolve Node.js 24 tarball and SHA-256 from $shasums_url"
  expected_sha256="$(printf '%s' "$shasums_line" | awk '{print $1}')"
  tarball_name="$(printf '%s' "$shasums_line" | awk '{print $2}' | sed 's/^\*//')"

  local download_url="${dist_base_url}/${tarball_name}"
  local node_dir="$PREFIX/node"
  local tmp_tar
  tmp_tar="$(mktemp "${TMPDIR:-/tmp}/famlr-node24.XXXXXX.tar.xz")"
  trap 'rm -f "$tmp_tar"' RETURN

  log "Downloading Node.js 24 LTS ($tarball_name)..."
  curl -fsSL "$download_url" -o "$tmp_tar"
  verify_sha256_checksum "$tmp_tar" "$expected_sha256" "$tarball_name"
  rm -rf "$node_dir"
  mkdir -p "$node_dir"
  tar -xJf "$tmp_tar" -C "$node_dir" --strip-components=1
  rm -f "$tmp_tar"
  trap - RETURN

  NODE_BIN="$node_dir/bin/node"
  [[ -x "$NODE_BIN" ]] || die "Node.js 24 binary missing after extraction at $NODE_BIN"
  export PATH="$node_dir/bin:$PATH"
  log "Installed Node.js $("$NODE_BIN" -v) into $node_dir"
}

ensure_pnpm() {
  local node_dir
  node_dir="$(dirname "$NODE_BIN")"
  export PATH="$node_dir:$PATH"

  if command -v pnpm >/dev/null 2>&1; then
    log "Using existing pnpm $(pnpm -v)"
    return
  fi

  if command -v corepack >/dev/null 2>&1; then
    log "Enabling pnpm via corepack..."
    if corepack enable pnpm >/dev/null 2>&1 && command -v pnpm >/dev/null 2>&1; then
      log "Enabled pnpm $(pnpm -v)"
      return
    fi
  fi

  local npm_bin="$node_dir/npm"
  if [[ ! -x "$npm_bin" ]]; then
    npm_bin="$(command -v npm || true)"
  fi
  [[ -n "$npm_bin" && -x "$npm_bin" ]] || die "npm not found; cannot install pnpm"

  local pnpm_prefix="$PREFIX/pnpm"
  mkdir -p "$pnpm_prefix"
  log "Installing pnpm into $pnpm_prefix..."
  "$npm_bin" install -g pnpm --prefix "$pnpm_prefix"
  export PATH="$pnpm_prefix/bin:$PATH"
  command -v pnpm >/dev/null 2>&1 || die "pnpm installation failed"
  log "Installed pnpm $(pnpm -v)"
}

ensure_herdr() {
  export PATH="$BIN_DIR:${HOME}/.local/bin:${HOME}/.herdr/bin:$PATH"

  local herdr_bin=""
  if command -v herdr >/dev/null 2>&1; then
    herdr_bin="$(command -v herdr)"
  else
    log "Installing herdr..."
    local herdr_installer_url="${FAMLR_HERDR_INSTALL_URL:-https://herdr.dev/install.sh}"
    local tmp_herdr_sh
    tmp_herdr_sh="$(mktemp "${TMPDIR:-/tmp}/famlr-herdr-install.XXXXXX.sh")"
    curl -fsSL "$herdr_installer_url" -o "$tmp_herdr_sh" || { rm -f "$tmp_herdr_sh"; die "Failed to download herdr installer from $herdr_installer_url"; }
    [[ -s "$tmp_herdr_sh" ]] || { rm -f "$tmp_herdr_sh"; die "Downloaded herdr installer is empty"; }
    if [[ -n "${FAMLR_HERDR_INSTALL_SHA256:-}" ]]; then
      verify_sha256_checksum "$tmp_herdr_sh" "$FAMLR_HERDR_INSTALL_SHA256" "herdr-install.sh"
    fi
    sh "$tmp_herdr_sh"
    rm -f "$tmp_herdr_sh"
    for candidate in \
      "$(command -v herdr 2>/dev/null || true)" \
      "${HOME}/.local/bin/herdr" \
      "${HOME}/.herdr/bin/herdr" \
      "/usr/local/bin/herdr"; do
      if [[ -n "$candidate" && -x "$candidate" ]]; then
        herdr_bin="$candidate"
        break
      fi
    done
  fi

  [[ -n "$herdr_bin" && -x "$herdr_bin" ]] || die "herdr installation failed; ensure herdr is on PATH"

  if [[ "$herdr_bin" != "$BIN_DIR/herdr" && ! -e "$BIN_DIR/herdr" ]]; then
    ln -sf "$herdr_bin" "$BIN_DIR/herdr"
  fi
  log "Using herdr ($("$herdr_bin" --version))"
}

install_repo() {
  local repo_dir="$PREFIX/repo"
  mkdir -p "$PREFIX"

  if [[ -n "$FROM_LOCAL" ]]; then
    log "Copying local checkout from $FROM_LOCAL into $repo_dir..."
    rm -rf "$repo_dir"
    mkdir -p "$repo_dir"
    tar --exclude=node_modules --exclude=.worktrees --exclude=dist --exclude=.git -cf - -C "$FROM_LOCAL" . | tar -xf - -C "$repo_dir"
  else
    if [[ -d "$repo_dir/.git" ]]; then
      log "Updating existing checkout in $repo_dir..."
      git -C "$repo_dir" fetch origin "$FAMLR_REF" --depth 1
      git -C "$repo_dir" checkout -f FETCH_HEAD
    else
      log "Cloning $FAMLR_REPO_URL ($FAMLR_REF) into $repo_dir..."
      rm -rf "$repo_dir"
      git clone --depth 1 --branch "$FAMLR_REF" "$FAMLR_REPO_URL" "$repo_dir"
    fi
  fi

  log "Installing dependencies and building famlr..."
  (
    cd "$repo_dir"
    pnpm install --ignore-scripts --config.strict-dep-builds=false || pnpm install --ignore-scripts
    pnpm build
    chmod +x dist/cli/main.js dist/mcp/bin.js
  )

  REPO_DIR="$repo_dir"
}

write_shims() {
  mkdir -p "$BIN_DIR"

  cat >"$BIN_DIR/famlr" <<EOF
#!/usr/bin/env sh
exec "$NODE_BIN" "$REPO_DIR/dist/cli/main.js" "\$@"
EOF

  cat >"$BIN_DIR/famlr-mcp" <<EOF
#!/usr/bin/env sh
exec "$NODE_BIN" "$REPO_DIR/dist/mcp/bin.js" "\$@"
EOF

  chmod +x "$BIN_DIR/famlr" "$BIN_DIR/famlr-mcp"
  if [[ "$NODE_BIN" == "$PREFIX/node/"* ]]; then
    ln -sf "$NODE_BIN" "$BIN_DIR/node"
  fi
  log "Installed shims: $BIN_DIR/famlr, $BIN_DIR/famlr-mcp"
}

append_path_if_missing() {
  local rc_file="$1"
  local line="export PATH=\"$BIN_DIR:\$PATH\""
  if [[ -f "$rc_file" ]] && grep -Fq "$BIN_DIR" "$rc_file"; then
    return
  fi
  printf '\n# Added by famlr installer\n%s\n' "$line" >>"$rc_file"
  log "Updated PATH in $rc_file"
}

update_shell_path() {
  if [[ "$MODIFY_PATH" -eq 0 ]]; then
    return
  fi
  append_path_if_missing "${HOME}/.profile"
  if [[ -n "${BASH_VERSION:-}" || -f "${HOME}/.bashrc" ]]; then
    append_path_if_missing "${HOME}/.bashrc"
  fi
  if [[ -n "${ZSH_VERSION:-}" || -f "${HOME}/.zshrc" ]]; then
    append_path_if_missing "${HOME}/.zshrc"
  fi
}

print_next_steps() {
  local has_driver=0
  for drv in claude codex agy; do
    if command -v "$drv" >/dev/null 2>&1; then
      has_driver=1
      break
    fi
  done

  cat <<EOF

famlr installation complete!

Next steps:
  1. Reload your shell PATH (or run):
     export PATH="$BIN_DIR:\$PATH"
  2. Initialize your famlr workspace:
     famlr init --owner-open-id <ou_xxx>
  3. Start the background daemon:
     famlr daemon start
  4. Send a test message:
     famlr send "Hello famlr" --thread chat-1
EOF

  if [[ "$has_driver" -eq 0 ]]; then
    cat <<'EOF'

Note (BYOC Agent CLI):
  No coding agent CLI (claude, codex, or agy) was detected on PATH.
  Install at least one supported agent CLI before dispatching tasks:
    - Claude Code: npm install -g @anthropic-ai/claude-code
    - Codex CLI:   npm install -g @openai/codex
    - Agy CLI:     install Antigravity CLI (`agy`)
EOF
  fi
}

main() {
  parse_args "$@"
  detect_local_checkout

  if [[ "$NON_INTERACTIVE" -eq 0 && -t 0 ]]; then
    log "Installing famlr into $PREFIX (shims in $BIN_DIR)"
  fi

  ensure_base_tools
  ensure_node24
  ensure_pnpm
  ensure_herdr
  install_repo
  write_shims
  update_shell_path

  export PATH="$BIN_DIR:$PATH"
  log "Running famlr doctor..."
  "$BIN_DIR/famlr" doctor
  print_next_steps
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
