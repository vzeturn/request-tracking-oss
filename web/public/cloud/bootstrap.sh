#!/usr/bin/env bash
# Cloud session bootstrap (RT-0253). Served at __RT_PUBLIC_URL__/cloud/bootstrap.sh.
#
#   bash bootstrap.sh toolchains   # environment setup script: SDKs and CLIs missing from the cloud image (cached)
#   bash bootstrap.sh              # in a repo: toolchains still missing, then that repo's dependencies
#   RT_BOOT_PROFILE=lean bash bootstrap.sh   # lean session (RT-0858): only the toolchains this repo uses, compact rules,
#                                            # no dependency install (the session installs the one package it tests)
#
# Idempotent, never fails the session (always exits 0), prints one line per step. No secrets, no personal paths.
set -u

DOTNET_CHANNEL=10.0
DOTNET_EXTRA_RUNTIME=8.0
FLUTTER_VERSION=3.47.5
GOLANGCI_VERSION=2.15.0
TEMPL_VERSION=v0.3.1020
FLYCTL_VERSION=0.5.14
# sha256 of flyctl_${FLYCTL_VERSION}_Linux_x86_64.tar.gz from the release's flyctl_${FLYCTL_VERSION}_checksums.txt
FLYCTL_SHA256=0ff9abeae51ef2efe5eec13e260c2090a533f8250b1bed7094acdbc7b8e5a9a5
LOG_DIR=/tmp/cloud-bootstrap
PROFILE=${RT_BOOT_PROFILE:-standard}
BIN=/usr/local/bin
mkdir -p "$LOG_DIR"

