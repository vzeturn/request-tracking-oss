# AI supplier control

RT-0525 (2026-11-21). Covers ISO/IEC 42001:2023 control A.10.3 (suppliers) and the relevant parts of A.10.2
(allocating responsibilities). It lists every outside party whose service the hub's AI depends on, what it receives, and
how the hub limits and watches it.

Review: with each quality assessment, and before adding a supplier or a model family. The monthly internal audit
(ADR 0086) checks spend and the injection suite, which are the two supplier-facing controls the hub can measure.

## Suppliers

| Supplier | Service | What it receives | Contract basis | Controls on our side | Exit path |
|---|---|---|---|---|---|
| Anthropic | Claude models over the API (hub jobs: Sonnet, Haiku); Claude Code subscriptions for coding sessions | prompts made of framed request text, repository text and redacted tool output; never keys | commercial API terms: inputs not used for training; usage policy | two API keys and lanes with failover (RT-0575); daily, weekly and monthly caps (ADR 0035); spend spike finding; golden set per AI role (ADR 0080) and injection suite (ADR 0079) run on every prompt or model change | a neutral runtime with a weekly fallback drill (RT-0508); model ids in one table (`src/ai/models.ts`) |
| Cloudflare | Workers, D1, R2, Access, Email, Browser Rendering, Workers AI (Whisper transcription) | all hub data at rest; voice recordings to transcribe | Cloudflare self-serve terms and DPA | Access for sign-in; secrets as Worker secrets; D1 backups and drilled restore (`docs/RECOVERY.md`) | export of D1 and R2; the code is not tied to Workers beyond the bindings |
| GitHub | repositories, pull requests | source code, PR text, delivery links | GitHub terms | scoped token in the kit; repo read tools refuse secret-looking paths (ADR 0083) | git is portable |
| Discord | owner decision cards only (ADR 0116) | the question, its options and the request code/title of an owner decision | Discord terms | bot posts to one owner channel; only owner ids may answer | the same decision is answerable on the web; `DISCORD_DECISIONS=off` stops it |
| Fly.io | deploy target of some partner projects (not of the hub) | the projects' images and secrets set by sessions | Fly terms | per-app deploy tokens minted from the org token after the owner's tap (ADR 0078) | standard containers |

## Rules

1. **New supplier or model family:** add a row here and assess it in [`AI_IMPACT_ASSESSMENT.md`](AI_IMPACT_ASSESSMENT.md).
   For a model, run the golden set against it; it must not score lower than the current baseline.
2. **No customer personal data to a supplier on purpose.** Prompts carry request and repository text, framed as
   untrusted data. Tool output is redacted before it is stored.
3. **Keys stay in secrets** (Worker secrets, cloud kits). They are never put in prompts, logs, PRs or comments. Access to
   each key is logged in `cloud_kit_log`.
4. **Supplier incident** (outage, policy change, data incident announced by the supplier):
   - record it as a request with a severity;
   - check what the supplier received (`ai_usage`, `cloud_kit_log`);
   - rotate the affected keys;
   - note it in the next monthly audit.
5. **Model deprecations:** when a supplier retires a model, change `src/ai/models.ts` and re-run the golden set in the
   same pull request.
