# Lộ trình RT

Nguồn gốc: bản hợp nhất đánh giá chuẩn + dẫn đầu ngày 21/11/2026 (RT-0503, trang "Lộ trình RT"). Đây là dữ liệu gieo cho lộ trình sống trên hub; khi hub có bảng lộ trình, hub là nguồn sự thật và tệp này chỉ còn là lịch sử.

## Điểm nền (21/11/2026)

| Lăng kính | Hiện tại | Mục tiêu |
|---|---|---|
| Thang 100 nội bộ (docs/QUALITY_SCORECARD.md) | đo 82, hiển thị 79 (trần Critical) | ≈ 90 |
| Sẵn sàng tương lai (trung bình 8 trục) | 42 | 84 trong 12 tháng |
| Mức tự hành | L3 | L4 trong 90 ngày |
| Chi phí AI hub | ≈ $0,05/yêu cầu, $22/tuần | thêm ≤ $8/tuần |

8 trục tương lai: mục tiêu, tự học, chứng minh, sự kiện, dự báo, độc lập nhà cung cấp, liên thông, giá trị.
Khung chuẩn: thang 100, DORA, OWASP LLM/Agentic Top 10, NIST AI RMF, ISO/IEC 42001, SLSA/OpenSSF, FinOps, Luật AI 134/2025.

## Chặng và việc

Nhãn `s:` = khung chuẩn được nâng điểm, `f:` = trục tương lai được nâng.

### Chặng 0 · xong 21/11 · Thông lượng, chặn rủi ro tức thời, nền 5★
- RT-0503: đóng khung dữ liệu không tin cậy, che kết quả công cụ, dừng khẩn, tài liệu quản trị AI, tải k6, diễn tập khôi phục — `s:OWASP` `s:NIST Govern` `s:ISO 42001` `s:SRE`
- RT-0504: giờ Việt Nam trên Discord, sự cố không ai nhận bị báo sớm — `s:DORA khôi phục` `f:chủ động`
- RT-0485: 100% không cần iMac — `f:độc lập`
- RT-0317, RT-0318, RT-0366, RT-0367: nâng cấp 5★ đợt 0, 1, 2, 4 — `s:thang 100 D7, D10` `s:SRE`

### Chặng 1 · 0–30 ngày · Gỡ trần, đo AI, có đường dự phòng
- RT-0514: giới hạn quyền phiên cloud theo kit dự án, xác nhận một chạm — `s:trần 79 → 86` `s:OWASP LLM06` `f:điều kiện L4`
- RT-0505: bảng chỉ số tự hành + DORA — `s:DORA` `s:FinOps` `f:giá trị`
- RT-0506: golden set cho 4 vai AI — `s:NIST Measure` `f:tự học` `f:chứng minh`
- RT-0515: bộ thử prompt injection + cảnh báo chi phí AI bất thường — `s:OWASP LLM/Agentic`
- RT-0394, RT-0395: nghiệm thu chỉ chạy lại khi có bằng chứng mới; công cụ chỉ đọc không 429 — `s:DORA tỷ lệ lỗi` `s:FinOps`
- RT-0507: sổ bài học tự động — `s:DORA tỷ lệ lỗi` `f:tự học`
- RT-0508: runtime trung lập, dự phòng chạy thử hằng tuần — `s:ISO 42001` `f:độc lập`
- RT-0516: WCAG AA tương phản, LCP mobile < 2,5 s, CLS < 0,1 — `s:thang 100 D7, D10`

### Chặng 2 · 30–90 ngày, lên L4 · Mục tiêu, bằng chứng, AI cùng làm, theo sự kiện
- RT-0396: biểu mẫu bàn giao có ô bằng chứng theo tiêu chí — `s:NIST Measure` `f:chứng minh`
- RT-0517: gói bằng chứng ký số, provenance, SBOM — `s:SLSA L2` `f:chứng minh`
- RT-0518: 5★ đợt 3, AI cùng làm trên màn hình — `s:thang 100 D7` `f:AI cùng làm`
- RT-0520: chế độ mục tiêu — `f:mục tiêu`
- RT-0521: vòng tự học — `s:DORA tỷ lệ lỗi < 10%` `f:tự học`
- RT-0522: điều phối theo sự kiện + bộ quét xu hướng 7 ngày — `s:DORA khôi phục < 1 giờ` `f:sự kiện` `f:dự báo`

### Chặng 3 · 3–12 tháng · Ra ngoài, thành hình mẫu
- RT-0523: agent với agent cho đối tác — `f:liên thông`
- RT-0524: đo giá trị + báo cáo tuần — `s:FinOps Run` `f:giá trị`
- RT-0525: hồ sơ ISO 42001 + minh bạch AI — `s:ISO 42001` `s:Luật AI 134/2025`
- RT-0526: PLAYBOOK và bộ mẫu — `f:hình mẫu` ([`PLAYBOOK.md`](PLAYBOOK.md), [`playbook/`](playbook/README.md))

## Điều kiện chuyển chặng
- Chặng 2 mở khi RT-0505, RT-0506, RT-0514 xong.
- Chặng 3 mở khi thang 100 ≥ 86 và golden set ≥ 90% mỗi vai.

## Luật cho lộ trình sống
1. Mỗi việc nâng ít nhất một khung chuẩn hoặc một trục tương lai, ghi bằng nhãn.
2. Việc hub tự đề xuất phải dẫn số đo (D1, scorecard, sự cố, mở lại) và chi phí ước tính.
3. Lộ trình không bao giờ cạn: khi chặng cuối còn < 3 việc chưa xong, hub đánh giá lại và đề xuất chặng kế tiếp.
4. Chi tiền mới, pháp lý, thao tác không đảo ngược trên dữ liệu khách: chỉ đề xuất, chờ chủ dự án.
