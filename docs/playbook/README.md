# Bộ mẫu PLAYBOOK

Bộ mẫu đi kèm [`../PLAYBOOK.md`](../PLAYBOOK.md) (RT-0526). Dùng để đưa một dự án khác lên cùng cách làm với Request
Tracking: chép các tệp dưới đây vào `docs/` của dự án đó, thay mọi chỗ `«…»` bằng giá trị của dự án, xoá các dòng hướng
dẫn in nghiêng.

| Tệp | Chép thành | Điền gì |
|---|---|---|
| [`autonomy-levels.md`](autonomy-levels.md) | `docs/AUTONOMY_LEVEL.md` | số đo 4 tuần, mức đạt, việc chặn mức kế tiếp |
| [`golden-set-template.md`](golden-set-template.md) | `docs/AI_GOLDEN_SET.md` + `eval/golden/<vai>.json` | các vai AI tự quyết, ca thật đã ẩn danh, mức nền |
| [`evidence-bundle-template.md`](evidence-bundle-template.md) | mẫu bàn giao của dự án | bằng chứng theo từng tiêu chí, trường của gói ký số |
| [`session-permissions-policy.md`](session-permissions-policy.md) | `docs/AI_SESSION_POLICY.md` | thẻ, kit khoá, việc cần xác nhận một chạm, dừng khẩn |

## Thứ tự áp dụng

Thứ tự đi theo phụ thuộc. Mỗi bước có điều kiện xong đo được.

1. **Số đo.** Có 6 chỉ số của [`../METRICS.md`](../METRICS.md), tính được theo tuần ISO từ dữ liệu của dự án:
   MTTR, làm lại, thời gian chờ theo bên, lead time, chi phí AI mỗi yêu cầu, tỷ lệ AI tự nghiệm thu.
   *Xong khi:* chạy lại được câu SQL của một tuần và ra đúng số trên bảng.
2. **Chấm mức lần đầu.** Điền `autonomy-levels.md` với 4 tuần gần nhất.
   *Xong khi:* có mức hiện tại và danh sách tiêu chí chặn mức kế tiếp.
3. **Quyền phiên AI.** Điền `session-permissions-policy.md` và bật đủ các mục "bắt buộc".
   *Xong khi:* một phiên thử đọc kit của dự án khác bị từ chối, và một lời gọi ghi kit dừng lại chờ xác nhận.
4. **Golden set.** Dựng bộ ca cho mỗi vai AI tự quyết, tối thiểu 20 ca mỗi vai, rồi ghi mức nền.
   *Xong khi:* lệnh chạy bộ ca trả mã lỗi khi điểm tụt quá một ca.
5. **Gói bằng chứng.** Áp mẫu bàn giao và ký số cho bàn giao, rồi cho deploy.
   *Xong khi:* trang kiểm tra báo chữ ký hợp lệ cho một bàn giao thật.
6. **Chấm lại hằng tuần.** Chỉ nâng mức khi mọi tiêu chí đạt; tụt hai tuần liền thì hạ mức.

## Quy tắc khi điền

- Không chép bí mật (khoá, token, mật khẩu, chuỗi kết nối) vào bất kỳ tệp nào. Chỉ ghi **tên** khoá và nơi cất.
- Không chép dữ liệu khách: tên người, email, số điện thoại, mã đặt phòng, số tiền của một khách cụ thể. Số liệu đưa vào
  chỉ là số đếm và tỷ lệ.
- Mỗi số ghi kèm nguồn (bảng/công cụ, ngày đo) để người sau đo lại được.
