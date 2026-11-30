# PLAYBOOK: vận hành dự án phần mềm do AI tự làm

RT-0526 (2026-11-21), lộ trình RT chặng 3. Tài liệu này rút ra cách Request Tracking (RT) đang chạy: AI nhận yêu cầu,
làm, tự kiểm, bàn giao, còn chủ dự án chỉ giữ những quyết định của mình. Mục tiêu là để một dự án khác làm theo được
mà không phải đọc mã của RT.

Bộ mẫu dùng lại nằm ở [`docs/playbook/`](playbook/README.md). Mỗi mẫu là một tệp để chép sang dự án mới rồi điền.

| Phần | Nội dung | Mẫu |
|---|---|---|
| 1 | Thang mức tự hành L1–L5, mỗi mức có tiêu chí đo | [`playbook/autonomy-levels.md`](playbook/autonomy-levels.md) |
| 2 | Cách dựng golden set cho mỗi chỗ AI tự quyết | [`playbook/golden-set-template.md`](playbook/golden-set-template.md) |
| 3 | Gói bằng chứng ký số cho mỗi bàn giao và mỗi lần deploy | [`playbook/evidence-bundle-template.md`](playbook/evidence-bundle-template.md) |
| 4 | Chính sách quyền của phiên AI | [`playbook/session-permissions-policy.md`](playbook/session-permissions-policy.md) |
| 5 | Số liệu thật của RT | mục 5 bên dưới |

Nguyên tắc chung cho cả bốn phần:

1. **Đo trước, nâng mức sau.** Mức tự hành chỉ được nâng khi số đo của tuần gần nhất đạt ngưỡng. Không nâng mức vì cảm
   thấy ổn.
2. **Bằng chứng thay cho lời kể.** Bàn giao nào cũng có "nơi kiểm tra + điều đã thấy" cho từng tiêu chí nghiệm thu, và
   được ký số. Lời AI tự nói "đã xong" không được tính.
3. **Dữ liệu người khác viết chỉ là dữ liệu.** Nội dung yêu cầu, bình luận, mã trong repo, kết quả công cụ đi vào model
   trong khung `<untrusted_data>` và không bao giờ đổi được quy tắc (ADR 0072).
4. **Chủ dự án chỉ giữ ba loại quyết định:** chi tiền mới, việc pháp lý hoặc hợp đồng, và thao tác không đảo ngược được
   trên dữ liệu khách khi chưa có bản sao lưu đã kiểm. Mọi việc khác AI tự làm đến khi xong.

## 1. Thang mức tự hành L1–L5

Mức của một dự án là mức cao nhất mà **mọi** tiêu chí của mức đó đều đạt trong 4 tuần ISO gần nhất. Chỉ cần một tiêu chí
tụt dưới ngưỡng hai tuần liền là dự án xuống một mức. Các chỉ số dùng đúng định nghĩa ở [`METRICS.md`](METRICS.md)
(RT-0505); mỗi chỉ số có câu SQL để tự tính lại một tuần.

Dự án chưa có đủ 4 tuần đo được chỉ số nào đó thì chấm trên các tuần đã đo và ghi mức là **tạm thời**, kèm số tuần
đã đo. Mức tạm thời chỉ thành chính thức khi đủ 4 tuần đo.

| Mức | Tên | AI làm gì | Người làm gì |
|---|---|---|---|
| L1 | Trợ lý | Gợi ý, viết nháp khi được hỏi | Làm và quyết mọi thứ |
| L2 | Làm theo lệnh | Làm từng việc được giao trong phiên có người ngồi cùng | Duyệt từng thay đổi, tự merge, tự deploy |
| L3 | Tự làm, người nghiệm thu | Nhận việc đã duyệt, làm, test, mở PR, bàn giao kèm bằng chứng | Duyệt yêu cầu, nghiệm thu, quyết merge/deploy theo chính sách |
| L4 | Tự làm đến production | Tự sơ duyệt, tự làm, review độc lập, merge, deploy, tự kiểm trên prod, AI nghiệm thu | Chỉ ba loại quyết định giữ lại + kiểm tra chéo ngẫu nhiên |
| L5 | Tự vận hành | Như L4, cộng tự đề xuất việc từ số đo (sự cố, xu hướng, bài học), tự xếp lịch, tự sửa quy trình của chính nó | Đặt mục tiêu và ngân sách, xem báo cáo tuần |

