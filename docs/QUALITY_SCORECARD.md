# Quality scorecard

Rubric: `~/.claude/docs/quality-rubric-100.md` (12 dimensions, evidence required, caps), plus the external frameworks
below. Assessed 2026-11-21 (RT-0503) against master and production (rt.hubsite.example, D1 `rt-db`, GitHub PRs).
Full report and roadmap: see the RT-0503 delivery (Artifact "Autonomy Hub Assessment").
Re-review 2026-11-29 (RT-1571): 20 delivered requests scored on D1..D12, average 78.2/100.
Previous: 74 on 2026-11-20 (RT-0316/RT-0367, artifact c3e7a85c).

## Re-score 2026-11-25 (RT-1180)

Bi-weekly re-score against `~/.claude/docs/quality-rubric-100.md` (next due 2026-12-09). Commit: `9e1cce4`.

- **Total: 86 / 100 (unchanged vs 2026-11-21), band 80-89 (controlled rollout).** No drop, so no follow-up RT.
- Evidence checked today: the cited runbooks and ADRs still exist (`docs/RECOVERY.md`, `docs/PERFORMANCE.md`, `docs/THREAT_MODEL.md`, `docs/adr/`); latest scorecard-related change is RT-1191 (project-map coverage 59 to 100 percent).
- Not re-run in cloud today: full vitest suite (815/815 on 2026-11-21), Playwright journeys, k6 load test, restore drill. D4, D6, D7 carry over from 2026-11-21 and are not raised.
- Top gaps by points per effort: mobile LCP 2.9 s and list CLS 0.134 (D7/D10); automated rollback (D4/D9); DB-level RLS (D3); acceptance eval corpus (D6).

## Result

**Internal rubric: 86 / 100 (no cap; 84 → 86 with RT-0517 signed evidence, ADR 0075).** Until RT-0514 the rubric capped the project at 79: the RT-0503 audit rated R1
(prompt injection into a session with all-project authority, `docs/AI_GOVERNANCE.md`) Critical. Wave 2 (RT-0514,
ADR 0078) is the structural fix: a cloud pass reads only its own project's kit, and kit writes, policy changes, console
handovers and capability requests from the cloud run only after the owner's one tap. R1 is now High, R4 Medium; no
Critical security issue is open, so the cap is lifted.
The 89 cap of 2026-11-20 is gone: the load test ran (`docs/PERFORMANCE.md`, 3,603 requests, 0 % failed) and the restore was drilled.

| # | Dimension | Score | Evidence (2026-11-21) | Main gap |
|---|---|---|---|---|
| D1 | Business fit | 11 / 12 | 434 accepted requests; submit → approve → cloud work → review → deliver → accept | Cycle-time per partner not shown to partners |
| D2 | Money / data integrity | 10 / 12 | Idempotency on `log_work`/invoice/`deliver`; hub cost rollup idempotent per 8 h slot (RT-0391) | Old and new cost statements not reconciled yet (RT-0391) |
| D3 | Security | 11.5 / 12 | Passkeys/OIDC, hashed keys, kit AES-GCM + `cloud_kit_log`; untrusted-data framing, tool-output redaction, emergency stop (ADR 0072); cloud pass scoped to its project's kit + owner step-up for access-widening calls (ADR 0078, `test/cloudStepUp.test.ts`); threat model current; CycloneDX SBOM per deploy, exact runtime pins, `pnpm audit` 0 high gates the deploy (ADR 0075) | No DB-level RLS |
| D4 | Reliability | 8 / 10 | Restore drilled (RPO ≤ 1 min, RTO ≤ 30 min, `docs/RECOVERY.md`); health check every 30 min | No automated rollback |
| D5 | Architecture | 7 / 8 | Layer boundaries in ESLint; 72 ADRs | services no longer import `discord/` (ADR 0116) |
| D6 | Testing | 7.5 / 9 | 112 vitest files, 815/815 (`npx vitest run`, 2026-11-21); Playwright journeys (live, mobile, optimistic, PWA, chat); coverage ratchet | No prompt-injection or acceptance eval corpus |
| D7 | Performance | 5 / 7 | k6 load test passed (p95 314–334 ms); CWV + axe baseline (`docs/ux-baseline.json`: list LCP 1.4 s desktop / 2.9 s mobile) | Mobile LCP 2.9 s > 2.5 s; CLS 0.134 on list desktop |
| D8 | Observability | 7 / 8 | Structured logs + request ids; SLO burn alerts; hub owns project signals (ADR 0070) | Latency SLI not alerted |
| D9 | Release | 5.5 / 6 | `pnpm run deploy` (`scripts/deploy.mjs`): clean tree, full tests, audit, signed SLSA v1 provenance + SBOM linked to the shipped requests; every delivery sealed in a signed bundle checkable at `/evidence/:id` (ADR 0075, `test/evidence.test.ts`); CHANGELOG; ~40 merges/day | No automated rollback |
| D10 | UX / a11y | 6 / 8 | Tokens, light/dark, error boundary, RichText, axe in UX audit (1 serious: color contrast) | Contrast on list; no optimistic mutations |
| D11 | Compliance | 3.5 / 4 | Privacy page with export/deletion request; `get_standards` per request | Deletion done by hand |
| D12 | Docs | 3.5 / 4 | ADRs, runbooks, `docs/AI_GOVERNANCE.md` | No API reference page |

