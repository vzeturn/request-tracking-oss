# Bộ ca chuẩn đánh giá AI (golden set)

RT-0506, ADR 0080. Bộ ca chuẩn đo chất lượng 4 chỗ AI tự quyết của hub. Mọi thay đổi model, prompt, lược đồ trả lời
hoặc định tuyến model của 4 việc này phải chạy bộ ca và không được làm tụt điểm.

| Việc | Mã nguồn | Số ca | Chấm điểm |
|---|---|---|---|
| Sơ duyệt (triage) | `src/ai/triager.ts` | 25 | loại đúng = 1; ưu tiên đúng = 1, lệch một bậc = 0,5; đề xuất đúng = 1 khi ca có nêu; điểm ca = trung bình |
| Nghiệm thu AI | `src/ai/acceptCheck.ts` | 21 | kết luận chung (do mã tính từ các dòng, như production) đúng = 1 |
| Chấm tín hiệu (signals.judge) | `src/ai/signalJudge.ts` | 20 | đúng tập dự án có vấn đề và đúng mức = 1; đúng dự án nhưng sai mức = 0,5; bỏ sót hoặc báo nhầm = 0 |
| Chẩn đoán sức khoẻ (kiểm tra nhanh) | `src/ai/healthCheck.ts` | 20 | kết luận ok/watch/problem đúng = 1; độ khớp cờ escalate báo riêng |

Điểm tác vụ = trung bình điểm ca × 100.

## Nguồn ca và ẩn danh

- Sơ duyệt: 25 yêu cầu thật (RT-0031 … RT-0437). Tên khách sạn và khách hàng được thay bằng "Khách sạn A", "khách hàng B".
  Ca không có tên người, số điện thoại hay email.
- Nghiệm thu: 21 bàn giao theo mẫu bàn giao thật của các yêu cầu trên, gồm 8 ca đạt, 7 ca thiếu bằng chứng và 6 ca chưa
  đạt. Ca chưa đạt là ca có kiểm thử lỗi, hoặc bằng chứng cho thấy một tiêu chí chưa xong.
- Tín hiệu: 20 kết quả công cụ theo mẫu cảnh báo thật (RT-0494 … RT-0547), gồm lỗi nhà cung cấp hoá đơn, migration hỏng,
  /health 503, không có sao lưu, agent 401 hoặc mất liên lạc, hàng đợi kẹt. Có thêm các ca bình thường, ca nghiệp vụ của
  khách (hoá đơn chờ ký) và ca cảnh báo đã tự hết: các ca này phải ra rỗng.
- Sức khoẻ: 20 ảnh chụp theo đúng định dạng `snapshotText`. Các ca problem lấy từ sự cố thật RT-0359, RT-0360, RT-0364,
  RT-0387 và RT-0392.
- `test/evalGolden.test.ts` kiểm tra ba điều:
  - mỗi tác vụ có ít nhất 20 ca và mã ca không trùng;
  - trong ca không có email hay số điện thoại;
  - prompt dựng ra đúng là prompt production.

## Cách chạy

```sh
pnpm eval:golden                                  # 4 tác vụ, Haiku, trung bình 3 lượt
pnpm eval:golden --task accept --runs 1           # một tác vụ, một lượt
pnpm eval:golden --model claude-sonnet-5-5        # model khác (so với mức nền của chính model đó)
pnpm eval:golden --write-baseline                 # ghi điểm vừa đo làm mức nền mới
```

- Khoá API lấy theo thứ tự: `ANTHROPIC_API_KEY_EVAL` (khoá dành cho đánh giá), `ANTHROPIC_API_KEY`, rồi tệp
  `deploy/secrets/ANTHROPIC_API_KEY` (đặt `ANTHROPIC_API_KEY_FILE` để trỏ tệp khác). Script không bao giờ in khoá.
- Phiên cloud (RT-0587): kit của dự án request-tracking đã có khoá trong gói bí mật (`SECRETS_BUNDLE_TGZ_B64`, đường dẫn
  `repo/deploy/secrets/ANTHROPIC_API_KEY`). Lấy kit bằng `cloud_secrets` rồi khôi phục theo `SECRETS_BUNDLE_LAYOUT`
  (giải nén `repo/.` vào checkout). Tệp nằm trong `deploy/secrets/` đã gitignore. Sau đó `pnpm eval:golden` chạy như trên
  iMac. Không in khoá, không ghi nó vào chỗ khác.