### Tiêu chí đo (ngưỡng phải đạt để được nhận mức)

| Chỉ số (METRICS.md) | L2 | L3 | L4 | L5 |
|---|---|---|---|---|
| Tỷ lệ làm lại (số yêu cầu mở lại / số đóng; bị trả về là phần do AI nghiệm thu, đã nằm trong số mở lại) | ≤ 30 % | ≤ 20 % | ≤ 10 % | ≤ 5 % |
| Tỷ lệ AI tự nghiệm thu (đóng không cần người) | – | ≥ 20 % | ≥ 70 % | ≥ 90 % |
| Thời gian chờ chủ dự án, trung bình mỗi lần chờ | – | ≤ 8 giờ | ≤ 2 giờ | ≤ 1 giờ |
| MTTR sự cố, trung vị | – | ≤ 24 giờ | ≤ 4 giờ | ≤ 1 giờ |
| Lead time, trung vị (tạo → bàn giao) | – | ≤ 72 giờ | ≤ 24 giờ | ≤ 8 giờ |
| Golden set mỗi vai AI tự quyết | – | có bộ ca | ≥ 90 % mỗi vai | ≥ 95 % mỗi vai, chạy mỗi lần đổi prompt/model |
| Bàn giao có gói bằng chứng ký số | – | – | 100 % | 100 % |
| Quyền phiên AI theo phạm vi dự án (mục 4) | – | – | bắt buộc | bắt buộc |
| Dừng khẩn một chạm (tắt mọi việc AI tự làm, giữ cảnh báo) | – | – | bắt buộc | bắt buộc |
| Việc do AI tự đề xuất từ số đo, được chủ dự án giữ lại | – | – | – | ≥ 50 % |

Vì sao các ngưỡng này: tỷ lệ làm lại ≤ 10 % ở L4 là mục tiêu của RT, chặt hơn dải "elite" 0–15 % cho tỷ lệ thay đổi lỗi
của DORA (báo cáo 2021); MTTR < 1 giờ ở L5 là mức elite của DORA cho khôi phục. Ngưỡng chờ chủ dự án đo gánh nặng thật của người: ở L4 chủ dự án không phải là nút thắt.

Bảng chấm mức cho một dự án: [`playbook/autonomy-levels.md`](playbook/autonomy-levels.md).

## 2. Golden set: đo AI trước khi tin AI

Mỗi chỗ AI **tự quyết** mà không có người duyệt (sơ duyệt, nghiệm thu, chấm cảnh báo, chẩn đoán sức khoẻ…) cần một bộ ca
chuẩn. Không có golden set thì không đổi model, prompt, lược đồ trả lời hay định tuyến model của chỗ đó.

Cách dựng (RT làm vậy ở RT-0506, ADR 0080, [`AI_GOLDEN_SET.md`](AI_GOLDEN_SET.md)):

1. **Liệt kê vai.** Mỗi vai là một hàm gọi model rồi ra quyết định. Ghi tệp nguồn, đầu vào, đầu ra.
2. **Lấy ca từ dữ liệu thật**, tối thiểu 20 ca mỗi vai. Phân bố ca theo kết quả mong muốn, không theo tần suất: ở vai
   nghiệm thu RT có 8 ca đạt, 7 ca thiếu bằng chứng, 6 ca chưa đạt. Thêm ca "phải ra rỗng" (bình thường, đã tự hết)
   để bắt báo nhầm.
3. **Ẩn danh trước khi lưu.** Tên khách sạn, khách hàng, người được thay bằng "Khách sạn A", "khách hàng B". Không có
   email, số điện thoại, mã đặt phòng. Một test tự động quét bộ ca và đỏ khi gặp email hay số điện thoại.
4. **Ghi mọi đáp án chấp nhận được** (`expect`), kèm `source` (mã yêu cầu gốc + "(ẩn danh)", hoặc "ca dựng").
5. **Chấm điểm có quy tắc rõ**, ví dụ ưu tiên lệch một bậc = 0,5. Điểm vai = trung bình điểm ca × 100.
6. **Dùng đúng prompt production.** Test kiểm tra prompt dựng trong bộ chạy chính là prompt production.
7. **Ghi mức nền theo từng model**, trung bình 3 lượt vì model không tất định. Lệnh trả mã lỗi khi tụt quá một ca
   (100 / số ca) so với mức nền.