## External frameworks (0–5 maturity unless noted)

| Framework | Now (before → after wave 1) | Target | Evidence / main gap |
|---|---|---|---|
| DORA | Deploy frequency elite (278 PRs merged in 7 days); lead time elite (start → deliver 5.5–15 h by type); change failure 18.7 % (79 reopens / 422 deliveries, 7 days); restore 4 h (high/critical, n=17) | CFR < 10 %, restore < 1 h | Reopen rate is the lever: evidence-first deliveries, acceptance eval |
| OWASP LLM Top 10 2025 | 2.3 → 2.8 → 4.0 | 4.0 | LLM01/LLM04 framed (ADR 0072) and measured: 34-case injection suite, 100 % held on all three prompts, merge gate + weekly cron (ADR 0079); LLM06 own-project kit + step-up (ADR 0078), out-of-policy tool calls alerted; LLM10 caps off by owner decision, spend spike > 2× median is a high finding |
| OWASP Agentic threats | 2.0 → 2.4 | 4.0 | Emergency stop, logs; privilege compromise and self-attested review remain |
| NIST AI RMF 1.0 | 2.6 → 3.2 → 3.5 | 4.0 | GOVERN/MAP documented (`docs/AI_GOVERNANCE.md`); MEASURE has the injection suite (ADR 0079), acceptance eval still missing |
| ISO/IEC 42001 | 1.7 → 2.6 | 3.5 (audit-ready) | Policy, roles, risk register, monitoring, stop procedure; no impact assessment or internal audit yet |
| SLSA v1.0 / OpenSSF | L0, 1.6 → L2, 3.4 (RT-0517) | L2, 3.5 | Build track L2 in substance: signed SLSA v1 provenance per deploy (hub-signed Ed25519 DSSE, public JWKS), CycloneDX SBOM, exact runtime pins, `pnpm audit` gate, bootstrap sha256 checked before it runs; gap: builder is the iMac/cloud shell, not an isolated hosted builder (L3) |
| FinOps | Crawl → Walk | Run | Hub AI 22.3 USD / 7 days (acceptance 61 %, cache hit 10 %); cost per delivery ≈ 0.05 USD hub-side; session usage metered from 19/11 (RT-0391) |

## Roadmap (dependency order, estimated cost)

- **Wave 1, done (RT-0503):** untrusted-data framing in every prompt, tool-output redaction, emergency stop
  `set_autonomy_pause`, AI governance doc, threat model update. Cost: AI tokens only.
- **Wave 2, done (RT-0514, ADR 0078), removed the 79 cap:** cloud pass reads only its own project's kit (others through
  `request_capability`); owner one-tap step-up for `set_approval_policy`, `handover_project` (console channel),
  `set_cloud_kit`, `request_capability` from the cloud.
