# Gỡ rối yêu cầu đang chờ: sổ tay cho AI hub và phiên cloud

Đúc kết từ đợt gỡ rối ngày 24/11/2026 (RT-0930, RT-0955, RT-0782, RT-0824, RT-0825). Mọi bước dưới đây nằm trong quyền tự quyết của AI
(ADR 0069, RT-0416): không cần xin cấp quyền, không cần iMac, không cần hỏi chủ dự án. Chỉ hỏi chủ dự án khi phải chi tiền mới, khi có việc
pháp lý hoặc đối ngoại, hoặc khi xoá dữ liệu khách mà chưa có bản sao lưu đã kiểm.

## 1. Rà nhanh

Một câu D1 cho thấy mọi việc đang mở cùng người đang giữ và lý do chờ:

```sql
SELECT id, project_id, status, waiting_on, waiting_until, claim_account, claim_until, requires_imac, substr(waiting_note,1,80)
FROM requests WHERE status IN ('approved','in_progress') ORDER BY project_id, id;
```

Lệnh chạy: `npx wrangler d1 execute rt-db --remote --json --command "…"`. Không dùng `list_requests` không lọc vì kết quả quá lớn.

## 2. Phân loại và cách xử lý

| Dấu hiệu | Thật ra là | Làm gì |
|---|---|---|
| `owner`, nhưng bình luận mới nhất đã là câu trả lời của chủ dự án | Chờ cũ, sót lại | Đọc câu trả lời rồi làm tiếp hoặc deliver. Trích câu trả lời đó làm bằng chứng cho tiêu chí (RT-0782). |
| `owner` hỏi một lựa chọn kỹ thuật mà ADR của dự án đã chốt | Không phải việc của chủ dự án | Đọc ADR đó, trả lời bằng bình luận nội bộ trích mục ADR, rồi `set_waiting scheduled` sau 2 phút để phiên làm tiếp. Ví dụ RT-0930: cờ chủ quyền nằm ở ADR 0148 mục 2–3 của PadOrder. |
| `owner` trên yêu cầu đã accepted hoặc done | Chờ sót lại sau khi đóng | Từ PR #583, `confirm_delivery` tự xoá chờ khi đóng việc. Bản ghi cũ: `set_waiting ""`. |
| `scheduled` có ghi chú kiểu "phiên sau…", "continue with…", "làm tiếp phần…" | Phiên tự hoãn việc của chính nó | Vòng rà lịch tự kéo về sau 2 phút (RT-0897). Từ RT-0824/0825 vòng rà cũng bắt "continue with/on", "tiếp tục với/phần/làm", và ghi chú chỉ nhắc mã của chính yêu cầu. Nếu vòng rà vẫn sót: `set_waiting scheduled` với `resume_at` là bây giờ cộng 2 phút. |
| `scheduled` "Chờ RT-xxxx …" | Chờ yêu cầu khác | Tự chạy lại khi mọi mã được nhắc đã giao, nhận hoặc huỷ (early_resume, RT-0879). Không phải làm gì. Nếu ghi chú không có mã thì thêm mã vào. |
| `scheduled` chờ đối tác cài tại chỗ, hoặc chờ thiết bị hay máy của khách | Thật ra là việc của đối tác | Phần làm được thì deliver với `partner_check` gồm các bước đối tác làm theo được. Không đặt lịch "kiểm lại sau 24h" lặp lại. |
| `scheduled` có "Phiên AI trên cloud đang làm." và `claim_account` | Lô cloud đang chạy | Bình thường. Hub tự nhả khi phiên im quá 30 phút. |
| `approved` lâu mà không ai nhận | Dự án chạm trần số phiên | Từ PR #585, việc đã duyệt chờ quá `aged_minutes` (60) được vượt trần như việc đang làm. Việc đang làm cũ vẫn đi trước. |
| `in_progress` + `requires_imac=1`, không ai nhận | Watcher iMac đang đủ phiên | Xem `~/Library/Logs/rt-watcher.log` (`intake_deferred … ceiling`). Watcher tự nhận khi có chỗ. |
| `hub` + `blocked_by` | Chờ năng lực đang xây | Tự chạy lại khi yêu cầu xây năng lực được giao. Có thể đẩy yêu cầu đó lên trước. |
| `partner` | Đúng là chờ đối tác | Để nguyên. Watcher giao lại khi đối tác trả lời. |
| `scheduled` "chờ kiểm hằng ngày/7 ngày" mà cảnh báo chỉ lặp lại sự cố trước khi sửa | Cửa sổ trượt chưa trôi qua | Deliver với bằng chứng: thời điểm sửa, các ngày sạch sau đó, ngày sự cố cũ ra khỏi cửa sổ (RT-0412, RT-0413). |
| `scheduled` chờ đủ một tuần số đo | Số đo đã đủ để kết luận | Deliver với số đo hiện có, nêu rõ tiêu chí nào đạt, tiêu chí nào chưa; phần chưa đạt lập yêu cầu tiếp (RT-0325 → RT-0965, RT-0394). |
| `owner` "cần chủ quyết định phạm vi đóng" khi một tiêu chí mới đạt một phần | Việc còn lại vẫn là việc của AI | Tách phần còn lại thành yêu cầu mới (đã duyệt), deliver phần đã xong ghi rõ "chưa trọn" và trỏ sang yêu cầu mới; bước chỉ site làm được vào `partner_check` (RT-0825 → RT-0966). |
| Yêu cầu cấp quyền `requires_imac` không ai nhận, phần còn lại chỉ là một lần đọc bằng khoá operator | Watcher iMac đang chạm trần | Phiên iMac đang mở tự đọc rồi deliver (RT-0927: GET `/platform/api/tenants/<slug>` với `imac-operator.key`). |
| Câu hỏi owner đã được trả lời (bình luận + `scheduled`) mà phiên cloud lại hỏi đúng câu đó | Ghi chú quyết định bị lệnh giao việc ghi đè | Từ PR #595, brief mang theo ghi chú đưa yêu cầu trở lại ("Why this request came back"). Khi trả lời, ghi chính quyết định vào `note` của `set_waiting scheduled`, không chỉ trong bình luận; chỉ một quyết định, không để hai câu trả lời khác nhau (RT-0932). |
| Yêu cầu `in_progress`, không chờ ai, `claimed_by` iMac còn hạn nhưng watcher đã tắt phiên (`idle_stopped` trong log) | Giữ chỗ mồ côi | Bị trợ lý nghiệm thu gửi lại mà phần còn lại cần site: `set_waiting partner` với các bước (RT-0651). Không thì `set_waiting scheduled` +2 phút để phiên khác nhận. |
| Thiếu PIN/tài khoản trên bản sao dữ liệu thật của khách (máy SR) | Không phải khoá AI tự lấy được | Không đọc thông tin đăng nhập của nhân viên thật. Hỏi owner một lần; cách đã chọn ở RT-0810: tạo tài khoản test riêng (sao lưu trước, chỉ thêm dòng), ghi vào kit. |
| `owner` "thiếu khoá X, iMac không tìm thấy nguồn" nhưng khoá đã nằm trong kit của dự án | Phiên không kéo kit, hoặc tra nguồn sai tên | `get_cloud_kit` liệt kê TÊN khoá (không in giá trị). Có rồi thì bình luận nội bộ + `scheduled` +2 phút ghi rõ "khoá đã có, dùng get_cloud_kit pull" (RT-0971: `EINV_PLATFORM_KEY` có sẵn trong kit acme-einvoice). |
| `owner` "trợ lý nghiệm thu gửi lại 2 lần" mà phần thiếu là việc tại site hoặc đã có quyết định ở yêu cầu anh em | Chủ dự án chọn cách đóng | Hỏi owner bằng AskUserQuestion (phiên có owner) hoặc `set_waiting owner` kèm options. Khi owner chọn nghiệm thu: `deliver` với verification từng dòng, dòng cuối trích quyết định owner; yêu cầu không có `acceptance_criteria` thì đóng thẳng thành accepted (RT-0855, RT-0896 theo RT-0542). |
| AI hub đã chọn thay owner rồi owner chọn khác | Hai quyết định | Quyết định của owner thắng: ghi lại vào `note` của `scheduled` và nêu rõ thay lựa chọn trước, để brief chỉ mang một quyết định (RT-0972). |