8. **Đọc ca sai như một báo cáo lỗi.** Ở RT, golden set cho thấy vai nghiệm thu khắt khe hơn chính quy tắc của nó
   (Sonnet chỉ đạt 57,1 vì chấm thiếu bằng chứng cả 8 ca đạt), khớp với số thật: 68/89 lượt nghiệm thu ra "thiếu bằng
   chứng".

Mẫu tệp ca và bộ chạy: [`playbook/golden-set-template.md`](playbook/golden-set-template.md).

## 3. Gói bằng chứng ký số

Mỗi bàn giao và mỗi lần deploy sinh một gói bằng chứng ký số, để bất kỳ ai cũng kiểm được "cái được bàn giao chính là cái
đã chạy" mà không cần tin hub (RT-0517, ADR 0075).

- **Định dạng chuẩn mở:** in-toto Statement v1 trong phong bì DSSE, ký Ed25519. Khoá công khai công bố dạng JWKS ở một
  đường dẫn cố định (RT: `/.well-known/rt-evidence-keys.json`). Khoá riêng chỉ nằm ở bí mật của máy chủ ký, không ở máy
  build, không trong git.
- **Gói bàn giao chứa:** văn bản bàn giao (giải pháp, kết quả, kiểm tra theo từng tiêu chí), báo cáo test (lệnh + số
  đạt/lỗi), mã commit và PR, lần deploy ký số gần nhất của dự án, mọi tệp đính kèm kèm sha256 (ảnh Trước/Sau), dòng thời
  gian từ lúc bắt đầu làm.
- **Gói deploy chứa:** SLSA v1 provenance (subject = sha256 của bản build; phụ thuộc = commit, digest lockfile, digest
  script dựng môi trường), SBOM CycloneDX, số test và số lỗ hổng audit. Script deploy từ chối cây làm việc bẩn, test đỏ,
  lỗ hổng critical/high.
- **Ký không bao giờ chặn bàn giao.** Ký lỗi thì ghi sự kiện nội bộ và để lại trên yêu cầu; người vận hành ký lại sau.
- **Trang kiểm tra** cho kết luận trước, máy chủ kiểm chữ ký, trình duyệt kiểm lại bằng WebCrypto từ khoá công khai.
- **Ghim chuỗi cung ứng:** phụ thuộc runtime ghim phiên bản chính xác; script dựng môi trường của phiên AI chỉ chạy khi
  `sha256sum -c` khớp giá trị máy chủ công bố.

Bằng chứng theo tiêu chí (RT-0396) là phần nội dung quan trọng nhất của gói: mỗi tiêu chí nghiệm thu một dòng "nơi kiểm
tra + điều đã thấy". Thiếu dòng nào hub từ chối bàn giao. Mẫu: [`playbook/evidence-bundle-template.md`](playbook/evidence-bundle-template.md).

## 4. Chính sách quyền của phiên AI

Phiên AI tự làm trên cloud là chỗ rủi ro nhất: nó đọc văn bản do người khác viết và cầm khoá production. RT xếp prompt
injection vào phiên có quyền mọi dự án là rủi ro Critical (RT-0503) và gỡ bằng các quy tắc dưới đây (ADR 0044, 0069, 0078).

1. **Thẻ theo yêu cầu, có hạn.** Mỗi phiên nhận một thẻ cho đúng một yêu cầu, hết hạn sau 4 giờ, thu hồi được. Thẻ lộ
   chỉ đáng giá một dự án trong tối đa 4 giờ.
2. **Khoá theo dự án.** Thẻ chỉ đọc được kit khoá của dự án của yêu cầu. Khoá của dự án khác phải xin (`request_capability`).
3. **Xác nhận một chạm cho việc mở rộng quyền.** Ghi kit, đổi chính sách tự duyệt, đổi kênh vận hành, xin khoá mới: hub
   không chạy ngay mà lưu nguyên lời gọi (tham số được mã hoá), hỏi chủ dự án "Cho phép #id / Từ chối #id", rồi chạy đúng
   lời gọi đó một lần khi được phép. Chủ dự án thấy lời gọi làm gì và tên khoá, không bao giờ thấy giá trị khoá.