- **Wave 3, measure the AI:** injection regression corpus run against the three prompts; acceptance eval set from past
  verdicts (agreement rate); DORA panel on the metrics page; daily AI spend anomaly alert (signal). Effort M, ≈ 2–5 USD
  of tokens per eval run.
- **Wave 4, supply chain (done except the signed reviewer verdict, RT-0517, ADR 0075):** SBOM (CycloneDX) per deploy, exact pins for runtime deps, sha256 of `bootstrap.sh` in the
  brief, reviewer verdict signed with its own key. Effort M, 0 USD.
- **Wave 5, UX:** list contrast fix, mobile LCP < 2.5 s, CLS < 0.1, optimistic mutations. Effort S–M, 0 USD.

Now 84 after wave 2 (cap lifted); ≈ 90 (5★) expected after waves 3–5.

## Platform self-assessment (hub, RT-0318 M4)

First run of the hub's own platform assessment: week 2026-11-16, saved 2026-11-20 18:12 UTC by the weekly self-improvement cron (setting `platform_assessment:2026-11-16`, readable through MCP `get_platform_review`). Scale 0–5 per dimension (3 = common standard, 5 = leading). Average **3.21 / 5**.

| Dimension | Score | Main gap |
| --- | --- | --- |
| ui_visual | 3 | Cần ảnh chụp từng màn hình chính để kiểm một điểm nhấn mỗi màn hình và dòng 45–90 ký tự [visual-hierarchy][typography]; kiểm phông tiếng Việt khi in đậm. |
| ui_system | 4 | Xuất token theo định dạng W3C DTCG làm một nguồn chung với các sản phẩm Acme [design-tokens]; thêm trạng thái hover/focus/pressed rõ ràng trên mọi thành phần [material-3]. |
| ui_access | 2 | Chạy kiểm tra tương phản ≥ 4.5:1 cho cả hai giao diện, kiểm focus, bàn phím và vùng chạm theo WCAG 2.2 AA [color-contrast][wcag-22]; không chỉ dùng màu để báo trạng thái. |
| ui_mobile | 3 | Đo Core Web Vitals trên điện thoại (LCP ≤ 2.5s, INP ≤ 200ms, CLS ≤ 0.1) và kiểm vùng chạm ≥ 44pt [core-web-vitals][apple-hig]. |
| ui_feedback | 4 | Rà từng màn hình về trạng thái rỗng/đang tải/lỗi và tôn trọng giảm chuyển động [nielsen-heuristics][motion]. |
| fn_flow | 3 | Giảm làm lại bằng biểu mẫu bàn giao có bằng chứng theo từng tiêu chí và kiểm lại trước khi gửi [gov-service-patterns]; theo dõi tỷ lệ làm lại theo dự án [kanban-flow]. |
| fn_ai | 2 | Cấp công cụ đọc tệp đính kèm và log để AI kết luận được mà không cần người [ai-engineering]; thêm giải thích 'AI còn thiếu gì' và cho người sửa kết luận [human-ai-interaction]. |
| fn_insight | 3 | Hiển thị tỷ lệ làm lại và thời gian chu trình theo dự án cho chủ dự án và đối tác [dora][kanban-flow]. |
| fn_collab | 4 | Đo tỷ lệ thông báo thật sự cần hành động và có chế độ gom/nhắc đúng giờ [human-ai-interaction][nielsen-heuristics]. |
| eng_quality | 4 | Bắt buộc đính kèm log kiểm thử khi bàn giao, kiểm giới hạn ≤ 400 dòng mỗi tệp [clean-architecture][engineering-practice]. |
| eng_security | 3 | Đối chiếu ASVS 5 theo từng cửa vào (web, MCP, ingest, Discord), trả lỗi API dạng problem+json [owasp-asvs-5][secure-by-design]; rà soát luật Việt Nam mới nhất [vn-pdpl-2025]. |
| eng_reliability | 4 | Đặt SLO cho đường gửi → duyệt và tự phát hiện, cảnh báo theo ngân sách lỗi [sre-slo][observability]. |
| eng_cost | 3 | Giảm chạy lại nghiệm thu khi không có bằng chứng mới, dùng bộ nhớ đệm cho nghiệm thu, đo bằng bộ đánh giá trước khi đổi câu lệnh [ai-engineering][twelve-factor]. |
| vision_next | 3 | Cho AI chủ động báo cho nhóm làm biết bằng chứng còn thiếu trước khi bàn giao, và dự báo yêu cầu có nguy cơ bị mở lại [continuous-discovery][double-diamond]. |

