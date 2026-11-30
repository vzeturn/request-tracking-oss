# RT-0858 — Lean cloud routine (pilot: account 1)

Goal: cut start-up and per-turn cost of cloud routine sessions without lowering delivery rate. Pilot on account 1
(`lean` flag in account config), accounts 2-4 unchanged as the control group.

## Measured baseline (2026-11-23)
Context a standard session pulls in before working one request:
- request brief (cloudBrief) ~11 KB, lead_brief ~5 KB
- brief tells it to Read ~/.claude/CLAUDE.md + CLOUD.md (~15 KB), main-orchestration.md (7.4 KB), MEMORY.md (17.5 KB)
- bootstrap installs deps for every lockfile in the repo (maxdepth 3)
- routine environment checks out several repos (claude-code-config + project repos); prompt locates lead.sh with `find /`
≈ 55 KB (~15-20k tokens) of instructions re-read on every turn of a 40-60 turn session.

## Tasks
- [x] T1 claude-code-config: `cloud/LEAN.md` (compact core rules) + `install.sh --lean` (lean CLAUDE.md, no auto-memory)
- [x] T2 bootstrap.sh: `RT_BOOT_PROFILE=lean` → config `--lean`, toolchains only (deps lazily, per package)
- [x] T3 hub: `lean` in AccountConfig (`ROUTINE_LEAN[_n]`), `isLean(env, account)`
- [x] T4 hub: lean brief = compact rules + context capsule (triage summary, lessons, knowledge excerpt; capped);
      compact lead_brief; dispatch answer carries `lean: true`
- [x] T5 lead.sh: lean BOOT line (shallow, blob-less clone; sparse when scope known; bootstrap lean)
- [x] T6 routine prompt fetches lead.sh with curl (no hub repo checkout needed); served at /cloud/routine-prompt.txt
- [x] T7 metrics: MCP `routine_metrics` — per account: sessions, requests, delivered, list cost, cost/request, tokens/request;
      lean window vs before and vs other accounts
- [x] T8 tests + typecheck, PR, merge, deploy, `set_account_config account=1 lean=true`, owner pastes prompt + trims repos
