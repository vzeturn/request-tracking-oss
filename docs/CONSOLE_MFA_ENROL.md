# Đăng ký xác thực 2 lớp cho console Acme

Mỗi máy chỉ phải đăng ký một lần; mỗi phiên đăng nhập sau đó kéo dài 30 ngày (720 giờ). Quyết định thiết kế: ADR 0040.

## Các bước

1. Mở đường dẫn console được gửi cho bạn (hoặc https://wnz0pp.0lou00l0r00000ss.0om).
2. Nhập e-mail của bạn, bấm tiếp tục.
3. Mở hộp thư, lấy mã 6 số Cloudflare vừa gửi và nhập vào.
4. Ở màn hình "Add MFA device", chọn một trong hai cách:
   - Máy có Touch ID hoặc Windows Hello (khuyên dùng): chọn "Biometrics" rồi xác nhận bằng vân tay hoặc khuôn mặt.
   - Máy không có sinh trắc học và không có khoá bảo mật: chọn "Authenticator application".
     1. Cài Google Authenticator hoặc Microsoft Authenticator trên điện thoại.
     2. Trong ứng dụng, bấm thêm tài khoản và quét mã QR trên màn hình.
     3. Nhập mã 6 số đang hiện trong ứng dụng vào ô trên màn hình, bấm xác nhận.
5. Vào được console là xong. Phiên đăng nhập trên máy này kéo dài 30 ngày; hết hạn thì nhập lại mã e-mail rồi xác nhận bằng
   Touch ID/Windows Hello hoặc mã 6 số trong ứng dụng đã đăng ký (không phải thêm thiết bị mới).

## Mất máy hoặc mất điện thoại

- Nhờ quản trị viên tổ chức vào Thư viện, mở thẻ người dùng của bạn và bấm "Cắt phiên": mọi máy của bạn phải nhập lại mã e-mail.
- Quản trị viên gỡ ứng dụng xác thực (hoặc khoá Touch ID) cũ trong Cloudflare Zero Trust, rồi bạn đăng ký lại từ bước 1.
