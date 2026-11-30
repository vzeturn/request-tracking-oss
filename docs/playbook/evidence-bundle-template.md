# Gói bằng chứng: mẫu bàn giao và gói ký số

*Mẫu từ `docs/playbook/evidence-bundle-template.md` của Request Tracking (RT-0526). Cách làm gốc: RT ADR 0075 (gói ký
số, RT-0517) và RT-0396 (bằng chứng theo tiêu chí). Phần A là mẫu cho người hoặc AI bàn giao. Phần B là đặc tả cho hệ
thống ký số.*

## A. Mẫu bàn giao (điền cho mỗi yêu cầu)

```text
Yêu cầu: «mã» · «tiêu đề»
Giải pháp: «đã đổi gì, ở đâu (tệp/module), vì sao chọn cách này»
Kết quả: «người dùng thấy gì khác đi»
Commit / PR: «sha ngắn», «link PR»
Deploy: «phiên bản / thời điểm / môi trường» hoặc «không deploy: lý do»

Kiểm tra theo tiêu chí nghiệm thu (mỗi tiêu chí một dòng, đúng thứ tự trong yêu cầu):
1. «tiêu chí 1» — Nơi kiểm tra: «URL/màn hình/lệnh/bảng trên môi trường đang chạy» — Đã thấy: «điều quan sát được cụ thể»
2. «tiêu chí 2» — Nơi kiểm tra: «…» — Đã thấy: «…»

Test: «lệnh» → «số đạt» đạt, «số lỗi» lỗi (từ lần chạy thật)
      hoặc «n/a: không đổi mã, lý do»
Review độc lập: «model/người», «số vòng», «đạt/không đạt»
Đính kèm: «ảnh Trước/Sau nếu có thay đổi nhìn thấy trên màn hình»
Bên yêu cầu cần tự kiểm: «chỉ phần chỉ họ kiểm được», hoặc «không»
```

Quy tắc:

- "Đã thấy" là điều quan sát được trên sản phẩm đang chạy, không phải "đã sửa" hay "chắc là chạy". Ví dụ đạt: "Trang
  /evidence/«id» trên production báo chữ ký hợp lệ, sha256 payload khớp chỉ mục". Ví dụ không đạt: "đã thêm báo cáo".
- Thiếu dòng cho một tiêu chí thì không bàn giao.
- Test lỗi thì ghi đúng số lỗi; không bàn giao khi còn lỗi chưa giải thích.
- Không chép bí mật hay dữ liệu khách vào bàn giao. Ảnh chụp không được có dữ liệu khách thật.

## B. Đặc tả gói ký số

### Định dạng

- in-toto Statement v1 trong phong bì DSSE (`application/vnd.in-toto+json`), ký Ed25519.
- Khoá riêng: bí mật của máy chủ ký «tên bí mật, ví dụ `EVIDENCE_SIGNING_KEY`». Không ở máy build, không trong git.
  Bản sao lưu: «nơi cất ngoài git».
- Mã khoá `«tiền tố»-` + 16 ký tự hex đầu của sha256 khoá công khai. Công bố JWKS ở «`/.well-known/<tên>-keys.json`».
- Lưu: phong bì và SBOM ở «kho đối tượng, ví dụ R2 `evidence/<uuid>.*`». Chỉ mục (gói ↔ yêu cầu) ở «CSDL».

### Gói bàn giao: `predicate` chứa

| Trường | Nguồn |
|---|---|
| `delivery` | giải pháp, kết quả, kiểm tra theo tiêu chí (phần A) |
| `tests` | lệnh, số đạt, số lỗi |
| `commits`, `pull_requests` | sha và link nêu trong bàn giao |
| `deploy` | gói deploy ký số gần nhất của cùng dự án (tham chiếu theo digest) |
| `files` | mỗi tệp đính kèm không nội bộ: tên, sha256 |
| `trace` | dòng thời gian của yêu cầu từ lúc bắt đầu làm |

### Gói deploy: SLSA v1 provenance

| Trường | Nguồn |
|---|---|
| `subject` | sha256 của bản build đã deploy |
| `resolvedDependencies` | commit git, digest lockfile, digest script dựng môi trường |
| `byproducts` | SBOM CycloneDX 1.6 (digest + URL), số test, số lỗ hổng audit |

Script deploy dừng khi: cây làm việc bẩn, test đỏ, audit có lỗ hổng critical/high. Gửi bằng chứng lỗi thì deploy vẫn giữ,
có lệnh gửi lại riêng.

### Hành vi bắt buộc

- Ký chạy ngay sau khi bàn giao được lưu, ở **mọi** cửa (web, MCP, thẻ phiên AI).
- Ký lỗi không bao giờ huỷ bàn giao. Lỗi được ghi log và để lại trên yêu cầu thành sự kiện nội bộ.
- Mỗi yêu cầu liên quan có sự kiện "đã ký bằng chứng" kèm link trang kiểm tra.
- Trang kiểm tra cho kết luận trước. Máy chủ kiểm chữ ký bằng khoá hiện tại, trình duyệt kiểm lại bằng WebCrypto từ JWKS,
  rồi so sha256 payload với chỉ mục. Bên đối tác chỉ thấy gói thuộc dự án của tổ chức mình.
- Xoay khoá: thêm khoá công khai cũ vào JWKS trước khi thay, để gói cũ vẫn kiểm được.

### Kiểm tra độc lập một gói (không cần hệ thống)

```sh
# tải phong bì và JWKS, rồi kiểm bằng bất kỳ công cụ DSSE nào hỗ trợ Ed25519
curl -s «URL gói»  -o bundle.json
curl -s «URL JWKS» -o keys.json
«lệnh kiểm DSSE của dự án»
```
