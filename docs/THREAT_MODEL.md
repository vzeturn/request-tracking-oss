# Threat model

STRIDE per entry door of the Request Tracking Worker (RT-0367). Scope: the Cloudflare Worker `src/`, D1 `rt-db`, R2
`rt-attachments`, and the SPA it serves. Out of scope: Cloudflare's own platform, the coding agent machines, the
sibling products that call `/api/ingest`.

Honesty rule: a mitigation is listed only if it was seen in code (path given). "Residual" is what is still open.
Doors come from the table in `README.md`; the decisions behind them are in `docs/adr/`.

STRIDE key: **S** spoofing, **T** tampering, **R** repudiation, **I** information disclosure, **D** denial of service,
**E** elevation of privilege.

## Assets

| Asset | Where | Why it matters |
|---|---|---|
| Requests, comments, customer and project data | D1 | Customer-confidential business data |
| Attachments and screenshots | R2 `rt-attachments` | May contain personal data and credentials shown on screen |
| Sessions, device links, cloud passes | D1 `sessions`, `device_links`, `cloud_passes` | Bearer secrets that act as a person |
| Worker secrets (`RT_MCP_TOKEN`, `RT_INGEST_TOKEN`, `CLOUD_DISPATCH_TOKEN(_2)`, `FILE_LINK_SECRET`, Discord, OIDC key, AI key) | Worker env | Each opens one door or signs links |
| Audit rows and AI usage | D1 | Accountability and cost control |

## Trust boundaries

1. Internet to Worker (all doors below).
2. Worker to D1/R2 (every tenant query is scoped in code; there is no database-level row security on D1).
3. Worker to third parties: Discord, Anthropic, Cloudflare Access API, project consoles over OIDC.
4. Untrusted text (request bodies, comments, attachments, customer pages) into AI prompts.

## 1. Web session cookie (`/`, `/api/*`)

Code: `src/auth.ts`, `src/sessions.ts`, `src/routes/api.ts`.

| | |
|---|---|
| Assets | Everything the signed-in role can read or change |
| S | Stolen cookie replayed; forged Access JWT |
| T | Cross-site write using the cookie (CSRF) |
| R | User denies an action |
| I | Cookie leaked to script or sent over HTTP |
| D | Login code flooding |
| E | A scoped capture session used as a full session |

Mitigations seen:
- Cookie is `HttpOnly; Secure; SameSite=Lax`, 30 days for login and 365 for device sessions (`src/sessions.ts`).
- Only the SHA-256 of the session token is stored; lookups require `revoked_at IS NULL AND expires_at > now` (`src/sessions.ts`).
- Access JWT is verified with RS256 through `crypto.subtle.verify` (`src/auth.ts`).
- Writes with a foreign `Origin` header get 403 `BAD_ORIGIN` (`src/routes/api.ts`).
- Capture sessions carry `scope_request_id`/`scope_org`/`scope_pages`, live `CAPTURE_MINUTES = 3`, and `guardCapture` refuses every route and every write outside the scope (`src/sessions.ts`, `src/routes/api.ts`).
- Step-up codes are limited to `CODES_PER_HOUR` with a 429 (`src/services/stepup.ts`); a passkey step-up exists (`src/services/stepupPasskey.ts`).
- Revoking sessions from the device list (`src/sessions.ts`, `src/services/accessSessions.ts`).

Residual: a request without an `Origin` header (non-browser) skips the origin check, so SameSite=Lax is the second line
for those; no CSP header was verified in this review (follow-up: audit response headers). D1 has no row-level
security, so a missing org filter in one query is a cross-tenant leak (follow-up: a test that sweeps queries for the
org predicate).

## 2. `/mcp` bearer (`RT_MCP_TOKEN`) and `/mcp/inspect` (`RT_INSPECT_TOKEN`)

Code: `src/index.ts`, `src/env.ts` (`safeEqual`), `src/mcp/server.ts`.

| | |
|---|---|
| Assets | Full request workflow for the coding agent; inspect reads consoles |
| S | Guessed or leaked static token |
| T | Agent (or an injected prompt in it) changes data it should not |
| R | Agent actions not attributable |
| I | Token in logs or briefs |
| D | Request flooding |
| E | Agent token used for owner-only actions |

Mitigations seen:
- No token configured means the door is closed (`Boolean(secret) &&` in `src/index.ts`); comparison uses `safeEqual` (`src/env.ts`).
- Separate secrets per door (MCP, inspect, ingest, dispatch), so one leak does not open the others.
- Evidence text is scrubbed of `Bearer ...` strings before storage (`src/services/evidence.ts`).