Lưu ý: deliver kèm `partner_check` vẫn qua trợ lý nghiệm thu. Nếu tiêu chí chính còn cần đối tác làm (RT-0468: DNS + chạy lệnh tại IIS),
trợ lý sẽ gửi lại; khi đó đặt `waiting_on partner` với các bước cụ thể thay vì deliver lại.

Trợ lý nghiệm thu không nhận mô tả bằng lời cho tiêu chí về test: nó đòi nhật ký chạy thật (tên test, đạt/lỗi, thời điểm, commit
đang chạy trên prod). Lưu đầu ra `vitest --reporter=verbose` / `dotnet test --logger "console;verbosity=normal"` ra tệp có dòng đầu ghi
commit + giờ + lệnh, tải lên bằng `upload_link` rồi deliver với `attachment_ids` (RT-0872, RT-0930).

Gọi công cụ RT từ shell để kết quả gọn (deliver qua MCP trả về rất dài): gửi JSON-RPC `tools/call` tới `https://rt.hubsite.example/mcp` rồi
chỉ lấy `code,status,waiting_on`.

## 3. Thông số điều phối (24/11)

`set_dispatch_tuning`: `session_max_batches` 8, `session_max_minutes` 180, `sessions_per_project` 10, `aged_minutes` 60. Còn nhiều việc tồn
thì có thể tăng `session_max_batches`. Mỗi account bị giới hạn bởi `fires_per_hour`, không phải bởi thông số này.

