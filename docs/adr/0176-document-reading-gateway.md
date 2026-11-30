# 0176. Document-reading gateway for identity documents

Date: 2026-11-30 · Status: accepted (hub AI, RT-1684)

## Context
Check-In (Acme Check-In Online) and later other projects need to read a guest's passport, Vietnamese e-visa or
citizen identity card (CCCD) from a photo at check-in. Every project calling the model API with its own key would
spread keys, spend and personal-data handling over many codebases. RT-1684 puts one reader in the hub, behind a key
per project, with the hub's model routing, budget and cost accounting, and without keeping anything a guest showed.

## Decision
1. **One endpoint.** `POST /api/ai/document-read` (`src/routes/docRead.ts`), body `{image_base64, media_type,
   expected?, hotel?}`, answers `{ok, doc_type, expected_match, fields[{name, value, confidence}], mrz, warnings, model,
   escalated, ai_notice}`. The model answers through one forced tool (`report_document`); `cleanReading` keeps known
   field names only, clamps confidence, bounds text and keeps MRZ characters only. The image is framed as data, never
   as instructions (ADR 0072).
2. **Key slots 1 and 2 only.** Personal documents go only to the two Claude API keys (`DOC_KEY_SLOTS = [1, 2]`,
   `anthropicClient(..., {slots})`), whose commercial terms exclude training on inputs. The Kiro gateway (slot 3) has
   no data-processing commitment and is never offered to this client, even when slots 1 and 2 are spent: the call then
   fails with 503 and the caller reads the document its own way.
3. **No image or personal data stored.** Nothing from the image or the answer is written to the database or logged.
   `doc_read_usage` keeps key id, project, the caller's opaque hotel id (quota only), model, tier, escalated, token
   counts, cost and the outcome word (`ok | low_confidence | unreadable | error`). Error logs carry the key id, project
   and at most 80 characters of the error message, never content.
4. **Escalation.** The fast tier (`TIER_MODELS.cheap`) reads first. When the reading is weak (no tool answer,
   `unreadable`, a type other than `expected`, no field, or a field under `doc_read_escalate_below`, default 0.85)
   and the hub's `customer` budget has room, the strong tier (`TIER_MODELS.strong`) reads once more. No third call.
   A reading that stays weak is returned with `ok: false` so a person checks it; `ai_notice` says it was read by AI.
5. **Keys and quotas.** A key `drk_<id>_<64 hex>` is bound to one project; only its SHA-256 is stored and the key is
   shown once. Only the owner or the iMac mints and revokes (MCP `doc_read_key_create`, `doc_read_key_list`,
   `doc_read_key_revoke`). Fixed daily windows per key (`per_day`, default 500) and per key and hotel
   (`per_hotel_day`, default 150); over a quota the hub answers 429 with `Retry-After`, with no key or budget 503. Both
   tell the caller to fall back to its own reading.
6. **Cost.** Every model call is recorded in `ai_usage` with kind `customer` (the hub budget windows of ADR 0035
   and 0106 cover it) and summed per call in `doc_read_usage.cost_usd`, so the cost per project and month is
   `doc_read_key_list.cost_usd_month` and can be billed to the project that called.
7. **Quality gate.** A synthetic golden set (`eval/doc-read/cases.json`: invented people, country UTO, numbers no
   state issues, a SPECIMEN watermark) is rendered on demand (`pnpm eval:doc-read:images`) and scored by
   `pnpm eval:doc-read`: per-field accuracy per document type, document-type accuracy, degraded images (blur, glare,
   wrong type) flagged or still right, and confidently wrong values. Real guest documents are never used to evaluate.

## Consequences
- Legal: the photo leaves Viet Nam (Anthropic, USA). The transfer assessment, consent wording and AI transparency
  are in `docs/compliance/document-reading.md`; filing the dossier with the authority is the project owner's task.
- A caller must keep its own reading path (manual entry or on-device OCR) for 429, 503 and `ok: false`.
- Changing a prompt, the tool schema or a tier model means re-running `pnpm eval:doc-read` before deploy.
- Cost and calls per project are visible without any content; an incident review cannot replay a guest's image.