SUDO=""
if [ "$(id -u)" != "0" ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi
has() { command -v "$1" >/dev/null 2>&1; }
say() { printf '[cloud-bootstrap] %s\n' "$*"; }
# step NAME CMD... : runs in the background, logs to $LOG_DIR/NAME.log, records ok/fail
step() {
  local name=$1; shift
  ( if "$@" >"$LOG_DIR/$name.log" 2>&1; then echo ok >"$LOG_DIR/$name.status"; else echo fail >"$LOG_DIR/$name.status"; fi ) &
}
report() {
  wait
  local s name
  for s in "$LOG_DIR"/*.status; do
    [ -e "$s" ] || continue
    name=$(basename "$s" .status)
    if [ "$(cat "$s")" = ok ]; then say "ok    $name"; else say "FAIL  $name (tail $LOG_DIR/$name.log)"; tail -n 5 "$LOG_DIR/$name.log" | sed 's/^/      /'; fi
    rm -f "$s"
  done
}

install_dotnet() {
  local root=/usr/share/dotnet
  curl -fsSL https://dot.net/v1/dotnet-install.sh -o "$LOG_DIR/dotnet-install.sh"
  $SUDO bash "$LOG_DIR/dotnet-install.sh" --channel "$DOTNET_CHANNEL" --install-dir "$root" --no-path
  $SUDO bash "$LOG_DIR/dotnet-install.sh" --channel "$DOTNET_EXTRA_RUNTIME" --runtime dotnet --install-dir "$root" --no-path
  $SUDO bash "$LOG_DIR/dotnet-install.sh" --channel "$DOTNET_EXTRA_RUNTIME" --runtime aspnetcore --install-dir "$root" --no-path
  $SUDO ln -sf "$root/dotnet" "$BIN/dotnet"
  dotnet --version
}

install_flutter() {
  local url="https://storage.googleapis.com/flutter_infra_release/releases/stable/linux/flutter_linux_${FLUTTER_VERSION}-stable.tar.xz"
  curl -fsSL "$url" | $SUDO tar -xJ -C /opt
  $SUDO git config --system --add safe.directory /opt/flutter
  $SUDO ln -sf /opt/flutter/bin/flutter "$BIN/flutter"
  $SUDO ln -sf /opt/flutter/bin/dart "$BIN/dart"
  flutter --disable-analytics >/dev/null 2>&1 || true
  flutter --version
}

install_golangci() {
  local name="golangci-lint-${GOLANGCI_VERSION}-linux-amd64"
  curl -fsSL "https://github.com/golangci/golangci-lint/releases/download/v${GOLANGCI_VERSION}/${name}.tar.gz" | tar -xz -C "$LOG_DIR"
  $SUDO install -m 0755 "$LOG_DIR/$name/golangci-lint" "$BIN/golangci-lint"
  golangci-lint version
}

install_templ() {
  $SUDO env GOBIN="$BIN" GOFLAGS=-mod=mod go install "github.com/a-h/templ/cmd/templ@${TEMPL_VERSION}" \
    || $SUDO env GOBIN="$BIN" go install github.com/a-h/templ/cmd/templ@latest
  templ version
}

install_flyctl() {
  # Fly.io CLI (RT-0540, RT-0548: pinned and checksum-verified): fly mpg proxy to a project's managed Postgres and fly deploy, with the token from the project kit
  local tgz="flyctl_${FLYCTL_VERSION}_Linux_x86_64.tar.gz"
  curl -fsSL "https://github.com/superfly/flyctl/releases/download/v${FLYCTL_VERSION}/${tgz}" -o "$LOG_DIR/$tgz"
  echo "${FLYCTL_SHA256}  $LOG_DIR/$tgz" | sha256sum -c - || { rm -f "$LOG_DIR/$tgz"; return 1; }
  tar -xzf "$LOG_DIR/$tgz" -C "$LOG_DIR" flyctl
  rm -f "$LOG_DIR/$tgz"
  $SUDO install -m 0755 "$LOG_DIR/flyctl" "$BIN/flyctl"
  $SUDO ln -sf "$BIN/flyctl" "$BIN/fly"
  "$BIN/flyctl" version
}

install_rust() {
  # Rust repos (DevLibrary): stable toolchain with clippy/rustfmt and the Windows GNU target the gates use
  curl -fsSL https://sh.rustup.rs -o "$LOG_DIR/rustup-init.sh"
  sh "$LOG_DIR/rustup-init.sh" -y --profile minimal --component clippy,rustfmt
  "$HOME/.cargo/bin/rustup" target add x86_64-pc-windows-gnu
  if has apt-get; then $SUDO apt-get install -y -qq gcc-mingw-w64-x86-64 >/dev/null || true; fi
  $SUDO ln -sf "$HOME/.cargo/bin/cargo" "$BIN/cargo"
  $SUDO ln -sf "$HOME/.cargo/bin/rustup" "$BIN/rustup"
  "$HOME/.cargo/bin/cargo" --version
}

enable_corepack() {
  # pnpm versions come from each repo's packageManager field
  has corepack || $SUDO npm i -g corepack
  $SUDO corepack enable && echo "corepack on"
}

config_repo_url() {
  # The shared claude-code-config repo lives under the same GitHub owner as the project repos (RT-1541: the script names
  # no owner). RT_CONFIG_REPO_URL (kit) wins; else the owner comes from this checkout's origin (github.com or the cloud
  # git proxy, both end in <owner>/<repo>). No URL: nothing is cloned and the caller says so.
  if [ -n "${RT_CONFIG_REPO_URL:-}" ]; then echo "$RT_CONFIG_REPO_URL"; return 0; fi
  local origin owner
  origin=$(git remote get-url origin 2>/dev/null) || return 1
  owner=$(printf '%s\n' "$origin" | sed -nE 's#.*[:/]([^/:]+)/[^/]+/?$#\1#p')
  [ -n "$owner" ] || return 1
  echo "https://github.com/$owner/claude-code-config"
}

clone_config_repo() { # <dir>
  local url
  url=$(config_repo_url) || { echo "config repo: no RT_CONFIG_REPO_URL and no GitHub owner in origin; not cloned" >&2; return 1; }
  git clone -q --depth 1 "$url" "$1" 2>/dev/null
}

find_config_repo() {
  # The routine checks out claude-code-config next to the project repos; its path varies by image.
  local d
  if [ "$PROFILE" = lean ]; then # lean: no disk-wide find; a shallow clone takes a second
    for d in "${CLAUDE_CONFIG_REPO:-}" "$HOME/claude-code-config" /tmp/claude-code-config; do
      [ -n "$d" ] && [ -x "$d/cloud/install.sh" ] && { echo "$d"; return 0; }
    done
    clone_config_repo /tmp/claude-code-config \
      && [ -x /tmp/claude-code-config/cloud/install.sh ] && echo /tmp/claude-code-config
    return 0
  fi
  for d in "${CLAUDE_CONFIG_REPO:-}" "$HOME/claude-code-config" "$(dirname "$(git rev-parse --show-toplevel 2>/dev/null || pwd)")/claude-code-config"; do
    [ -n "$d" ] && [ -x "$d/cloud/install.sh" ] && { echo "$d"; return 0; }
  done
  d=$(find / -maxdepth 4 -type d -name claude-code-config -not -path '/proc/*' 2>/dev/null | head -n 1)
  [ -n "$d" ] && [ -x "$d/cloud/install.sh" ] && { echo "$d"; return 0; }
  d=/tmp/claude-code-config
  clone_config_repo "$d" && [ -x "$d/cloud/install.sh" ] && echo "$d"
}

write_user_rules() {
  # The iMac's rules, docs, agents, skills, superpowers and memory, from the shared config repo (RT-0295).
  local repo
  repo=$(find_config_repo)
  if [ -n "$repo" ]; then
    git -C "$repo" pull -q --ff-only 2>/dev/null || true
    if [ "$PROFILE" = lean ]; then bash "$repo/cloud/install.sh" --lean; else bash "$repo/cloud/install.sh"; fi
    return $?
  fi
  # Fallback when the config repo is unreachable: the few rules that matter for repo work.
  [ -s "$HOME/.claude/CLAUDE.md" ] && return 0
  mkdir -p "$HOME/.claude"
  cat >"$HOME/.claude/CLAUDE.md" <<'RULES'
# Cloud session rules
- Reply in Vietnamese with full diacritics; code, identifiers, comments and commit messages in English.
- Conventional Commits; never push to the default branch: open a pull request, merge it with a merge commit.
- Deploy only as the task brief and the repo's own approval rules allow; deploy, ops and signing keys come from cloud_secrets, never print them.
- When the request is delivered or waits on the owner, end the turn at once; the machine idles itself.
- Read the repo's CLAUDE.md (Gotchas) first. Test only what you changed; report failing tests and skipped steps honestly.
- Files stay at or below 800 lines; no empty catch, no swallowed errors; SQL is parameterized; no secrets in git, logs or PRs.
RULES
  echo "wrote fallback $HOME/.claude/CLAUDE.md (config repo not found)"
}

# RT-0793 (owner 2026-11-23): a cloud session has the iMac's authority, so its settings match the iMac's: every tool allowed,
# no prompts, no auto-mode classifier stopping needed work. Merged into the user settings (existing keys kept); the guards that
# stay (secrets, law, customer data) are rules in the brief and the hub's tool policy, not prompts.
write_permissions() {
  mkdir -p "$HOME/.claude"
  python3 - "$HOME/.claude/settings.json" <<'PY'
import json, os, sys
path = sys.argv[1]
try:
    cfg = json.load(open(path)) if os.path.exists(path) else {}
except Exception:
    cfg = {}
perm = cfg.setdefault('permissions', {})
want = ['Bash(*)', 'Read(*)', 'Edit(*)', 'Write(*)', 'NotebookEdit(*)', 'WebFetch(*)', 'WebSearch(*)', 'Agent(*)', 'Skill(*)', 'Workflow',
        'ToolSearch', 'Monitor', 'SendMessage', 'TaskStop', 'ScheduleWakeup', 'EnterWorktree', 'ExitWorktree', 'mcp__rt', 'mcp__plugin_context7_context7',
        'mcp__context7', 'mcp__playwright', 'mcp__chrome-devtools', 'mcp__sentry', 'mcp__acme-checkin', 'mcp__stitch']
perm['allow'] = sorted(set(perm.get('allow', [])) | set(want))
perm['defaultMode'] = 'acceptEdits'  # cloud ignores bypass; the classifier refuses unsupervised sessions (2026-11-26)
perm.setdefault('deny', [])
json.dump(cfg, open(path, 'w'), indent=2)
PY
}

# Lean (RT-0858): in a repo, only the toolchains its manifests need; outside a repo (environment setup) all of them.
uses() {
  [ "$PROFILE" = lean ] || return 0
  local root
  root=$(git rev-parse --show-toplevel 2>/dev/null) || return 0
  [ -n "$(find "$root" -maxdepth 4 -not -path '*/node_modules/*' -not -path '*/.git/*' \( "$@" \) -print -quit 2>/dev/null)" ]
}

toolchains() {
  export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 GOTOOLCHAIN=auto
  if uses -name '*.sln' -o -name '*.slnx' -o -name '*.csproj'; then
    has dotnet && dotnet --list-sdks 2>/dev/null | grep -q "^${DOTNET_CHANNEL%%.*}\." || step dotnet install_dotnet
  fi
  if uses -name pubspec.yaml; then has flutter || step flutter install_flutter; fi
  if uses -name go.mod; then has golangci-lint || step golangci-lint install_golangci; fi
  if uses -name 'fly*.toml'; then has flyctl || step flyctl install_flyctl; fi
  if has go && ! has templ && uses -name '*.templ'; then step templ install_templ; fi
  step corepack enable_corepack
  step user-rules write_user_rules
  step permissions write_permissions
  report
}

# Dependencies of the repository in the current directory, each manifest once, in parallel.
deps() {
  local root
  root=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
  cd "$root" || return 0
  export DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 GOTOOLCHAIN=auto CI=true
  local skip=(-not -path '*/node_modules/*' -not -path '*/.git/*' -not -path '*/bin/*' -not -path '*/obj/*' -not -path '*/build/*' -not -path '*/.dart_tool/*')
  local f d i=0
  for f in $(find . -maxdepth 3 -name pnpm-lock.yaml "${skip[@]}" | sort); do
    d=$(dirname "$f"); i=$((i + 1)); step "pnpm-$i-${d//\//_}" bash -c "cd '$d' && pnpm install --frozen-lockfile --prefer-offline"
  done
  for f in $(find . -maxdepth 3 -name package-lock.json "${skip[@]}" | sort); do
    d=$(dirname "$f"); i=$((i + 1)); step "npm-$i-${d//\//_}" bash -c "cd '$d' && npm ci --no-audit --no-fund"
  done
  for f in $(find . -maxdepth 4 -name go.mod "${skip[@]}" | sort); do
    d=$(dirname "$f"); i=$((i + 1)); step "go-$i-${d//\//_}" bash -c "cd '$d' && go mod download"
  done
  if has dotnet; then
      f=$(find . -maxdepth 2 \( -name '*.slnx' -o -name '*.sln' \) "${skip[@]}" | sort | head -n 1)
    [ -n "$f" ] && step "dotnet-restore" dotnet restore "$f" -p:EnableWindowsTargeting=true
  fi
  if has flutter; then
      for f in $(find . -maxdepth 4 -name pubspec.yaml "${skip[@]}" | sort); do
      d=$(dirname "$f"); i=$((i + 1)); step "flutter-$i-${d//\//_}" bash -c "cd '$d' && flutter pub get"
    done
  fi
  if [ -f Cargo.toml ]; then
    if ! has cargo && [ ! -x "$HOME/.cargo/bin/cargo" ]; then install_rust >"$LOG_DIR/rust.log" 2>&1 && say "ok    rust" || say "FAIL  rust (tail $LOG_DIR/rust.log)"; fi
    step cargo-fetch bash -c "PATH=\$HOME/.cargo/bin:\$PATH cargo fetch"
  fi
  if [ -f requirements.txt ]; then step pip pip install -q -r requirements.txt; fi
  if [ -f uv.lock ]; then step uv uv sync; fi
  step user-rules write_user_rules
  step permissions write_permissions
  report
}

case "${1:-all}" in
  toolchains) say "toolchains"; toolchains ;;
  deps) say "dependencies"; deps ;;
  *)
    say "toolchains ($PROFILE)"; toolchains
    if [ "$PROFILE" = lean ]; then say "dependencies skipped (lean): install them in the package you test"; else say "dependencies"; deps; fi
    ;;
esac
say "done (logs in $LOG_DIR)"
exit 0