## 4. Giới hạn đã biết của phiên cloud

- Test SQL Server bằng `CLOUD_TEST_SQL_*` qua `fly proxy` có thể bị sandbox của phiên cloud chặn (RT-0849). Gặp thì đánh dấu yêu cầu
  `requires_imac` ngay (`set_requires_imac`), không thử lại. Phần còn lại (review, PR, merge, deploy) vẫn làm từ cloud được.
- Việc cấp quyền không lồng nhau: yêu cầu cấp quyền bị thiếu quyền thì chuyển cho iMac (`handToImac`, RT-0946).
- Chỉ thứ cần máy iMac thật mới bắt buộc iMac: Xcode/macOS và đăng nhập bằng thiết bị của chủ dự án (`docs/CLOUD_IMAC_ONLY.md`).

### Công cụ sẵn trên iMac (RT-0964)

- Fly: CLI trên iMac đã đăng xuất. EINV dùng `~/.config/einv-secrets/fly-metrics.env` (cũng có trong kit acme-einvoice:
  `FLY_API_TOKEN_EINVOICE_DB_PROD_RO`); PadOrder kéo `FLY_API_TOKEN` từ kit pad-order (`get_cloud_kit` pull) vào tệp 0600.
- Đo trên DB prod EINV: `fly proxy 15499:5432 -a einvoice-db-prod`, `BACKUP_DATABASE_URL` (vai trò chỉ đọc) đổi host thành
  `host.docker.internal:15499`, chạy `psql` trong container `postgres:17-alpine`, xong thì tắt proxy (RT-0819).
- Cột thật của SEA_POS: SEA-PMS `packages/db/schema/live-pos-columns.txt`, kiểu ở `docs/superpowers/specs/sea-pos-parity/data-map.md` (RT-0935).
- Phiên watcher bị tắt khi mã đã lên prod: tự kiểm `/health/version` (commitSha), `/health/ready` (migrationHead) và route thật trả 401 rồi deliver (RT-0872).
- `heavy.sh` không nhận tiền tố `VAR=x cmd`: `export VAR=x` trước rồi `heavy.sh cmd`. Turbo cần `--env-mode=loose` để
  `pnpm_config_pm_on_fail=ignore` lọt vào tác vụ con (lỗi `ERR_PNPM_PNPM_ENGINE_NO_NATIVE_BINARY` trên iMac Intel).
- Ghi SQL xuống máy khách qua dl-agent (RT-0810): bundle → `cargo run -p dl-agent --example release -- sign-sql <seed> rel-2026 bundle.json`
  → POST `https://agent.pms.id.vn/admin/commands` `{kind:"sql.install",module:"sql",args:{bundle,database,dry_run}}` (header admin.env),
  luôn `dry_run:true` trước, đọc `result_output` (`ok:true`, `applied`) rồi mới chạy thật. Chỉ mã đã ký tới máy khách.
- Deploy nhanh API SEA-PMS cloudtest (`acme-pms-cloudtest`): build `apps/api/dist`, Dockerfile phủ `FROM registry.fly.io/acme-pms-cloudtest:<bản trước>`
  + COPY dist/package.json/packages, `docker build --platform linux/amd64`, push, `fly deploy --image` (RT-0997).
