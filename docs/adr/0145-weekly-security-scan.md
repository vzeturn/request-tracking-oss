# ADR 0145: Weekly dependency and secret scan (RT-1177)

## Decision
The hub cron job `security_scan` (`src/services/securityScan.ts`) runs once per ISO week, Vietnam time, from Monday. For every
active project with a `github` repository it reads the open Dependabot alerts (vulnerable dependencies) and secret-scanning
alerts with the keyring kit's `GH_TOKEN`. No GitHub Actions are used and nothing is written to GitHub.

- One report row per repository goes to the setting `security_scan_report` (counts per severity, top findings, status).
- Severity files one approved request per repository: critical or any leaked secret = urgent, high = high. Medium and low stay in the report.
- A leaked secret's value is never read into the hub: only its type and the alert link are kept.
- A repository whose alerts cannot be read (feature off, no access) is reported `unavailable` with the reason, never as clean.
- The week mark moves only when no filing failed; a duplicate title check keeps one open request per repository.
- Pause: setting `security_scan_paused` = `1` or the autonomy pause.

## Consequence
Coverage depends on Dependabot alerts and secret scanning being enabled on each repository; the report lists the repositories where they are not.