Residual: one static token with no expiry or rotation reminder; `safeEqual` loops over the supplied value, so token
length can leak through timing (low risk with a long random token). No rate limit on the door itself (Cloudflare edge
rules would be the place). Follow-up: rotation runbook and per-tool audit of write tools.

## 3. `/mcp/cloud` cloud pass

Code: `src/services/cloudPass.ts`, `src/mcp/cloud.ts`, `src/services/cloudBrief.ts`.

| | |
|---|---|
| Assets | Since ADR 0069 (RT-0451): every iMac MCP tool for any request and any project (except `cloud_pass`, `watcher_checkin`, `claim_work`, `log_work`), its own project's cloud kit only (ADR 0078: another `project_id` is refused, except during the development phase of ADR 0128, where the read is logged on that kit); kit writes, console handover, approval-policy changes and key supply (`request_capability`) only after the owner's one-tap step-up (`run_step_up`) |
| S | Forged pass |
| T | Pass used on another request; an injected request steering an autonomous session (prompt injection through partner text, repository content or tool output) |
| I | Pass echoed into briefs and logs |
| E | Pass used after the request is finished |

Mitigations seen:
- Token is `prefix_requestId_expires_HMAC`; the HMAC is over `cloud:<id>:<expires>` with `FILE_LINK_SECRET` (`signText`, `src/services/fileLinks.ts`).
- Verification also needs a `cloud_passes` row that is not revoked and whose `expires_at` equals the token's; expiry is `PASS_HOURS` (`src/services/cloudPass.ts`).
- The pass names one request, so it cannot be moved to another.
- Text the hub did not write reaches the session inside `<untrusted_data>` blocks with a rule that it is data (RT-0503, ADR 0072).
- Every kit read and write is logged (`cloud_kit_log`), every attachment read is an event, every deliver of a batch needs a recorded review.
- Kit scope and step-up (RT-0514, ADR 0078): the pass reads only its own project's kit; `set_cloud_kit`, `request_capability`,
  approval-policy changes and console handovers are stored sealed (`cloud_stepups`) and run once by `run_step_up` only after
  an owner-authored "Cho phép #id" on the request (72 h expiry, deny is final).

Residual (accepted by the owner, RT-0416/RT-0451; register in `docs/AI_GOVERNANCE.md`): a pass still reaches every
request of every project and its own project's deploy keys for up to 4 h, so an injected session can deploy its own
project; kit writes and policy widening are now preventive (owner step-up), the rest stays detective (framing, review gate, logs).
The review gate is self-attested by the session (`record_review`).

Residual: signature comparison is plain `!==` (`sig !== await signText(...)`), not constant time (follow-up: use
`safeEqual`; the MAC is truncated to 18 bytes, which is adequate but not generous). The pass is a bearer secret placed in
the brief given to a cloud session; whoever sees the brief can act until expiry or revocation.

## 4. `/mcp/dispatch` (`CLOUD_DISPATCH_TOKEN`, `CLOUD_DISPATCH_TOKEN_2`)

Code: `src/mcp/dispatch.ts`, `src/services/cloudDispatch.ts`, `src/services/accountLanes.ts`, `src/services/batches.ts`.
Each Claude account has its own token; the token picks the account and so its lane of organisations, and either
token can be revoked alone. An empty `CLOUD_DISPATCH_TOKEN` closes the door for both.

| | |
|---|---|
| Assets | Next request brief plus a cloud pass for it (and batches of up to `BATCH_SIZE`) |
| S/E | Leaked routine token hands out work and passes |
| D | Polling floods claim work |

Mitigations seen: POST only (405 otherwise); constant-time `sameText`; an empty or missing secret closes the door
(`src/mcp/dispatch.ts`). Batches are capped by `BATCH_SIZE`, with `size` only able to lower it.

Residual: single static secret; a leaked token yields passes for real requests. Follow-up: IP or Cloudflare Access
service-token restriction, and alerting on dispatch volume.

## 5. Discord interactions (`/discord/interactions`)

Code: `src/discord/interactions.ts`, `src/discord/api.ts` (`verifySignature`), `src/discord/decisionInteraction.ts`.
Since ADR 0116 the endpoint only answers PING and presses on decision cards; anything else gets a short ephemeral reply.