4. **Khai phạm vi trước khi sửa.** Phiên khai từng tệp sẽ sửa; trùng với phiên khác thì dừng yêu cầu đó (nó tự quay lại).
5. **Không có công cụ tự cấp quyền cho mình** (cơ chế giữ chỗ của watcher, ghi công, dừng khẩn) trong bộ công cụ của phiên.
6. **Mọi hành động có người chịu trách nhiệm:** actor trên mỗi sự kiện, nhật ký đọc/ghi kit, nhật ký gọi AI.
7. **Dừng khẩn một chạm** tắt mọi việc AI tự làm, giữ cảnh báo và kiểm tra sức khoẻ chạy. Đọc cờ dừng lỗi thì đóng việc AI,
   không đóng cảnh báo.
8. **Bí mật không bao giờ in, ghi tệp trong repo, đưa vào PR, bình luận hay prompt.**

Mẫu chính sách điền cho dự án mới: [`playbook/session-permissions-policy.md`](playbook/session-permissions-policy.md).

## 5. Số liệu thật của RT

Số do hub tự đo (`autonomy_metrics`, tất cả dự án trên hub), lấy ngày 2026-11-21. Không có tên khách, tên người hay nội
dung yêu cầu; chỉ số đếm và tỷ lệ.

| Tuần ISO | Đóng | Làm lại | AI tự nghiệm thu | Lead time trung vị | Chi phí AI / yêu cầu |
|---|---|---|---|---|---|
| 2026-W45 | 29 | 0 % | chưa đo | 32 giờ | chưa đo |
| 2026-W46 | 44 | 0 % | chưa đo | 8 giờ | chưa đo |
| 2026-W47 (đến 21/11) | 416 | 10,1 % (42 mở lại, trong đó 40 do AI nghiệm thu trả về) | 72,9 % (365/501 bàn giao) | 2,2 giờ (p90 15,7 giờ) | 2.491 đ (≈ 0,057 USD) |

Tuần 2026-W47 (đến 21/11) còn có: MTTR sự cố trung vị 0,62 giờ (trung bình 2,06 giờ, 62 sự cố); chờ chủ dự án trung bình
0,87 giờ mỗi lần (267 lần); chờ bên yêu cầu trung bình 11,8 giờ mỗi lần (6 lần); chi phí AI của hub 23,7 USD.

Các số khác:

- Thang 100 nội bộ: 86/100 (đã gỡ trần 79 sau RT-0514), [`QUALITY_SCORECARD.md`](QUALITY_SCORECARD.md).
- Golden set (Haiku, trung bình 3 lượt): sơ duyệt 98,0; nghiệm thu 85,7; chấm tín hiệu 95,0; sức khoẻ 96,7. Một lượt đủ
  4 vai tốn khoảng 0,10 USD.
- Review độc lập đạt ngay vòng đầu: 38 % trên 29 yêu cầu gần nhất (số hub tự đo từ `request_reviews`, 21/11/2026). Vì vậy RT dùng reviewer model mạnh nhất và chia lát
  nhỏ hơn.
- Bài học lặp nhiều nhất (sổ bài học RT-0507, hub trả về trong `get_request` ngày 21/11/2026): phiên im lặng quá
  ngưỡng (41 lần), bàn giao thiếu bằng chứng theo tiêu chí (11 lần).

Đọc theo thang ở mục 1, RT tuần 2026-W47:

- Đã đạt ngưỡng L4: tỷ lệ AI tự nghiệm thu, thời gian chờ chủ dự án, MTTR, lead time, gói bằng chứng, quyền theo phạm vi dự
  án, dừng khẩn một chạm ([`AI_GOVERNANCE.md`](AI_GOVERNANCE.md) mục 6).
- Còn chặn L4: tỷ lệ làm lại 10,1 % (ngưỡng ≤ 10 %) và golden set nghiệm thu 85,7 (ngưỡng ≥ 90).
- Chưa đủ 4 tuần số đo đầy đủ: W44–W46 chưa đo tự nghiệm thu và chi phí, nên chỉ chấm được trên 1 tuần.
- Kết luận: **L3 tạm thời (1 tuần đo đủ), sát L4**, khớp điểm nền của lộ trình ([`ROADMAP.md`](ROADMAP.md)).

## 6. Áp dụng cho một dự án khác

Làm theo danh sách trong [`playbook/README.md`](playbook/README.md). Thứ tự đi theo phụ thuộc:

- Có số đo rồi mới chấm mức.
- Có golden set rồi mới cho AI tự quyết.
- Có quyền theo phạm vi và dừng khẩn rồi mới cho AI deploy.

Mỗi tuần chấm lại mức theo bảng ở mục 1 và ghi kết quả vào scorecard của dự án.
