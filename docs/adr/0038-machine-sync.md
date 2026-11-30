# ADR 0038 — Machine sync through the hub (RT-0227)

Status: accepted, 2026-11-19 (owner decisions in RT-0227)

## Context
Everything the work depends on lives on one iMac: keys and tokens, `~/.claude` (settings, memory, skills, agents,
hooks, docs), the watcher, mise toolchain and ~40 repositories. The old answer, `DevSync` in iCloud Drive with
secrets symlinked into place, is plaintext in iCloud and hung `gh` and `dotnet restore` when iCloud evicted a file.
The owner wants a second Mac set up quickly with the same powers, running in parallel with the iMac (ADR 0022 fleet).

Owner choices: per-device end-to-end encryption with device approval on the hub; backups on iCloud and the hub's R2
(no iDrive); the new Mac runs in parallel and shares the queue; the recovery key is kept in Apple Passwords and on
paper.

## Decision

### Trust model
- Each Mac holds an **age X25519 identity** and a random **device token** (32 bytes), both only in the login
  Keychain (service `rt-hubsync`, accounts `age-identity` and `device-token`). Never written to disk unencrypted
  except a 0600 temp file inside a 0700 dir for the duration of one `age` call, removed in `finally`.
- The hub stores the device's **age recipient** (public) and **sha256 of the token**, never the token or any secret.
- A device enrols with a **one-time enrol code** the owner creates on the hub (valid 30 min, single use), then waits
  **pending** until the owner approves it (web or Discord). Both screens show the same **fingerprint** = first 16 hex
  of sha256(age recipient), grouped `abcd-ef01-2345-6789`, so the owner can match them.
- Revoking a device invalidates its token at once and marks the vault `rekey_needed`; the next sync of any approved
  device re-seals to the current recipient set, so later vault versions cannot be opened by the revoked device.
  Approving a device also sets `rekey_needed`.
- A **recovery recipient** (age public key) is always a recipient. Its private key is printed once by
  `hubsync recovery init` for the owner to keep in Apple Passwords and on paper; it is never stored by the hub or on
  disk.

### Vault
- One encrypted bundle: `age -r <each approved device> -r <recovery>` over a tar.gz of the captured files plus
  `index.json` (`path` relative to `$HOME`, `sha256`, `mtime`, `mode`, `device`). Hub keeps it in R2
  `sync/vault/<version>.age`, last 10 versions; iCloud Drive keeps a copy in `DevSync/vault/` (last 5), a real file,
  never a symlink target.
- Optimistic concurrency: upload with `base=<latest version>`; hub answers 409 when someone sealed in between; the
  client pulls, merges and retries.
- The client tells the hub the recipient set it sealed for (`X-Recipients: <device ids>,recovery`); the hub refuses
  (409 `RECIPIENTS_STALE`) unless it equals every approved device plus recovery. The hub cannot read the bundle, so
  this is a guard against stale clients, not a proof.

### Hub API (Worker)
Device doors authenticate with `Authorization: Bearer <device_id>.<token>`; constant-time hash compare; every call
updates `last_seen_at` and writes `sync_audit` (device, action, version, ip, at).

| Method | Path | Who | Body / answer |
|---|---|---|---|
| POST | `/api/sync/enrol` | anyone with a valid code (rate-limited) | `{code, machine_id, name, hostname, arch, os_version, age_recipient, token_hash}` → `{device_id, status:"pending", fingerprint}` |
| GET | `/api/sync/state` | device (pending allowed) | `{device:{id,status}, latest:{version,sha256,size,created_at,sealed_by}\|null, recipients:[{device_id,age_recipient}], recovery_recipient, rekey_needed}` (recipients only for approved) |
| GET | `/api/sync/vault/:version` | approved device | octet stream |
| PUT | `/api/sync/vault?base=N` | approved device | octets, headers `X-Sha256`, `X-Recipients` → `{version}`; 409 `{code:"STALE_BASE", latest}` or `RECIPIENTS_STALE` |
| POST | `/api/sync/recovery` | approved device, only while none is set | `{age_recipient}` |
| GET | `/api/devices` | owner | devices with status, fingerprint, last_seen, last version sealed/fetched |
| POST | `/api/devices/enrol-code` | owner | `{code, expires_at}` (code shown once, stored hashed) |
| POST | `/api/devices/:id/approve` \| `/revoke` | owner | sets status, `rekey_needed`, audit |
| DELETE | `/api/devices/recovery` | owner | clears recovery so a new one can be set |

Limits: bundle ≤ 95 MB; enrol 5/hour per IP; a pending device expires after 24 h.
Discord: an enrol posts a card to the owner channel with name, hostname, arch, fingerprint and buttons Duyệt / Từ
chối. Web: owner page "Máy" (devices list, approve/revoke, "Thêm máy" → code + one-line command).
Public static files `/sync/bootstrap.sh` and `/sync/hubsync.py` (no secrets) let a blank Mac start.
The Worker serves them from R2 `sync/public/<name>` (uploaded at release time, e.g.
`wrangler r2 object put rt-attachments/sync/public/hubsync.py --file agent/hubsync/hubsync.py --remote`); 404 until then.

### Machine side (`agent/hubsync/`, Python 3.9 stdlib + `age` + `security`)
`hubsync enrol | sync | pull | apply | status | recovery init | recover | migrate-devsync | doctor` with `--dry-run`
everywhere that writes. Manifest `agent/hubsync/manifest.json` lists what is captured (secret or not, globs,
excludes, per-machine rendering). Three-way merge on `index.json` against the last synced base; both sides changed
→ newer mtime wins and the other copy is kept as `<path>.hubsync-conflict-<stamp>` and reported. A launchd job
`vn.example.hubsync` runs `hubsync sync` every 6 hours.
Not synced: SSH private keys (a new key per device, added by `gh ssh-key add`), Claude Code login (each machine signs
in with its own plan), Apple ID / Xcode accounts, caches, `node_modules`, build output, worktrees. `doctor` checks
each service (`gh auth status`, `fly auth whoami`, `wrangler whoami`, `claude` login, dotnet/node/go/mise) and prints
the exact command for each one that needs a sign-in.

## Consequences
- A stolen iCloud or R2 copy is useless without a device identity or the recovery key.
- Losing both Macs: install age, `hubsync recover` with the recovery key from Apple Passwords reads the newest iCloud
  copy, then the new Mac enrols normally.
- Secrets a revoked device already saw stay known to it; rotating them is a separate decision.
- DevSync symlinks are replaced by real local files (`migrate-devsync`), ending the iCloud eviction hangs.