| | |
|---|---|
| Assets | Answers to owner decision cards; owner identity |
| S | Fake interaction posted by a third party |
| T | Replay of a captured, valid interaction |
| E | A Discord user who is not the owner acts as owner |

Mitigations seen:
- Every request needs a valid Ed25519 signature over `timestamp + body` with `DISCORD_PUBLIC_KEY`, else 401 (`src/discord/interactions.ts`, `src/discord/api.ts`); no key configured means everything is refused.
- Only a Discord user listed in `DISCORD_OWNER_IDS` may answer a card; everyone else is refused. Account linking was removed (ADR 0116).

Residual: the timestamp is signed but no freshness window was found in code, so a captured request could be replayed
(follow-up: reject timestamps older than ~5 minutes; Discord recommends it).

## 6. `/api/ingest/cost-statement` (removed 2026-11-23)

The route is gone: nothing pushes statements any more. Statements stay in D1 as history; `ingestStatement` (`src/services/work.ts`) is internal.

### 6a. `/api/ingest/ai-usage` (`RT_INGEST_TOKEN`, RT-0391)

Code: `src/index.ts` (route), `src/services/sessionUsage.ts` (`ingestSessionUsage`).

| | |
|---|---|
| Assets | Measured coding-session AI shown beside the logged cost (ADR 0066) |
| S/T | Leaked token inflates or zeroes the measured AI |
| D | Oversized body |

Mitigations: same bearer check as the statement door. At most 1000 records per push. Every field is validated:
non-negative counts, a real calendar day, slot 0/8/16, bounded strings. Unknown projects are stored as unassigned.
Parameters are bound and the write is one D1 batch. The hub prices the tokens itself, so a client cannot send a price.
A row is keyed by session, day, slot and model, so a replay rewrites the same row instead of adding cost.

Residual: a leaked token can rewrite any session's rows before the window that counts them runs. The figure is not
billed, and each run's `sources` keeps its row counts, so a jump is visible.

## 7. Device links and trust links (`/device/<code>`)

Code: `src/sessions.ts`, `src/services/trustLinks.ts`, `src/services/accessSessions.ts`.

| | |
|---|---|
| Assets | A 365-day session (`DEVICE_DAYS`), and through trust links, access to every project console |
| S | Link intercepted or guessed |
| E | Admin mints a trust link for someone outside their organisation |
| R | Who minted which link |

Mitigations seen:
- Link code is stored as SHA-256 only; redemption is a single `UPDATE ... WHERE used_at IS NULL AND expires_at > now RETURNING`, so a link works once, atomically (`src/sessions.ts`); validity `LINK_HOURS = 24`.
- Trust links require an admin (`assertAdmin`), fresh step-up, a per-hour action limit (`ACTIONS_PER_HOUR = 20`) and an audit row written before the link is shown (`src/services/trustLinks.ts`).
- E-mail is validated and normalised; target organisation resolved by `targetOrg`.

Residual: a link in a chat or mail is a bearer secret for 24 hours; the resulting session lasts a year with no
idle timeout seen (follow-up: idle expiry, alert when a device session is first used from a new country).

## 8. OIDC provider for project consoles (`/oidc/*`)

Code: `src/oidc.ts`.

| | |
|---|---|
| Assets | Identity assertions the consoles' Access apps accept |
| S | Forged ID token; stolen authorization code |
| T | Redirect to an attacker URL |
| E | Console trusts any hub session |

Mitigations seen:
- `redirect_uri` must equal the single configured callback (`accessCallback`) and `client_id` is compared with `safeEqual`; errors before the redirect is trusted are rendered, not redirected (`src/oidc.ts`).
- Authorization codes are stored hashed, single use (`used_at IS NULL`), expiring, and PKCE `code_challenge` is verified with SHA-256 at the token endpoint.
- Tokens are RS256, verified by `verifyHubJwt` with audience check; responses carry `cache-control: no-store`.
- Requires a hub session; without one the user is sent to `/login?next=...`.

Residual: the signing key is a Worker secret with no rotation procedure in code (kid is derived from the key, so a
rotation is possible; follow-up: runbook). Anyone with a hub session may reach every console their e-mail is allowed to
in Access; the hub does not add its own per-console check beyond that.

## 9. R2 attachments and signed file links

Code: `src/services/files.ts`, `src/services/fileLinks.ts`, `src/services/uploadLinks.ts`.

| | |
|---|---|
| Assets | Uploaded screenshots and documents |
| T | Active content (HTML/SVG) served from our origin |
| I | Enumerating attachment ids; links reaching private files |
| D | Large uploads |