- Script in điểm từng tác vụ, các ca chưa đạt kèm lý do, chi phí từng tác vụ và tổng chi phí (USD và VND theo tỷ giá dự
  phòng của bảng chi phí).
- Kết quả thô nằm ở `eval/results/`, thư mục này không đưa vào git.
- Script trả mã 1 khi có tác vụ thấp hơn mức nền quá một ca (100 / số ca). Model không tất định nên mỗi lượt lệch được
  khoảng một ca; vì vậy mặc định lấy trung bình 3 lượt.
- Riêng vai nghiệm thu (RT-0588) dao động tới 5 ca giữa các lượt (76,2–95,2): lượt đủ điều kiện cho cổng (≥ 3 lượt)
  tự chạy nó 6 lượt. Độ lệch một lượt khoảng 7 điểm còn khoảng 3 điểm trên trung bình, dưới một ca (4,8); hai lần chạy
  (mỗi lần trung bình 6 lượt) ngày 2026-11-21 ra 88,9 và 86,5. `--runs 1` vẫn chạy đúng 1 lượt để thử nhanh.

## Cổng chặn khi deploy (RT-0521)

Thay đổi prompt, luật, lược đồ trả lời, định tuyến model, bộ chấm hay bộ ca của 4 việc trên không lên production được
nếu chưa có một lượt golden set đạt trên đúng các tệp đó.

- `scripts/golden-gate.mjs` băm sha256 mọi mô-đun lượt chạy golden nạp: các điểm vào (`src/eval/goldenRun.ts`,
  `src/ai/triager.ts`, `scripts/eval-golden.ts`, chính cổng) cùng mọi import giá trị của chúng (prompt, luật tuân thủ
  `src/compliance/*`, công cụ của `opsAgent.ts`, nhãn trong `src/shared.ts`, bộ chấm…; `--print` liệt kê), cộng bộ ca
  `eval/golden/*.json` và mức nền `eval/baseline.json`, rồi so với `eval/golden-pass.json`. Lệch là chặn
  (`pnpm golden:gate` trả mã 1).
- `pnpm eval:golden` (đủ 4 việc, model mặc định, trung bình ít nhất 3 lượt, không `--task`) chỉ ghi
  `eval/golden-pass.json` khi không việc nào thấp hơn mức nền quá một ca; tụt điểm hoặc thiếu mức nền thì không ghi.
  `--write-baseline` chỉ ghi mức nền, không ghi lượt đạt: cần một lượt chạy sau đó giữ được mức nền mới. Commit tệp
  cùng thay đổi.
- Cổng chỉ nhận bản ghi `source: "run"` có đủ model, số lượt (≥ 3), điểm và mức nền, hoặc đúng điểm khởi đầu đã ghim
  (`ADOPTION_FINGERPRINT`); bản ghi tự viết tay không qua được.
- `pnpm run deploy` chạy cổng trước bộ test và dừng nếu bị chặn (không có cờ bỏ qua); `test/goldenGate.test.ts` cũng
  kiểm chính repo, nên bộ test đỏ ngay khi tệp được canh đổi mà chưa có lượt đạt.
- Điểm khởi đầu: bản ghi `source: "adoption"` (2026-11-21, master e203d26 cùng mã của cổng) nhận các prompt đang chạy
  production mà không có lượt chạy kèm (lúc đó phiên cloud chưa có khoá Anthropic). Lượt đạt đầu tiên (RT-0587, từ phiên cloud) đã thay nó bằng
  `source: "run"`.
- Không canh: các vai AI chưa có trong golden set (intake/chat, opsAgent, splitter, selfImprove…); thêm vai vào bộ ca
  thì thêm tệp của nó vào `GUARDED`.

## Điểm hiện tại (mức nền, 2026-11-21)

Haiku (`claude-haiku-5-5`), trung bình 3 lượt (nghiệm thu 6 lượt, RT-0588):

| Việc | Điểm | Các lượt | Chi phí lượt cho cổng |
|---|---|---|---|
| Sơ duyệt | 98,0 | 98 · 98 · 98 | 0,191 USD |
| Nghiệm thu | 87,7 (trung bình gộp 12 lượt của hai lần chạy 6 lượt: 88,9 và 86,5) | 81 · 95,2 · 90,5 · 90,5 · 85,7 · 90,5 · 85,7 · 76,2 · 95,2 · 90,5 · 81 · 90,5 | 0,137 USD |
| Chấm tín hiệu | 95,0 | 95 · 95 · 95 | 0,020 USD |
| Sức khoẻ | 96,7 | 95 · 100 · 95 | 0,022 USD |
| **Tổng** | | | **0,370 USD (≈ 9.800 đ)** |

