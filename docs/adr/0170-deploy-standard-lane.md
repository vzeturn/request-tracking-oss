# 0170. Standard deploy lane for small code changes

Date: 2026-11-29 · Status: accepted (owner, 29/11: "mỗi thay đổi nhỏ mà phải deploy lâu đến thế?")

## Context
RT-1530 split deploys into light (docs/tests only, about 3 min) and risky (everything else, 5 min at 10 % + 15 min after
promotion, about 23-25 min). Any code line made a deploy risky, so a 20-line fix waited as long as a migration. A stale
golden gate also ran `pnpm eval:golden` serially (2-3 min) before the parallel stage.

## Decision
- A third class, **standard**: a code change of at most 400 changed lines over at most 12 non-light files that touches no
  risky hint (migrations, auth, money, dispatch/router, deploy tooling, wrangler config, dependencies). It always runs the
  full test suite, tsc, audit and build, then uses the light canary windows (90 s at 10 %, 3 min after promotion, early
  stop at 20 healthy samples; a window that ends without enough samples reruns as the risky window).
- A change whose size git cannot report is risky.
- A stale golden gate runs `pnpm eval:golden` inside the parallel stage; traffic still moves only after the whole stage
  (golden included) passed.

## Consequences
A small fix ships in about 6-7 minutes (tests about 2 min are now the long pole) instead of about 25. Risky changes
keep every window. The thresholds live in scripts/riskClass.mjs (STANDARD_MAX_LINES, STANDARD_MAX_FILES).
