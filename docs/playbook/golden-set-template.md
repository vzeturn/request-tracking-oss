# Golden set của «tên dự án»

*Mẫu từ `docs/playbook/golden-set-template.md` của Request Tracking (RT-0526). Cách làm gốc: RT `docs/AI_GOLDEN_SET.md`,
ADR 0080. Chép thành `docs/AI_GOLDEN_SET.md`. Mỗi vai lưu ca ở `eval/golden/<vai>.json`.*

## Vai AI tự quyết

*Một dòng cho mỗi chỗ code gọi model rồi dùng kết quả để quyết định mà không có người duyệt.*

| Vai | Tệp nguồn | Đầu vào | Quyết định | Số ca | Cách chấm |
|---|---|---|---|---|---|
| «vd: sơ duyệt» | «src/ai/triager.ts» | «nội dung yêu cầu» | «loại, ưu tiên, đề xuất» | «≥ 20» | «loại đúng = 1; ưu tiên lệch một bậc = 0,5» |

Điểm vai = trung bình điểm ca × 100. Ngưỡng theo mức tự hành: ≥ 90 mỗi vai ở L4, ≥ 95 ở L5.

## Tệp ca `eval/golden/<vai>.json`

```json
{
  "task": "«vai»",
  "about": "«một câu: vai này quyết định gì»",
  "cases": [
    {
      "id": "«x01»",
      "source": "«RT-xxxx (ẩn danh)» hoặc «ca dựng: lý do»",
      "input": { "«trường đầu vào như production»": "«giá trị đã ẩn danh»" },
      "expect": { "«trường quyết định»": ["«mọi đáp án một người duyệt cẩn thận chấp nhận»"] },
      "note": "«vì sao ca này khó, hoặc lỗi thật nó bắt»"
    }
  ]
}
```

## Phân bố ca

*Chia theo kết quả mong muốn, không theo tần suất thật. Phải có ca "phải ra rỗng" để bắt báo nhầm.*

| Vai | Ca đạt / bình thường | Ca lỗi rõ | Ca biên | Ca phải ra rỗng |
|---|---|---|---|---|
| | | | | |

## Ẩn danh (bắt buộc trước khi commit)

- Tên tổ chức, công ty, người → nhãn trung tính, ví dụ "Khách sạn A", "khách hàng B", "nhân viên C".
- Bỏ email, số điện thoại, mã giao dịch hay đặt chỗ «tuỳ ngành», số giấy tờ, địa chỉ, số tiền của một khách cụ thể.
- Test tự động quét mọi tệp ca, đỏ khi gặp email hay số điện thoại (RT: `test/evalGolden.test.ts`).
- Mỗi tệp ca có ít nhất 20 ca, mã ca không trùng.

## Bộ chạy

- Dựng prompt bằng **đúng hàm production**. Một test kiểm tra prompt của bộ chạy trùng prompt production.
- Mặc định trung bình 3 lượt (model không tất định). Cho chọn vai, số lượt, model.
- In điểm từng vai, các ca sai kèm lý do, chi phí từng vai.
- Kết quả thô ghi ra thư mục ngoài git.
- Trả mã 1 khi một vai thấp hơn mức nền quá một ca (100 / số ca).
- Đổi ca thì ghi lại mức nền trong cùng PR và nêu lý do trong CHANGELOG.

Lệnh: «vd: `pnpm eval:golden`, `--task <vai> --runs 1`, `--model <id>`, `--write-baseline`»

## Mức nền

| Model | Vai | Điểm | Các lượt | Chi phí 3 lượt | Ngày |
|---|---|---|---|---|---|
| | | | | | |

## Điều bộ ca cho thấy

*Ghi ca sai như báo cáo lỗi: ca nào, model nghĩ gì, nên sửa prompt hay sửa ca. RT ví dụ: vai nghiệm thu khắt khe hơn chính
quy tắc của nó (Sonnet 57,1 vì chấm thiếu bằng chứng cả 8 ca đạt), khớp số thật 68/89 lượt "thiếu bằng chứng".*

## Khi nào phải chạy

- Đổi model, prompt, lược đồ trả lời hay định tuyến model của một vai: chạy bộ ca của vai đó trước khi merge. Không được
  tụt điểm.
- Hằng tuần theo lịch, để bắt nhà cung cấp đổi hành vi model.
