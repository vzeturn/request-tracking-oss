#!/usr/bin/env bash
# Sets up a blank Mac (arm64 or x86_64) from the hub (ADR 0038). Safe to run again: every step checks first.
#   curl -fsSL __RT_PUBLIC_URL__/sync/bootstrap.sh | bash -s -- <enrol-code> [machine-name]
# The hub serves the copy agent/hubsync/build.sh renders (dist/bootstrap.sh, hub origin from wrangler.jsonc PUBLIC_URL);
# this committed file names the hub only as the placeholder (RT-1541).
# The enrol code comes from the hub page "Máy" → "Thêm máy". machine-name: lowercase letters, digits, dashes
# (it becomes RT_MACHINE for the watcher); default is this Mac's short host name.
set -euo pipefail

HUB="${HUBSYNC_HUB:-__RT_PUBLIC_URL__}"
case "$HUB" in http://* | https://*) ;; *) echo "hub unknown: run the rendered copy (agent/hubsync/build.sh) or set HUBSYNC_HUB" >&2; exit 1 ;; esac
CODE="${1:-}"
MACHINE="${2:-${RT_MACHINE:-$( (scutil --get LocalHostName 2>/dev/null || hostname -s) | tr '[:upper:]_ ' '[:lower:]--')}}"
MACHINE_NAME="${RT_MACHINE_NAME:-$MACHINE}"
DIR="$HOME/.local/share/hubsync"
REPO="$HOME/Projects/request-tracking"
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"

say() { printf '\n==> %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; }

main() {
  say "Máy: $MACHINE ($(uname -m)), hub: $HUB"

  say "1/9 Xcode Command Line Tools"
  if ! xcode-select -p >/dev/null 2>&1; then
    xcode-select --install </dev/null || true
    echo "Cài Xcode Command Line Tools trong cửa sổ vừa mở, xong thì chạy lại đúng lệnh này."
    exit 1
  fi

  say "2/9 mise + age + python 3.12 (không dùng Homebrew)"
  if ! command -v mise >/dev/null 2>&1; then
    curl -fsSL https://mise.run | sh </dev/null
  fi
  mise use -g age python@3.12 </dev/null
  PY="$(mise which python3)"

  say "3/9 Tải hubsync"
  mkdir -p "$DIR"
  curl -fsSL "$HUB/sync/hubsync.py" -o "$DIR/hubsync.py.part"
  mv "$DIR/hubsync.py.part" "$DIR/hubsync.py"
  HS=("$PY" "$DIR/hubsync.py" --hub "$HUB")

  say "4/9 Đăng ký máy và chờ chủ duyệt (so dấu vân tay trên hub / Discord)"
  if [[ -n "$CODE" ]]; then
    "${HS[@]}" enrol "$CODE" --machine "$MACHINE" --name "$MACHINE_NAME" --wait </dev/null
  else
    "${HS[@]}" enrol --machine "$MACHINE" --wait </dev/null
  fi

  say "5/9 Tải và áp dụng gói đã mã hoá"
  "${HS[@]}" pull </dev/null
  "${HS[@]}" apply </dev/null

  say "6/9 Cài toolchain theo cấu hình mise vừa nhận"
  mise install </dev/null || warn "mise install chưa xong hết, xem lỗi ở trên"

  say "7/9 Khoá SSH riêng cho máy này + GitHub"
  command -v gh >/dev/null 2>&1 || mise use -g gh </dev/null
  if [[ ! -f "$HOME/.ssh/id_ed25519" ]]; then
    mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
    ssh-keygen -t ed25519 -N "" -C "$MACHINE" -f "$HOME/.ssh/id_ed25519" </dev/null
  fi
  if gh auth status >/dev/null 2>&1; then
    gh ssh-key add "$HOME/.ssh/id_ed25519.pub" --title "$MACHINE" </dev/null 2>/dev/null \
      || echo "  (khoá SSH đã có trên GitHub hoặc chưa thêm được; kiểm tra: gh ssh-key list)"
  else
    warn "gh chưa đăng nhập: chạy 'gh auth login' rồi 'gh ssh-key add ~/.ssh/id_ed25519.pub --title $MACHINE'"
  fi

  say "8/9 Clone các repo"
  "${HS[@]}" repos </dev/null | while IFS=$'\t' read -r path remote; do
    if [[ -e "$HOME/$path/.git" ]]; then
      continue
    fi
    mkdir -p "$(dirname "$HOME/$path")"
    git clone "$remote" "$HOME/$path" </dev/null || warn "clone lỗi: $path ($remote)"
  done

  say "9/9 hubsync từ repo, watcher RT_MACHINE=$MACHINE, kiểm tra"
  if [[ -f "$REPO/agent/hubsync/hubsync.py" ]]; then
    # Re-point the 6-hourly launchd job at the repo copy, which updates with git pull.
    "$PY" "$REPO/agent/hubsync/hubsync.py" --hub "$HUB" enrol --machine "$MACHINE" </dev/null
    RT_MACHINE="$MACHINE" RT_MACHINE_NAME="$MACHINE_NAME" zsh "$REPO/agent/install.sh" </dev/null
  else
    warn "chưa có $REPO: clone RequestTracking rồi chạy lại để cài watcher"
  fi
  "${HS[@]}" doctor </dev/null || true

  say "Xong phần tự động. Các mục THIẾU ở trên cần đăng nhập tay (mỗi máy dùng gói Claude riêng)."
}

main "$@"