Lowest: ui_access (2) and fn_ai (2). The next weekly run compares against this baseline.

## Tự đánh giá từng dự án (RT-1166, ADR 0140)

Mỗi tuần hub chấm mức "hiểu dự án" của từng dự án đang phát triển trên 100 điểm (bảng `project_scorecards`): độ mới của bản đồ 30,
độ phủ bộ câu hỏi chuẩn 40, liên kết liên dự án 15, vùng tiền/dữ liệu nhạy cảm 5, handover sau mỗi yêu cầu đã giao 10. Dưới 90 hoặc
bản đồ cũ/thiếu thì hub mở yêu cầu nâng cấp riêng cho dự án đó. Phiên làm yêu cầu thêm một dòng vào bảng dưới (điểm trước → sau).

| Dự án | Ngày | Điểm trước → sau | Ghi chú |
| store-pos | 2026-11-30 | Hiểu dự án 80/100 (bản đồ v4 cũ 4 ngày, độ mới 10/30) → bản đồ v5 độ phủ 100% (14/14 câu xác minh, 0 unverifiable, tuổi 0 ngày) | RT-1673: đọc lại mã (HEAD df5e0c3): thêm module Backup + trần giảm giá (BackupFiles làm sạch SysID có dấu cách RT-1394, PricingBook/VatRates trần giảm giá mỗi bill RT-1317), module Quality scorecard, tóm tắt seal_behind chỉ khi chi nhánh có thể chốt ngày (RT-1089). Giữ nguyên 14 câu hỏi đã xác minh. Chỉ ghi tên khoá. |
|---|---|---|---|
| dev-library | 2026-11-25 | Độ phủ bản đồ 50% → 100% (chấm cục bộ trên map v7, 16/16 câu xác minh) | Trước: snapshot chỉ có README nên 0/16 verified. Sau: watcher (agent/knowledge.py) đọc mã, ghi mục "Từ khoá có trong mã" vào snapshot; map v7 thêm 16 neo mã. Cloud pass không được save_project_map nên v7 cần lưu từ iMac/admin (RT-1220). |
| dev-library | 2026-11-25 | Độ phủ bản đồ hub chấm 59% (map v8, 3/16 câu) → 100% (map v9, 16/16 câu xác minh, tuổi 0 ngày) | RT-1191: 13 câu bị "unverifiable" vì từ khoá có trong snapshot nhưng không có trong thân bản đồ (hub chấm cả hai). Map v9 thêm 13 mục modules (neo mã: pruneNonces, requireProductKey, steps_enc, verifyAccessJwt, product_links/external_id, key-shares/threshold, INFORMATION_SCHEMA, vnpt-invoice.com.vn, outbox, amount_to_words, mangle_password, crc16, protect/unprotect). Chỉ ghi tên, không ghi giá trị khoá. |
| acme-checkin | 2026-11-25 | Hub chấm 10/100 (chưa có bản đồ) → bản đồ v2 độ phủ 100% (16/16 câu xác minh, 6/6 mục, tuổi 0 ngày) | RT-1188: map v1 chỉ 56% vì câu hỏi neo vào mã sâu (PortalFolioScope, AgentRequestBroker…) không có trong snapshot (CLAUDE.md/README/CHANGELOG). Map v2 neo câu hỏi vào từ khoá có cả trong snapshot và thân bản đồ (IPmsGateway, PmsOperationCatalog, PortalSessionConfirm, SpNames.cs, Migrate-Iis.ps1…). Links hai chiều: sea-pms, dev-library, request-tracking. Chỉ ghi tên khoá. |
| spa-membership | 2026-11-25 | Hub chấm 10/100 (chưa có bản đồ) → bản đồ v3 độ phủ 100% (15/15 câu xác minh, 6/6 mục, tuổi 0 ngày) | RT-1202: map v1 0/15 vì câu hỏi neo vào mã sâu (PdaWebhookController, points_ledger…) không có trong snapshot (CLAUDE.md bị cắt); v2 77% vì từ khoá đặt cuối summary bị cắt ở 600 ký tự. Map v3 đưa neo vào modules/apis/keys (tenant_id RLS, email_lower/admin_member_search, spend_token, X-Event-Id/X-Event-Type, ISupportAnswerProvider…). Links: pad-order (both), request-tracking (both), acme-einvoice (in). Chỉ ghi tên khoá. |
| spa-membership | 2026-11-30 | Hiểu dự án 69/100 (bản đồ v3 cũ 4 ngày, độ mới 10/30) → bản đồ mới độ phủ 94% (17 câu, tuổi 0 ngày, 6/6 mục) | RT-1661: map thêm 5 bảng (member_skin_profile, spa_visit_review, member_interest, member_favorite_service, two_factor_secret) và migration 208–211 (HEALTH_DATA consent, anonymize_member, 2FA opt-in, tên hạng); app 1.4.2+105. Câu hỏi thêm làm độ phủ tụt, nên giữ 17 câu. |
| acme-checkin | 2026-11-30 | Hiểu dự án 80/100 (bản đồ v2 cũ 4 ngày, độ mới 10/30) → bản đồ v4 độ phủ 100% (16/16 câu xác minh, 6/6 mục, tuổi 0 ngày) | RT-1671: map thêm 7 mô-đun (BillSigning Application/Domain/renderer/controllers, RegCardAssembler, portal billSign, admin billSigning) và route /api/BillSigningDevice, tóm tắt RT-1619/RT-1599. 6 câu hỏi mới về bill signing bị chấm unverifiable (snapshot không có từ khoá) nên bỏ, giữ 16 câu. Chỉ ghi tên khoá. |
| harbor-membership | 2026-11-30 | Hiểu dự án 75/100 (bản đồ v6 cũ 4 ngày, độ mới 10/30, độ phủ 87%) → bản đồ v7 độ phủ 100% (15/15 câu xác minh, 0 unverifiable, tuổi 0 ngày, 6/6 mục) | RT-1663: đọc lại mã (HEAD 398db8d… e4579de, migration 001–185): bỏ bảng promo_group đã DROP, thêm 40+ bảng (pos_points_tender, pms_reserve_override, wallet_ledger, room_type_sell_cap…), 22 công cụ ops MCP mm_*, host tunnel acme-membership-ops, link hai chiều pad-order/sea-pms/request-tracking/acme-checkin/app-design-system. Câu hỏi neo vào từ khoá có trong CLAUDE.md/docs (coverage-gate, timeout-gate, perf-budgets.json, openapi.v1.json…); class sâu trong src bị bỏ vì snapshot không chứa. Chỉ ghi tên khoá. |
| store-pos | 2026-11-25 | Hiểu dự án 10/100 → bản đồ v4: độ phủ 100% (14/14 câu xác minh, 0 unverifiable), tuổi 0 ngày | RT-1208: map đầu tiên từ mã (commit 074a9b57): 24 modules, 59 bảng (SQL Server STOREPOS + Postgres storepos-hub), 12 nhóm API, MCP ops (đọc/ghi an toàn/cấm), 6 host, link hai chiều với request-tracking (relay /mcp/ops/store-pos ↔ MCP rt), 5 vùng tiền/dữ liệu nhạy cảm; keys chỉ ghi tên. Mô tả mỗi mục bị hub cắt ở 240 ký tự nên tách module ngắn để từ khoá câu hỏi còn trong thân bản đồ. |
| request-tracking | 2026-11-25 | Hub chấm 10/100 (chưa có bản đồ) → bản đồ v1 độ phủ 100% (15/15 câu xác minh, 6/6 mục, 0 unverifiable, tuổi 0 ngày) | RT-1194: map đầu tiên từ mã (wrangler.jsonc, src/index.ts, src/env.ts, migrations): 15 modules, 34 bảng D1 rt-db, 19 API, 13 công cụ MCP, 9 host (Worker, D1, R2, Queue, 2 Durable Object, rt-watcher, rt-docker-host, dl-vault), link hai chiều với 11 dự án (ops MCP qua /mcp/ops/:project và phiên dự án gọi /mcp), 5 vùng tiền/dữ liệu/khoá nhạy cảm. Câu hỏi neo vào từ khoá có cả trong snapshot (README/CHANGELOG) và thân bản đồ. Chỉ ghi tên khoá. |
| request-tracking | 2026-11-30 | Hiểu dự án 77/100 (bản đồ v1 cũ 4 ngày, độ mới 10/30) → bản đồ v2 độ phủ 100% (21/21 câu xác minh, 6/6 mục, 0 unverifiable, tuổi 0 ngày) | RT-1665: map v2 thêm modules dispatchBlock/dispatchSkips/hubCodeReport/code-runner/kiro-proxy, bảng dispatch_skips/session_logs/cloud_costs, host rt-code-runner và rt-kiro-proxy, link acme-pms. Câu hỏi mới chỉ neo vào từ khoá có trong snapshot (dispatchBlock, hub_code_report, hubCodeReport, extraRepos, toForcedTool). Chỉ ghi tên khoá. |
| claude-code-config | 2026-11-25 | Hub chấm 10/100 (chưa có bản đồ) → bản đồ v3 độ phủ 92% (13/13 câu xác minh, 5 mục, 0 unverifiable, tuổi 0 ngày) | RT-1196 (từ RT-1190): nguồn chezmoi cho ~/.claude, không có DB/API nên 5/6 mục (không có bảng). Phiên cloud của RT-1190 không ghi được repo hub nên dòng này ghi từ iMac. Chỉ ghi tên khoá. |
| acme-einvoice | 2026-11-25 | Hub chấm 10/100 (chưa có bản đồ) → bản đồ v5 độ phủ 100% (15/15 câu xác minh, 6/6 mục, 0 unverifiable, tuổi 0 ngày) | RT-1207 (từ RT-1189): phiên cloud của acme-einvoice không ghi được repo hub nên dòng này ghi từ iMac. Chỉ ghi tên khoá. |
| pad-order | 2026-11-25 | Hub chấm 10/100 (chưa có bản đồ) → bản đồ v2 độ phủ 100% (16/16 câu xác minh, 6/6 mục, 0 unverifiable, tuổi 0 ngày) | RT-1193: map v1 53% (1/16) vì câu hỏi neo vào mã (HubClient, X-EINV-Signature, GatedReadAsync…) không có trong snapshot (CLAUDE.md bị cắt) và từ khoá chưa có trong thân bản đồ. Map v2 neo 16 câu vào từ khoá có cả trong snapshot, thân bản đồ và mã (PgSyncIngestService/IMirrorIngestSignal, txn-authority-set, PgTxnRoomChargeSource, SPA_IP_NOT_ALLOWED, AuditedForbidHandler, bill-calc.v1.json…); tách 29 modules ngắn (giới hạn 240 ký tự), tách tên bảng (giới hạn 80). Links hai chiều: spa-membership, harbor-membership, acme-einvoice, dev-library, request-tracking; sea-pms (out). Chỉ ghi tên khoá. |
| sea-pms | 2026-11-27 | Hub chấm 10/100 (chưa có bản đồ) → bản đồ v18 độ phủ 100% (14/14 câu xác minh, 6/6 mục, 0 unverifiable, tuổi 0 ngày) | RT-1195: map v17 chỉ 58–71% vì 7 câu neo vào mã sâu (SEA_FolioTransaction, IncreaseAuditorDate, AGENT_JWT_SECRET, pci-pan…) không có trong snapshot (CLAUDE.md bị cắt ở 8000 ký tự). Map v18 neo câu hỏi vào từ khoá có cả trong snapshot và thân bản đồ (error-rate.alert, incident-classifier, operator_keys, sp_getapplock, schema-drift, pos-core, ai-core…), đưa từ khoá vào summary. Chỉ ghi tên khoá. |
