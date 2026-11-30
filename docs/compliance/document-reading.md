# Document reading: data protection and AI compliance (RT-1684, ADR 0176)

Status: prepared by the hub AI on 2026-11-30 for the project owner and the Check-In project. This is a working file for
the legal dossier, not legal advice; the owner's counsel confirms it before filing.

Legal basis (latest versions, `src/compliance/standards.ts`): Law on Personal Data Protection 91/2025/QH15 (in force
2026-01-01), Decree 356/2025/ND-CP (guidance, cross-border transfer in Art. 18), Law on Artificial Intelligence
134/2025/QH15 (in force 2026-03-01). Decree 13/2023/ND-CP is superseded and is not cited.

## 1. What is processed
| Item | Detail |
|---|---|
| Purpose | Read the printed fields of a guest's identity document at hotel check-in so staff do not type them; staff confirm the values before use. |
| Data subjects | Hotel guests (foreign and Vietnamese). |
| Data | One photo of a passport data page, a Vietnamese e-visa or a CCCD, and the fields read from it (name, document number, nationality, date and place of birth, sex, dates of issue and expiry, address on a CCCD, e-visa number and validity). Treated as sensitive personal data (identity documents; the photo shows a face), conservatively. |
| Volume bound | Quotas per key (default 500 calls a day) and per hotel (150 a day). |
| Storage at the hub | None of the image or the values. Only key id, project, opaque hotel id, model, tier, token counts, cost and outcome (`doc_read_usage`). |
| Storage at the recipient | Under Anthropic's commercial API terms: inputs are not used for training; inputs and outputs are kept only for the period those terms and Anthropic's privacy documentation set (verify the current period when filing; zero data retention can be requested). |

## 2. Roles (proposed; counsel confirms)
- Hotel: decides why guest data is processed (controller, "bên kiểm soát dữ liệu cá nhân").
- Check-In (Acme Check-In Online): processes for the hotel and calls the reader with its project key.
- Request Tracking hub (owner's platform): relays one photo per call to the model and returns the reading; stores no content.
- Anthropic, PBC: model provider that receives the photo abroad.

## 3. Cross-border transfer impact assessment (Law 91/2025/QH15, Decree 356/2025/ND-CP Art. 18)
| Dossier item | Content for this transfer |
|---|---|
| Transferring party | The project owner's entity operating the hub, on behalf of Check-In and the hotel. |
| Recipient abroad | **Anthropic, PBC, San Francisco, California, United States of America**: provider of the Claude models over its commercial API. |
| Purpose and legal basis | Automated reading of an identity document at check-in, on the guest's explicit, separate consent (section 4). |
| Data and volume | Section 1; one photo per call, no batch export, quotas cap the volume. |
| Transfer path | Guest device or hotel tablet -> Check-In backend -> hub (Cloudflare Workers) -> Anthropic API, TLS on every hop; the hub uses only its two Claude API keys (slots 1 and 2), never the Kiro gateway (slot 3). |
| Recipient commitments | Anthropic commercial terms (no training on API inputs), its data processing addendum and its security certifications as published at filing time. |
| Safeguards at the hub | Per-project keys stored as SHA-256 only, quotas, no content stored or logged, owner or iMac alone mints and revokes keys, budget caps. |
| Risks and mitigation | Disclosure at the recipient (contract terms, short retention, no training); a wrong reading used as fact (confidence, warnings, `ok: false`, staff confirmation); misuse of a key (per-project key, revocation, quotas). |
| Subject rights | Guests can refuse (manual entry instead), withdraw consent for future reads; nothing to delete at the hub because nothing is kept. |

**Filing with the state authority is the project owner's task**: the owner (or the entity in whose name the service is
run) files the transfer impact assessment dossier with the personal data protection authority of the Ministry of Public
Security within the time Decree 356/2025/ND-CP sets, keeps it available for inspection and updates it when the
recipient, purpose or data change. The hub AI prepares the content; it does not file in the owner's name.

## 4. Consent wording for Check-In (named recipient, separate, not pre-ticked)
Shown before the camera opens; the guest can choose manual entry, and refusing does not block check-in.

Vietnamese:
> Để nhận phòng nhanh hơn, ảnh giấy tờ tuỳ thân của bạn (hộ chiếu, thị thực điện tử hoặc căn cước công dân) sẽ được gửi
> tới dịch vụ trí tuệ nhân tạo Claude của **Anthropic, PBC (Hoa Kỳ)** để đọc tự động các thông tin in trên giấy tờ. Ảnh
> chỉ dùng cho lần đọc này, không được lưu tại hệ thống của chúng tôi sau khi đọc và không dùng để huấn luyện AI;
> Anthropic chỉ lưu tạm theo điều khoản dịch vụ của họ. Nhân viên khách sạn sẽ kiểm tra kết quả trước khi sử dụng. Bạn có
> thể từ chối và nhập thông tin thủ công; việc từ chối không ảnh hưởng tới việc nhận phòng.
>
> [ ] Tôi đồng ý gửi ảnh giấy tờ của tôi tới Anthropic, PBC (Hoa Kỳ) để đọc tự động.

English:
> To speed up check-in, a photo of your identity document (passport, e-visa or citizen identity card) is sent to the
> Claude AI service of **Anthropic, PBC (United States)**, which reads the printed details automatically. The photo is
> used only for this reading, is not kept in our systems after it and is not used to train AI; Anthropic keeps it only
> temporarily under its service terms. Hotel staff check the result before it is used. You may decline and enter your
> details by hand; declining does not affect your check-in.
>
> [ ] I agree that a photo of my document is sent to Anthropic, PBC (United States) to be read automatically.

Check-In keeps the consent record (time, wording version, guest booking reference) on its side, and lists Anthropic,
PBC (USA) as a recipient in its privacy notice.

## 5. AI transparency (Law 134/2025/QH15)
- The guest is told before the photo is taken that an AI system reads it (section 4) and who provides it.
- Every answer carries `ai_notice` ("Read by AI (Claude, Anthropic); a person must confirm before use."); Check-In shows
  a "read by AI" mark next to the pre-filled fields until staff confirm them.
- The reader assists data entry and makes no decision about the guest; staff stay accountable for the values used
  (human oversight). Self-assessed risk: low, under the same reasoning as `docs/AI_IMPACT_ASSESSMENT.md`; re-check when
  the implementing decrees of Law 134/2025/QH15 are published.
- Quality is measured on synthetic documents only (`pnpm eval:doc-read`, ADR 0176 point 7).

## 6. Open items for the owner
1. File the transfer impact assessment dossier (section 3) with the authority.
2. Accept Anthropic's commercial terms and data processing addendum for the API keys of slots 1 and 2 (already used by
   the hub) and record the retention period in force.
3. Check-In ships the consent screen (section 4) and the privacy-notice update before the reader is switched on for
   real guests.