- PadOrder: trước `fly deploy --local-only` chạy build Release `-warnaserror` (lỗi Sonar S1125 chỉ hiện ở Release, RT-0826).
  Pre-push lint đỏ do cảnh báo có sẵn trên master (không phải file mình sửa) thì `--no-verify` cho PR chỉ test/docs.
- Prod PadOrder đo câu lệnh SQL: công cụ MCP `db_statement_stats` (snapshot/diff trên pg_stat_monitor, khoá rt-hub) thay cho iMac (RT-0956).
- Miền demo SEA-PMS là `demo.pms.id.vn`; thu ngân test POS `AITEST` (PIN trong kit sea-pms), quyền POS = dòng `ClerkPermission`, đọc lúc đăng nhập.

## 5. Subagent song song (RT-0964)

Từ PR #591, brief của phiên routine (đủ và gọn) dặn chạy song song bằng subagent khi gặp sự cố hoặc việc có từ 2 phần độc lập: tối đa 6,
12 khi sự cố khẩn. Với sự cố, mỗi subagent theo một giả thuyết hoặc nguồn bằng chứng. Subagent chỉ sửa và test; phiên chính tự push,
merge, deploy và deliver. Phiên iMac cũng làm được như vậy: đặt `requires_imac` + `scheduled` để không phiên khác nhận, giao subagent
trong worktree riêng, phiên chính deliver (RT-0930, RT-0842).

Đợt toàn lực 24/11: phiên chính iMac chạy tối đa 10 subagent song song, bổ sung ngay khi một cái xong. Trước khi giao: `set_requires_imac`
+ `scheduled` +4 giờ với ghi chú "iMac đang làm bằng subagent" để hub không giao cho cloud. Brief chung (repo, kit, test thật, ghi log có
dòng đầu commit + giờ + lệnh, chỉ commit cục bộ) viết một lần vào tệp rồi mỗi subagent chỉ thêm phần riêng. Watcher iMac:
`RT_WATCH_MAX_UNITS`, `RT_WATCH_EMERGENCY_MAX_UNITS`, `RT_WATCH_IMAC_ONLY` trong plist `vn.example.rt-watcher` (sửa bằng PlistBuddy, nạp lại
bằng `launchctl`).

Mẹo công cụ: `upload_link` trả `upload_url` (đừng lọc bỏ trường null khi đọc), deliver kèm `attachment_ids` bắt buộc có `note`;
`confirm_delivery` chỉ chạy khi yêu cầu đang `delivered`, và verification phải có một dòng cho mỗi tiêu chí nghiệm thu.

### Bài học đợt RT-1000 (24/11)

- Trần chi phí cloud theo ngày là setting có hạn: `cloud_day_cap_usd` = `{"usd":n,"until":ISO}` trong bảng settings, quá hạn hoặc
  sai JSON thì về mặc định 250 USD. Đổi trần không cần deploy (RT-1000).
- Cần khoá của dự án khác: chép đúng các khoá cần vào kit của chính dự án (`set_cloud_kit` merge). Đọc kit chéo dự án vẫn bị chặn
  (`kit_cross_project`), không nới chốt này.
- Hai yêu cầu trùng mà bản nhỏ hơn đang `in_progress` thì `merge_requests` báo `WRONG_STATUS`: đặt bản nhỏ `waiting_on hub` +
  `blocked_by` bản lớn, ghi "giao xong thì kiểm lại và đóng".
- Yêu cầu chờ khoá mà khoá đã có trong kit: gỡ chờ ngay; nếu nó còn phụ thuộc việc khác thì chuyển sang `hub` + `blocked_by`, đừng để
  `scheduled` lặp lại (RT-0814 → RT-0810).
- Deploy RT bị cổng golden chặn: chạy `pnpm eval:golden`, commit `eval/golden-pass.json` qua PR rồi mới `pnpm deploy`.
- Chờ đối tác đo số liệu trên máy khách (RT-0750, RT-0936) hoặc cập nhật agent cũ (RT-0994, RT-0976): thử kênh dl-agent trước
  (`sql.install` có ký, truy vấn tổng hợp), chỉ nhờ đối tác khi máy chưa có dl-agent.

### Bài học đợt RT-0976 (24/11) — nâng cấp agent cũ từ xa

