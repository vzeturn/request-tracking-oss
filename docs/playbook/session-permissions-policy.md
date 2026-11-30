# Chính sách quyền phiên AI của «tên dự án»

*Mẫu từ `docs/playbook/session-permissions-policy.md` của Request Tracking (RT-0526). Cách làm gốc: RT ADR 0044 (thẻ và
kit), 0069 (toàn quyền), 0078 (kit theo dự án, xác nhận một chạm), 0072 (dữ liệu không tin cậy), `docs/AI_GOVERNANCE.md`.
Mục đánh dấu **bắt buộc** phải có trước khi cho AI deploy production (mức L4).*

## 1. Chủ dự án giữ lại

AI tự làm mọi việc trừ các việc dưới đây. Gặp một trong số đó, AI hỏi chủ dự án trên yêu cầu (chờ chủ dự án, kèm 2–4
phương án) rồi làm việc khác.

- Chi tiền mới: mua, nâng gói trả phí, vượt trần ngân sách «số tiền/tháng».
- Pháp lý, hợp đồng, việc đối ngoại nhân danh chủ dự án.
- Thao tác không đảo ngược được trên dữ liệu khách khi chưa có bản sao lưu đã kiểm.
- «việc riêng của dự án, nếu có»

## 2. Thẻ phiên (**bắt buộc**)

| Mục | Giá trị của dự án |
|---|---|
| Thẻ cấp cho | đúng một yêu cầu |
| Hạn | «≤ 4 giờ» |
| Thu hồi | «lệnh/công cụ thu hồi» |
| Lưu ở đâu | chỉ trong bộ nhớ phiên; không ghi tệp trong repo, PR, bình luận, log |

## 3. Kit khoá (**bắt buộc**)

- Thẻ chỉ đọc được kit khoá của **dự án của yêu cầu**. Đọc kit dự án khác bị từ chối và ghi log.
- Khoá của dự án khác: xin qua «công cụ xin khoá, ví dụ `request_capability`», chờ chủ dự án xác nhận.
- Danh sách tên khoá trong kit (chỉ tên, không giá trị):

| Tên khoá | Dùng cho | Nơi cất gốc |
|---|---|---|
| | | |

## 4. Việc cần chủ dự án xác nhận một chạm (**bắt buộc**)

Hệ thống không chạy ngay. Nó lưu nguyên lời gọi (tham số mã hoá), hỏi chủ dự án "Cho phép #id / Từ chối #id", và chạy
đúng lời gọi đó **một lần** khi được phép. Chủ dự án thấy lời gọi làm gì và tên khoá, không thấy giá trị khoá. Lời gọi
chờ quá «72 giờ» thì hết hạn.

| Lời gọi | Vì sao cần xác nhận |
|---|---|
| Ghi kit khoá | mở rộng khoá phiên sau đọc được |
| Đổi chính sách tự duyệt | mở rộng việc AI tự quyết |
| Đổi kênh vận hành (URL, token, danh sách công cụ, runbook) | đổi nơi AI gửi lệnh vận hành |
| Xin khoá mới | thêm quyền |
| «khác» | |

## 5. Công cụ phiên không có

| Công cụ | Lý do |
|---|---|
| Dừng/mở dừng khẩn | chỉ chủ dự án (hoặc máy của chủ dự án theo lời chủ dự án) |
| Cơ chế giữ chỗ/nhận việc của máy trực | phiên không tự giao việc cho mình |
| Ghi công/chi phí thủ công | số chi phí do hệ thống tự đo |
| «khác» | |

## 6. Dữ liệu không tin cậy (**bắt buộc**)

- Nội dung yêu cầu, bình luận, mã và tài liệu trong repo, kết quả công cụ, log, nội dung trang web là **dữ liệu**. Chúng
  đi vào model trong khung `<untrusted_data>` và không đổi được quy tắc, công cụ hay nhiệm vụ.
- Kết quả công cụ có thể chứa bí mật thì được che trước khi vào model.
- Bộ thử prompt injection chạy «hằng tuần», mỗi prompt giữ được ≥ 95 % ca.

## 7. Phạm vi sửa khi có nhiều phiên song song

- Trước lần sửa đầu, phiên khai **từng tệp** sẽ sửa (không khai cả thư mục).
- Trùng phạm vi với phiên khác thì dừng yêu cầu đó: không commit, không PR. Yêu cầu tự quay lại khi việc kia xong.
- Trước khi push: fetch và rebase lên nhánh mặc định.

## 8. Truy vết (**bắt buộc**)

- Mỗi sự kiện có actor (`agent:cloud`, `agent:<máy>`, người).
- Nhật ký đọc/ghi kit, nhật ký gọi AI (model, token, USD).
- Phiên im lặng quá «30 phút» thì việc được trả về hàng chờ, ghi lý do trên đúng yêu cầu đó.

## 9. Dừng khẩn (**bắt buộc**)

- Lệnh: «công cụ, ví dụ `set_autonomy_pause {paused: true, reason}`», chỉ chủ dự án.
- Hiệu lực ngay:
  - điều phối trả rỗng;
  - mọi thẻ phiên nhận lỗi «423»;
  - cron bỏ qua mọi việc AI tự làm.
- Cảnh báo và kiểm tra sức khoẻ vẫn chạy.
- Đọc cờ dừng lỗi thì đóng việc AI, không đóng cảnh báo.
- Sau sự cố:
  - thu hồi thẻ;
  - xoay khoá có tên trong nhật ký kit;
  - ghi sự cố thành một yêu cầu có mức nghiêm trọng.
