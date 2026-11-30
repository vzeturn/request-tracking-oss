# Adding a machine to the watcher fleet

Each Mac runs its own watcher and its own Claude plan; they share one queue through Request Tracking (ADR 0022).
Nothing changes on the server when a machine is added.

## Máy mới trong 15 phút (hubsync, ADR 0038)
Keys, `~/.claude`, shell and CLI configs, project secrets and the repository list travel in one vault encrypted for
each approved Mac plus a recovery key. The hub and iCloud only ever hold the encrypted copy.

1. On the hub, page **Máy** → **Thêm máy**: it shows a one-time code (30 minutes) and the command.
2. On the new Mac (signed in to macOS, on power, sleep off), in Terminal:
   ```sh
   curl -fsSL https://rt.hubsite.example/sync/bootstrap.sh | bash -s -- <code> mac-mini
   ```
   (`mac-mini` = the machine name, lowercase letters, digits, dashes; it becomes `RT_MACHINE`.)
3. The script installs Xcode CLT (if missing it opens the installer: rerun the same command after it finishes),
   mise, `age` and Python 3.12, then enrols and prints a **fingerprint** `abcd-ef01-2345-6789`. Approve the machine
   on the hub page ("Máy") after checking the fingerprint is the same.
4. It then pulls and applies the vault, runs `mise install`, creates this Mac's own SSH key and adds it to GitHub,
   clones every repository the other Macs list, points the 6-hourly `vn.example.hubsync` job at the repo copy,
   installs the watcher (`agent/install.sh` with the new `RT_MACHINE`) and ends with `hubsync doctor`.
5. Do what `doctor` lists as **THIẾU** (sign-ins below), then `python3 ~/Projects/request-tracking/agent/hubsync/hubsync.py doctor`
   again until it says everything is ready.

The script is safe to rerun: each step checks first. Day to day, `hubsync sync` runs every 6 hours on each Mac
(three-way merge; when both Macs changed a file the newer one wins and the other is kept next to it as
`<file>.hubsync-conflict-<time>`). Run it by hand after changing a key: `python3 agent/hubsync/hubsync.py sync`
(`--dry-run` shows what it would do). `hubsync status` shows the device, the last vault and the hub's view.

### What needs a sign-in on each Mac (never synced)
- **Claude Code**: run `claude` and `/login` with this machine's own plan (one plan per machine).
- **SSH key**: generated per Mac by the bootstrap and added with `gh ssh-key add` (private keys never leave a Mac).
- **Apple ID, Xcode accounts, signing certificates in Keychain** (import the `.p12` by hand).
- `gh`, `fly` and `wrangler` usually work straight from the vault (tokens in `~/.config/gh/hosts.yml`,
  `~/.fly/config.yml`, `CLOUDFLARE_API_TOKEN` in `~/.zshenv`); if `doctor` says otherwise: `gh auth login`,
  `fly auth login`, `npx wrangler login`.

### First Mac: recovery key (once)
On the first approved Mac, before its first `sync`:
```sh
python3 ~/Projects/request-tracking/agent/hubsync/hubsync.py enrol <code>     # then approve on the hub
python3 ~/Projects/request-tracking/agent/hubsync/hubsync.py recovery init    # prints the key ONCE
python3 ~/Projects/request-tracking/agent/hubsync/hubsync.py migrate-devsync --dry-run   # then without --dry-run
python3 ~/Projects/request-tracking/agent/hubsync/hubsync.py sync
```
Keep the printed `AGE-SECRET-KEY-…` line in **Apple Passwords** (item "RT hubsync recovery") and **on paper**.
The hub only stores its public half. `migrate-devsync` replaces the old DevSync symlinks with real local copies
(the old link stays as `<name>.devsync-link`; nothing in iCloud is deleted).

### Recovery when every Mac is lost
1. New Mac: install mise and age (`curl https://mise.run | sh`, `mise use -g age python@3.12`), sign in to iCloud
   and wait for `iCloud Drive/DevSync/vault/` to download (newest `vault-*.age`, last 5 kept).
2. Download hubsync (`curl -fsSL https://rt.hubsite.example/sync/hubsync.py -o hubsync.py`) and run
   `python3 hubsync.py recover`; paste the recovery key from Apple Passwords when asked. Files are written in
   place (a differing local file is kept as a conflict copy).
3. Enrol the Mac normally (bootstrap or `hubsync enrol <code>`); the owner approves; the next sync re-seals the
   vault for the current devices.
4. Revoke the lost Macs on the hub page **Máy**. Secrets they already held stay known to them: rotate the ones
   that matter.

Building the single-file `hubsync.py` the hub serves (a Python zipapp with the manifest inside):
`agent/hubsync/build.sh` → `agent/hubsync/dist/hubsync.py`.

## Manual set-up (without hubsync)

### 1. Prepare the Mac (Mac mini M4 recommended)
1. macOS user that stays signed in; System Settings → Energy: prevent sleep, start after power failure.
2. Toolchain through mise (no Homebrew): `curl https://mise.run | sh`, then the runtimes the projects need
   (`mise use -g node@22 python@3.12 go dotnet` …).
3. Claude Code: `curl -fsSL https://claude.ai/install.sh | bash`, then `claude` and sign in with **this machine's own
   plan** (one plan per machine: that is what adds capacity).
4. Request Tracking MCP: copy the `mcpServers.rt` entry (URL + Bearer header) from the iMac's `~/.claude.json` into the
   new machine's `~/.claude.json` the same way (`claude mcp add` or by hand). Do not commit it anywhere.
5. Git access (SSH key or `gh auth login`) and the Cloudflare/Fly credentials only for the projects this machine will
   deploy.

### 2. Check out the projects it should work on
Clone each repository. If a path differs from the project's `repo_path` in RT, map it in
`~/.config/rt-watcher/repos.json`:

```json
{ "pad-order": "~/Code/PadOrder", "sea-pms": "~/Code/SEA-PMS" }
```

A machine only takes requests of projects it has checked out; the others are left to a machine that has them.

### 3. Install the watcher
```sh
git clone <RequestTracking repo> ~/Projects/request-tracking
RT_MACHINE=mac-mini RT_MACHINE_NAME="Mac mini" ~/Projects/request-tracking/agent/install.sh
tail -f ~/Library/Logs/rt-watcher.log   # expect "started" with machine=mac-mini
```

`RT_MACHINE` is lowercase letters, digits and dashes, unique per machine. Rerun the same command after changing it.

### 4. Check it works
- `list_requests` shows `claimed_by` on requests the machine took.
- The hub page "Máy" lists every machine and when it last checked in.
- If a machine stops checking in for 10 minutes an `owner_notice` log line (`call: true`) names it once; its requests go to another
  machine when their lease ends (at most 2 hours).
- A lease on a scheduled request that fell due is not kept alive by renewals alone: if nobody touched it for 20 minutes
  past due, the renewal is refused and the cron releases it for the cloud (ADR 0065, RT-0392).

## Removing a machine
`agent/install.sh --remove` on it. Its row stays in the alert list until removed from the `machines` table:
`npx wrangler d1 execute rt-db --remote --command "DELETE FROM machines WHERE id = 'mac-mini'"`.
