# 0013 — Two-part request status: stage + state

Status: Accepted (2026-11-18)

## Context
The list showed one flat label per request ("Đã duyệt", "Đang xử lý", "Chờ bên thứ ba"…). It did not say how far a
request had come, nor whose move it was. "Chờ bên thứ ba" also hid two different things: the AI waiting on a timer it
set itself, and an error nobody but the owner could fix.

## Decision
A request is read in two parts (`src/progress.ts`, a pure view of the stored `status` + `waiting_on`):

| Stage (Giai đoạn) | States (Trạng thái) — who acts next |
|---|---|
| 1. Tiếp nhận | Chờ duyệt (owner) · Cần bổ sung (Acme) |
| 2. Thực hiện | Chờ bắt đầu (AI) · Đang làm (AI) · Chờ chủ dự án (owner) · Chờ Acme (Acme) · Đã đặt lịch (AI, timer) |
| 3. Nghiệm thu | Chờ nghiệm thu (Acme) |
| 4. Kết thúc | Hoàn tất · Từ chối · Đã hủy |

- `waiting_on` is now `owner | partner | scheduled`. `external` is gone (migration 0016): anything that needs a
  person — decisions, access, errors or incidents the AI cannot fix alone — is `owner`; the AI scheduling itself to
  continue later is `scheduled` and requires `resume_at`.
- UI: four ticks on the pill show the stage reached; icon + word show the state; colour shows whose move it is
  (owner = warning, Acme = review, AI = accent; scheduled = info, done = positive, rejected = negative). Every pill
  carries a full tooltip and aria-label. The list tiles count by actor.

## Consequences
Workflow transitions and the DB status enum are unchanged. Eleven states cover every case without a free-form
"other"; a new state needs an entry in `STATE_INFO`, an icon in `STATE_ICON`, and this table.