Một lượt đủ 4 tác vụ tốn khoảng 0,10 USD (≈ 2.650 đ). Cờ escalate của kiểm tra sức khoẻ khớp 85,7–100%.

### Điều bộ ca cho thấy

- **Nghiệm thu khắt khe hơn quy tắc của chính nó.**
  - Quy tắc nói "nơi kiểm tra và điều đã thấy" là bằng chứng. Thế nhưng Haiku vẫn đòi ảnh hoặc kết quả truy vấn thô ở
    2–3/8 ca đạt mỗi lượt.
  - Sonnet (`claude-sonnet-5-5`, một lượt, 0,39 USD) chỉ đạt 57,1: cả 8 ca đạt đều bị chấm thiếu bằng chứng.
  - Điều này khớp với số liệu thật: 68/89 lượt nghiệm thu ra "thiếu bằng chứng", chỉ 2 lượt "đạt".
  - Cần chỉnh prompt nghiệm thu, rồi dùng bộ ca này đo xem có cải thiện không.
- **Sơ duyệt:** ca t05 (hỏi giao diện đã "đạt giải thưởng" chưa) bị xếp là câu hỏi thay vì yêu cầu giao diện.
- **Tín hiệu:** ca s08 (240 lượt POLL_STATUS "invoice not published yet" kéo dài 3 ngày) bị bỏ sót. Model coi đây là
  việc chờ phát hành của khách, trong khi đó là hàng đợi kẹt.
- **Sức khoẻ:** ca h01 hoặc h02 (không có phát hiện nào) đôi khi bị chấm "watch".

## Thêm hoặc sửa ca

- Ca mới lấy từ dữ liệu thật đã ẩn danh. Ghi `source` (mã RT gốc kèm "(ẩn danh)", hoặc mô tả ca dựng).
- Trường `expect` liệt kê mọi đáp án mà một người duyệt cẩn thận chấp nhận.
- Đổi ca thì chạy lại `--write-baseline` trong cùng PR, và ghi lý do vào CHANGELOG.

## Chạy theo từng việc (RT-0722)

Cổng giữ thêm một dấu vân tay riêng cho mỗi việc (`triage`, `accept`, `signals`, `health`): module vào của việc đó và mọi thứ nó import, bộ ca, mức nền của việc đó và bộ chấm `src/eval/goldenRun.ts`. `pnpm eval:golden` chỉ chạy các việc đã đổi đầu vào (xem trước, không tốn tiền: `node scripts/golden-gate.mjs --stale`); các việc còn lại giữ điểm đã ghi. `--all` ép chạy cả bốn. Sửa chính script cổng, `eval-golden.ts` hay file chỉ một vai khác nạp không làm các việc còn lại phải chạy lại. Cổng vẫn từ chối nếu một việc không có lượt đạt hợp lệ khớp đầu vào hiện tại.

### Chế độ tiết kiệm (lean, từ 2026-11-22)

Trong giai đoạn nâng cấp RT, `MIN_RUNS = 1` trong `scripts/golden-gate.mjs`: mỗi việc chạy một lượt (accept cũng một lượt, không còn 6). Mức nền vẫn áp dụng nên tụt thật vẫn bị chặn; một lượt nhiễu hơn nên ca sát ngưỡng thì chạy lại chứ không bỏ qua. Khi dự án ổn, đặt `MIN_RUNS = 3`: mọi bản ghi lean hết hợp lệ và `pnpm eval:golden --all` đo lại theo chuẩn đầy đủ.

Ngưỡng nới trong lean: một việc được thấp hơn mức nền tới 10 điểm (accept 20 điểm) trước khi lượt chạy bị tính là tụt (`LEAN_SLACK` trong `scripts/eval-golden.ts`, chỉ áp dụng khi `MIN_RUNS < 3`). `eval/baseline.json` giữ nguyên: sửa nó làm mọi dấu vân tay đổi và buộc chạy lại cả bốn việc, và đó là chuẩn để quay về.