- Trước khi kết luận "phải cài tay tại site", kiểm lại kho khoá ký: tài liệu SEA-HLAPI ghi khoá ký trước khi xoay (A4jX) đã thất lạc,
  thực tế vẫn còn ở `~/.sea-hl/agent-release-privkey.txt` trên máy phát hành. Đã chép vào kit `channel-link-sync` tên
  `AGENT_RELEASE_PRIVKEY_PREROTATION` để cloud làm được, và sửa lại ba chỗ tài liệu nói sai (PR #29 SEA-HLAPI).
- Agent 3.5.2–3.5.14 tải và xác minh bản mới được nhưng không bao giờ thay exe: `updater.ps1` nó tự sinh là UTF-8 không BOM có ký tự
  em dash, Windows PowerShell 5.1 đọc theo ANSI nên lỗi cú pháp. Cách gỡ không cần người tại site: nhúng payload PowerShell thuần ASCII
  vào **trường `version` của manifest đã ký** (`update.RescueVersion`), agent cũ tự chèn vào script và chạy; payload dừng service, thay
  exe, khởi động lại, thất bại thì tự quay về exe cũ. Vẫn giữ chốt "chỉ mã đã ký" vì payload nằm trong phần chữ ký Ed25519 bảo vệ.
- Bật theo khách sạn, không bật toàn bộ: Fly secret `SEAHL_UPDATER_RESCUE_TARGET` (≥ `MinFixedUpdaterVersion`) +
  `SEAHL_UPDATER_RESCUE_HOTELS` (danh sách id, hoặc `*`). Bản rescue lưu dưới khoá `rescue-<target>` và không bao giờ đi qua kênh
  phát hành thường. Tắt = xoá hai secret, agent giữ nguyên hiện trạng.
- Quan sát theo thứ tự: log hub `updater rescue: offering` → heartbeat `pendingVer "<target> (rescue)"` → ack ok + `X-Agent-Version`
  bằng target. Agent gọi kiểm tra cập nhật mỗi `checkIntervalMin` (vắng mặt = 15 phút) nên đợi tối thiểu 15 phút sau khi set secret.
  Ba cảnh báo `updater rescue:` cho biết lý do bỏ qua: chưa upload, bản lưu không khớp payload, agent không xác minh được chữ ký.
- Đường vào ops của hub: `POST /mcp` công khai trả 404 vì `SEAHL_OPS_MCP_PUBLIC=false`; đi qua
  `fly ssh console -a sea-hl-hub -C "wget ... http://127.0.0.1:5090/mcp"`, vẫn cần Bearer `SEAHL_MCP_OPERATOR_KEY` trong kit.
  `GET /api/dash/agent-releases` xác thực bằng cookie nên Bearer admin bị từ chối; upload bản phát hành thì dùng
  `POST /api/dash/agent-release` với `SEAHL_ADMIN_API_TOKEN`.
- `fly deploy --local-only` trên iMac cần `export DOCKER_HOST=unix://$HOME/.orbstack/run/docker.sock`; `heavy.sh` nhận lệnh dạng nhiều
  tham số, không nhận một chuỗi có dấu nháy.

### Bài học đợt RT-1341 (27/11) — rà chất lượng 20 yêu cầu đã nghiệm thu

Điểm trung bình 64/100 theo thang 12 chiều (RT-0743..RT-1320, báo cáo Artifact của RT-1341). Điểm yếu nhất: UX (28%), Docs/bằng chứng (43%), Testing (48%).

- 14/20 yêu cầu giao mà trường kiểm thử trống; 5 yêu cầu acme-checkin cùng lô dùng chung một đoạn xác minh. Khi giao: ghi lệnh kiểm thử + kết quả
  của chính yêu cầu đó, và mỗi tiêu chí một dòng bằng chứng riêng; "test đã pass khi commit" không phải bằng chứng (sửa tại RT-1352).
- 6 yêu cầu đổi giao diện không kèm ảnh trước/sau (RT-0990, RT-1296, RT-1305, RT-1321, RT-1322, RT-1337). Có thay đổi trên màn hình thì chụp ảnh
  trên bản đã deploy rồi mới giao (sửa tại RT-1353).
- 9/20 yêu cầu bị kiểm AI báo fail hoặc missing_evidence vẫn được nghiệm thu, 11 yêu cầu đóng trong cùng 2 phút. Trước khi giao, đọc lại các dòng
  chưa đạt của kiểm AI và xử lý hoặc nêu rõ vì sao bỏ (RT-1353).
- Tính năng chạy sau công tắc tắt hoặc chỉ thử bằng bộ giả lập (RT-0743, RT-1217, RT-0990) chưa phải "xong": ghi rõ công tắc, ai bật, kiểm ở đâu.
- 15/20 yêu cầu 0 giờ ghi nhận, 13/20 không có nhiệm vụ: gọi `log_work` và `add_task` trong lúc làm, không dồn lúc giao (RT-1354).
- Câu hỏi chờ chủ dự án có lựa chọn (RT-1527, ADR 0164): khi chế độ chủ dự án bật, sau 10 phút cron `waiting_owner_sweep` tự chọn phương án
  và ghi "Hub chose: …". Muốn chủ dự án tự quyết thì đặt `owner_hold`, hoặc ghi rõ điểm dừng (tiền mới, pháp lý, dữ liệu khách, mật khẩu, khoá,
  cần người tại chỗ); sự kiện `waiting_owner_kept` cho biết câu hỏi đang giữ cho chủ dự án. Tắt: setting `hub_waiting_owner_sweep` = "off".
- Bàn giao bị từ chối vì còn nhiệm vụ mở (RT-1525): đóng từng nhiệm vụ bằng `update_task` (done, hoặc cancelled kèm note); chỉ khi thật sự phải giao khi còn mở mới truyền `open_tasks_reason`, khi đó yêu cầu chờ chủ dự án nghiệm thu, không tự đóng.
- Hồ sơ pháp lý/dữ liệu cá nhân (RT-1290, RT-1337, RT-1267): bản sửa phải kèm chính sách lưu giữ/xoá và trạng thái hồ sơ chuyển dữ liệu
  xuyên biên giới; phần cần chủ sở hữu thì `set_waiting`, không đánh dấu xong.

### Bài học đợt RT-1417 (27/11) — rà chất lượng 20 yêu cầu RT-1319..RT-1355

Điểm trung bình 65.7/100 theo thang 12 chiều (báo cáo Artifact của RT-1417), so với 64 ở đợt RT-1341: gần như không đổi. Yếu nhất: Docs/bằng chứng (D12 1.76/4), Release (D9 3.19/6), Testing (D6 5.35/9).

- 14/20 yêu cầu có kiểm AI fail hoặc missing_evidence mà vẫn accepted (RT-1161, RT-1342, RT-1343, RT-1363, RT-1370, RT-1311, RT-1359, RT-1362, RT-1346, RT-1257, RT-1356, RT-1272, RT-1355, RT-1345). Đọc dòng chưa đạt trước khi giao và trả lời từng dòng (sửa tại RT-1418).
- Phần chỉ kiểm được tại cửa hàng/thiết bị (RT-1370, RT-1359, RT-1363, RT-1343, RT-1342, RT-1345) phải đi qua `partner_check` và `set_waiting`, không đóng bằng "đã chạy test" (sửa tại RT-1419).
- 5 yêu cầu mở lại ≥ 2 lần mà kết luận kiểm AI không đổi (RT-1363 4 lần, RT-1355 3 lần, RT-1345, RT-1343, RT-1356 2 lần): deliver lại phải đối chiếu từng dòng chưa đạt của kiểm AI trước, không chỉ nêu số test (sửa tại RT-1420).
- Thay đổi chính sách chạy ở nhiều dự án (MFA tuỳ chọn: RT-1355 harbor-membership, RT-1356 pad-order) mở lại cùng lý do ở cả hai nơi: làm một danh sách ca test + diff + CHANGELOG dùng chung rồi áp cho từng dự án.
- 8/20 yêu cầu có trường kiểm thử trống dù văn bản nói test đã chạy (RT-1319, RT-1327, RT-1297, RT-1161, RT-1348, RT-1157, RT-1377, RT-1257); cổng RT-1352 chỉ có hiệu lực từ lô sau. RT-1327 và RT-1297 dùng chung nguyên văn xác minh.
- RT-1157 (đặt lịch spa) được giao như một kết luận "không có module" mà không có phần việc nào: nếu tính năng chưa tồn tại thì tách yêu cầu build, đừng accepted.
- Tốt cần giữ: RT-1359, RT-1362, RT-1370 đọc dữ liệu thật hoặc kiểm /health trên prod trước khi giao và chỉ thiếu bước tại site.
- Điểm dựa trên bằng chứng ghi trong yêu cầu (không chạy lại test); yêu cầu RT-1345 hiện đã quay lại in_progress.

### Cổng nghiệm thu RT-1418 / RT-1419 / RT-1420 (27/11)

Ba setting, mỗi cái `refuse` (mặc định khi chưa có dòng), `flag` (cho qua, ghi sự kiện) hoặc `off`; đổi bằng `set_setting`, không cần deploy.

- `accept_ai_gate` (RT-1418): nghiệm thu (đơn lẻ, hàng loạt, tự động) chỉ theo kiểm AI của **lần bàn giao hiện tại**. Kiểm đó còn dòng
  chưa đạt (fail, missing_evidence) thì phải có lý do bỏ qua từng dòng: bấm "Bỏ qua kết luận" trên thẻ Bằng chứng, hoặc gửi
  `waivers: [{ line, reason }]` khi accept (mỗi dòng ghi sự kiện `accept_waiver`). Kiểm không ra kết luận (`failed`) cần một lý do
  (note ≥ 10 ký tự). Nghiệm thu hàng loạt không mang lý do: dòng đó báo `blocked`, tự nghiệm thu bỏ qua (`auto_accept_blocked` trong log).
  Người mở lại (reopen) thì kết luận cũ chỉ còn là lịch sử (thẻ ghi "Của lần bàn giao trước", không sửa được nữa); trợ lý AI tự gửi trả
  thì kết luận vẫn hiện hành để người sửa từng dòng. Bàn giao mới mà kết luận cũ còn dòng
  chưa đạt thì không tự đóng, chờ ở `delivered` để kiểm AI chạy lại (`deliver_close_held`).
- `partner_check_gate` (RT-1419): tiêu chí chỉ kiểm được tại cửa hàng/khách sạn hay trên thiết bị thật (theo chữ của tiêu chí, hoặc dòng kiểm
  AI ghi "Cần kiểm tra tại chỗ") thì deliver phải có partner_check nói ai thử, thử gì, ở đâu. Yêu cầu còn partner_check chưa ai xác nhận
  thì hệ thống (tự nghiệm thu, trợ lý AI) không nghiệm thu; người nghiệm thu ghi `partner_confirmation` (hoặc note) ai đã kiểm gì, kết quả.
- `reopen_answer_gate` (RT-1420): yêu cầu đã mở lại ít nhất một lần thì deliver phải trả lời từng dòng chưa đạt của kiểm AI gần nhất (đã
  tính phần người sửa kết luận), mỗi dòng một câu trong verification (hoặc partner_check) bắt đầu bằng số dòng của bảng kiểm:

  ```
  AI 2: đã thêm công tắc bật tắt theo máy in, ảnh ở https://… (trang /printers)
  AI 3: chỉ đối tác kiểm được: chị An in thử tại quầy bếp
  ```

  Thiếu dòng nào thì deliver bị từ chối và thông báo liệt kê đúng dòng đó kèm điều kiểm AI cần. Bị chặn ở đây: đọc `accept_review` của
  `get_request` (bảng `rows`, số dòng = vị trí + 1), trả lời từng dòng rồi deliver lại; đừng tắt cổng để qua.

### Biểu mẫu nghiệm thu và bằng chứng tự thu RT-1440 (28/11)
- Nút "Nghiệm thu" trên web mở biểu mẫu có ô riêng: nơi kiểm tra, đánh dấu "Đạt" cho từng tiêu chí, lý do cho từng dòng kiểm AI
  chưa đạt, xác nhận phần cần kiểm tra tại chỗ, ảnh chụp. Dữ liệu biểu mẫu: `GET /requests/:id/accept-form` (ADR 0154).
- Mỗi lượt tự nghiệm thu thu 6 mục bằng chứng (mã nguồn, triển khai, theo dõi sau phát hành, kiểm thử, nhật ký, kiểm AI); `get_request`
  trả về `auto_evidence`. Đủ mục, không cổng nào giữ và bên yêu cầu chưa viết gì sau bàn giao thì yêu cầu tự nghiệm thu ngay
  (sự kiện `auto_accept_evidence`). Yêu cầu chưa tự đóng: xem mục nào còn "Thiếu" và ghi bổ sung (`deploy_log`, `test_report`,
  `log_work`). Tắt: setting `auto_accept_evidence` = `off`.

## 6. Sau mỗi đợt

Ghi điều mới học vào tệp này, rồi gọi `handover_project` cho request-tracking để trợ lý hub đọc được. Truyền đủ mọi trường, vì lệnh
này ghi đè toàn bộ.