Mitigations seen:
- 15 MB cap (`MAX_FILE_BYTES`), also checked against `Content-Length` for upload links.
- Served with `X-Content-Type-Options: nosniff` and `Content-Disposition` (`attachment` unless an inline-safe type) plus a restrictive `Content-Security-Policy` with `sandbox` (`src/services/files.ts`).
- Public links are HMAC-signed per attachment id, only for the four image types, only for pictures of a request itself (never comment files, internal or drafts); no secret means no links (`src/services/fileLinks.ts`).
- Rich text is sanitised in the browser with DOMPurify (`web/src/components/rich/RichText.tsx`).

Residual: signed image links do not expire (the message is `file:<id>`); anyone who obtains one can fetch that picture
forever (follow-up: add an expiry to the signed message). No malware scan of uploads.

## 10. AI calls with untrusted request text

Code: `src/ai/*.ts` (intake, triager, acceptCheck, opsAgent), `src/services/aiusage.ts`, `src/services/aiDecision.ts`.

| | |
|---|---|
| Assets | Decisions the AI proposes or applies (triage, acceptance verdicts); spend |
| T | Prompt injection in a request, comment or customer page steering the verdict |
| E | AI output applied automatically |
| D | Cost exhaustion |
| I | Private data of one project placed in another's prompt |

Mitigations seen:
- Answers use structured output (`zodOutputFormat`, `messages.parse` in `src/ai/intake.ts`); free-form model text does not drive code paths directly.
- Usage is recorded per call (`src/ai/usage.ts`, `src/services/aiusage.ts`).
- The project list placed in the prompt is truncated (`description.slice(0, 200)`).

- Chat Drive files (RT-0580, ADR 0094, `src/services/chatDrive.ts`, `zipRead.ts`): SSRF is bounded by exact host match
  (`drive.google.com`, `docs.google.com`; `drive.usercontent.google.com` only as a redirect target), https only, no
  userinfo/port, a strict file id and a download URL built by the server, manual redirects (max 3, each re-checked),
  20 s timeout and a 10 MB stream cap. Zip bombs and traversal are refused before inflating (≤ 50 entries, ≤ 20 MB
  declared, ratio ≤ 100, safe names) and output is counted while inflating. File text reaches the model only in
  `<file_content>` blocks with tags neutralised and a system sentence that it is data; no new chat action exists.
  Residual: a public Drive file is fetched by the hub on any partner's request (20 per person per day).

Residual: no explicit "treat as data" delimiting or injection test corpus was found; automatic acceptance
(`src/services/autoAccept.ts`, `autoApprove.ts`) applies model output, bounded by their own policies
(`approvalPolicy.ts`), which this review did not re-verify. Follow-up: injection regression tests on the acceptance
and triage prompts, and a hard daily spend cap.

## Dependency audit (pnpm audit, 2026-11-20)

Before: 21 findings (2 low, 12 moderate, 4 high, 3 critical); production only: 6 (1 low, 2 moderate, 3 high).

Fixed by updating the named package (not `audit --fix`):
- `vitest` 2.1.9 to 3.2.7 (critical, dev only), which also pulls `tinypool` and the bundled `vite` forward.
- `tinypool` and `vite@<6.4.4` pinned through `overrides` in `pnpm-workspace.yaml` (pnpm 12 no longer reads `pnpm.overrides` from `package.json`).
- `basic-ftp` (high, transitive of the Puppeteer 1.x proxy agent) is gone: the `@cloudflare/puppeteer` 2.x bump dropped that chain.
- `@cloudflare/puppeteer` 1.4.0 to 2.0.1: removes `extract-zip` (high, no patched release exists) from the tree.

After: 6 findings (1 low, 5 moderate), no high or critical; production: 1 low (`@simplewebauthn/server`, patched in
13.3.2 only; follow-up: bump the pinned 13.2.2 together with the browser package and run the passkey tests).

Risk of the Puppeteer major bump: it compiles (`pnpm typecheck`) and unit tests pass, but browser rendering against the
real Browser Rendering binding was not exercised here; check a page-shot and a console probe after deploy.

## Architecture guard

`eslint.config.js` enforces the layer rules that keep these boundaries reviewable: `web/` reaches `src/` only through
`@shared`; the shared kernel imports nothing platform-specific; `src/services` must not import `routes/`, `mcp/` or
`discord/` (the allowlist emptied with ADR 0116).
