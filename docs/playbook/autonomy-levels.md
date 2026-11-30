# Mức tự hành của «tên dự án»

*Mẫu từ `docs/playbook/autonomy-levels.md` của Request Tracking (RT-0526). Định nghĩa mức và ngưỡng: PLAYBOOK mục 1.
Chấm lại mỗi tuần ISO (thứ Hai 00:00 giờ Việt Nam). Xoá các dòng in nghiêng khi điền xong.*

Ngày chấm: «YYYY-MM-DD» · Người chấm: «AI hoặc người» · Nguồn số: «bảng/công cụ, ví dụ `autonomy_metrics`»

## Kết quả

**Mức hiện tại: «L1–L5»** · Mức tuần trước: «…» · Tiêu chí chặn mức kế tiếp: «liệt kê, hoặc "không có"»

*Quy tắc: mức = mức cao nhất mà mọi tiêu chí đều đạt trong cả 4 tuần. Một tiêu chí tụt dưới ngưỡng hai tuần liền thì hạ
một mức. Chưa đủ 4 tuần đo thì chấm trên các tuần đã đo, ghi mức là "tạm thời" kèm số tuần đã đo.*

## Số đo 4 tuần gần nhất

| Chỉ số | Tuần «W-3» | Tuần «W-2» | Tuần «W-1» | Tuần «W» | Ngưỡng mức kế tiếp | Đạt? |
|---|---|---|---|---|---|---|
| Tỷ lệ làm lại (số mở lại / số đóng; bị trả về đã nằm trong số mở lại) | | | | | | |
| Tỷ lệ AI tự nghiệm thu | | | | | | |
| Chờ chủ dự án, trung bình mỗi lần (giờ) | | | | | | |
| MTTR sự cố, trung vị (giờ) | | | | | | |
| Lead time, trung vị (giờ) | | | | | | |
| Chi phí AI mỗi yêu cầu đóng («đơn vị tiền») | | | | | *(theo dõi, không có ngưỡng)* | – |

## Điều kiện không phải số đo

| Điều kiện | Có? | Bằng chứng (đường dẫn tài liệu, ADR, lần thử) |
|---|---|---|
| Golden set cho mọi vai AI tự quyết, điểm mỗi vai | | |
| Gói bằng chứng ký số cho mọi bàn giao | | |
| Thẻ phiên AI theo yêu cầu, có hạn, chỉ đọc kit của dự án | | |
| Xác nhận một chạm cho lời gọi mở rộng quyền | | |
| Dừng khẩn một chạm | | |
| (L5) Việc AI tự đề xuất từ số đo được giữ lại ≥ 50 % | | |

## Bảng ngưỡng (chép từ PLAYBOOK, đừng sửa ở đây)

| Chỉ số | L2 | L3 | L4 | L5 |
|---|---|---|---|---|
| Tỷ lệ làm lại | ≤ 30 % | ≤ 20 % | ≤ 10 % | ≤ 5 % |
| AI tự nghiệm thu | – | ≥ 20 % | ≥ 70 % | ≥ 90 % |
| Chờ chủ dự án / lần | – | ≤ 8 giờ | ≤ 2 giờ | ≤ 1 giờ |
| MTTR trung vị | – | ≤ 24 giờ | ≤ 4 giờ | ≤ 1 giờ |
| Lead time trung vị | – | ≤ 72 giờ | ≤ 24 giờ | ≤ 8 giờ |
| Golden set mỗi vai | – | có bộ ca | ≥ 90 % | ≥ 95 % |

## Việc để lên mức kế tiếp

| Tiêu chí chặn | Việc (mã yêu cầu) | Dự kiến xong |
|---|---|---|
| | | |

## Ví dụ đã điền: Request Tracking, tuần 2026-W47 (đến 21/11/2026)

*Xoá mục này khi chép sang dự án khác.*

- Làm lại 10,1 %: chặn L4 (ngưỡng ≤ 10 %).
- AI tự nghiệm thu 72,9 %: đạt L4.
- Chờ chủ dự án 0,87 giờ mỗi lần: đạt L4.
- MTTR trung vị 0,62 giờ: đạt L5.
- Lead time trung vị 2,2 giờ: đạt L5.
- Golden set nghiệm thu 85,7: chặn L4 (ngưỡng ≥ 90).
- Chưa đủ 4 tuần số đo đầy đủ (W44–W46 chưa đo tự nghiệm thu).
- Kết quả: **L3 tạm thời** (1 tuần đo đủ). Hai tiêu chí chặn L4: tỷ lệ làm lại và điểm golden set của vai nghiệm thu.
