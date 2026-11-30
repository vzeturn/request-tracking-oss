/**
 * The laws and standards every AI of the hub applies (ADR 0030). Data only; helpers live in registry.ts.
 * `verified_at` is the day the entry was last checked against an official source ('' = never checked on the web, so it is
 * reported stale at once and re-checked by the weekly self-review). Superseded texts stay listed with status 'superseded'
 * and `replaced_by`, so the AIs know they must NOT be cited as current.
 */

export const AREAS = ['privacy', 'security', 'ai', 'invoice_tax', 'commerce', 'payment', 'accessibility', 'design', 'engineering', 'hospitality'] as const;
export type Area = (typeof AREAS)[number];
export const TOPICS = ['personal_data', 'security', 'payment', 'invoice', 'ui', 'image', 'ai', 'ecommerce', 'accommodation', 'mobile_app', 'engineering'] as const;
export type Topic = (typeof TOPICS)[number];
export type Jurisdiction = 'VN' | 'EU' | 'US' | 'INTL';
export type StandardStatus = 'in_force' | 'upcoming' | 'proposal' | 'superseded';

export interface Standard {
  id: string;
  area: Area;
  jurisdiction: Jurisdiction;
  title: string;
  /** Official number / reference. */
  citation: string;
  /** ISO date it applies from ('' when not dated, e.g. a proposal). */
  effective: string;
  status: StandardStatus;
  /** Ids of entries this one replaces. */
  replaces: string[];
  /** For a superseded entry: the id that replaces it. */
  replaced_by?: string;
  topics: Topic[];
  /** Short obligations in plain Vietnamese, the part the AIs must apply. */
  rules: string[];
  verified_at: string;
  /** Days after verified_at before the entry must be checked again. */
  review_days: number;
}

const VN = 'VN' as const;
const S = (s: Standard): Standard => s;

export const STANDARDS: readonly Standard[] = [
  // ── Việt Nam: dữ liệu cá nhân, an ninh mạng ─────────────────────────────────────────────
  S({ id: 'vn-pdpl-2025', area: 'privacy', jurisdiction: VN, title: 'Luật Bảo vệ dữ liệu cá nhân', citation: 'Luật 91/2025/QH15',
    effective: '2026-01-01', status: 'in_force', replaces: [], topics: ['personal_data', 'security', 'accommodation'],
    rules: ['Chỉ thu thập dữ liệu cá nhân cần cho mục đích đã nêu, có sự đồng ý rõ ràng, tách riêng từng mục đích.',
      'Bảo đảm quyền của chủ thể: biết, xem, sửa, xoá, rút đồng ý, phản đối; trả lời đúng hạn.',
      'Dữ liệu nhạy cảm (sức khoẻ, tài chính, sinh trắc, vị trí, giấy tờ tuỳ thân…) phải bảo vệ mạnh hơn.',
      'Chuyển dữ liệu ra nước ngoài, thuê xử lý: có hợp đồng, đánh giá tác động; không mua bán dữ liệu cá nhân.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-nd-356-2025', area: 'privacy', jurisdiction: VN, title: 'Nghị định hướng dẫn Luật Bảo vệ dữ liệu cá nhân', citation: 'Nghị định 356/2025/NĐ-CP',
    effective: '2026-01-01', status: 'in_force', replaces: ['vn-nd-13-2023'], topics: ['personal_data', 'security'],
    rules: ['Danh mục dữ liệu cơ bản/nhạy cảm, thời hạn xử lý yêu cầu của chủ thể, tiêu chí bộ phận/nhân sự bảo vệ dữ liệu.',
      'Chuyển dữ liệu xuyên biên giới theo điều kiện chặt (Điều 18), lập hồ sơ đánh giá tác động theo mẫu mới.',
      'Xử lý dữ liệu lớn phải có tối thiểu xác thực đa yếu tố (Điều 9), mã hoá, phân quyền, ghi nhật ký truy cập.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-nd-13-2023', area: 'privacy', jurisdiction: VN, title: 'Nghị định bảo vệ dữ liệu cá nhân (cũ)', citation: 'Nghị định 13/2023/NĐ-CP',
    effective: '2023-07-01', status: 'superseded', replaces: [], replaced_by: 'vn-nd-356-2025', topics: ['personal_data'],
    rules: ['Đã hết hiệu lực từ 01/01/2026: không viện dẫn như quy định hiện hành.'], verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'vn-nd-330-2026', area: 'privacy', jurisdiction: VN, title: 'Xử phạt vi phạm về an ninh mạng và bảo vệ dữ liệu cá nhân', citation: 'Nghị định 330/2026/NĐ-CP',
    effective: '2026-08-19', status: 'in_force', replaces: [], topics: ['personal_data', 'security'],
    rules: ['Phạt tới 3 tỷ đồng; vi phạm chuyển dữ liệu xuyên biên giới tới 5% doanh thu năm trước; mua bán dữ liệu tới 10 lần khoản thu trái phép.'],
    verified_at: '2026-11-18', review_days: 180 }),
  S({ id: 'vn-cyber-2025', area: 'security', jurisdiction: VN, title: 'Luật An ninh mạng 2025', citation: 'Luật 116/2025/QH15',
    effective: '2026-07-01', status: 'in_force', replaces: ['vn-cyber-2018', 'vn-attt-2015'], topics: ['security', 'personal_data', 'ecommerce'],
    rules: ['Bảo vệ hệ thống thông tin theo cấp độ; xử lý, báo cáo sự cố; bảo vệ trẻ em trên không gian mạng.',
      'Dự án chuyển đổi số dành tối thiểu 15% kinh phí cho an ninh mạng.',
      'Xác thực người dùng, lưu nhật ký định danh địa chỉ IP theo Nghị định 333/2026; gỡ thông tin vi phạm theo Nghị định 327/2026.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-cyber-2018', area: 'security', jurisdiction: VN, title: 'Luật An ninh mạng 2018 (cũ)', citation: 'Luật 24/2018/QH14',
    effective: '2019-01-01', status: 'superseded', replaces: [], replaced_by: 'vn-cyber-2025', topics: ['security'],
    rules: ['Hết hiệu lực từ 01/07/2026.'], verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'vn-attt-2015', area: 'security', jurisdiction: VN, title: 'Luật An toàn thông tin mạng (cũ)', citation: 'Luật 86/2015/QH13',
    effective: '2016-07-01', status: 'superseded', replaces: [], replaced_by: 'vn-cyber-2025', topics: ['security'],
    rules: ['Hết hiệu lực từ 01/07/2026.'], verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'vn-nd-331-333-2026', area: 'security', jurisdiction: VN, title: 'Các nghị định hướng dẫn Luật An ninh mạng 2025', citation: 'Nghị định 327, 331, 332, 333/2026/NĐ-CP',
    effective: '2026-08-19', status: 'in_force', replaces: [], topics: ['security'],
    rules: ['331: bảo vệ hệ thống thông tin theo cấp độ (xác định cấp độ, phương án bảo vệ, kiểm tra định kỳ).',
      '332: kinh doanh sản phẩm, dịch vụ an ninh mạng. 333: xác thực người dùng, lưu nhật ký IP. 327: xử lý thông tin vi phạm.'],
    verified_at: '2026-11-18', review_days: 180 }),
  S({ id: 'vn-data-2024', area: 'privacy', jurisdiction: VN, title: 'Luật Dữ liệu', citation: 'Luật 60/2024/QH15',
    effective: '2025-07-01', status: 'in_force', replaces: [], topics: ['personal_data', 'engineering'],
    rules: ['Phân loại dữ liệu (cốt lõi, quan trọng), quản trị chất lượng dữ liệu, chuyển dữ liệu quan trọng ra nước ngoài phải đánh giá.'],
    verified_at: '2026-11-18', review_days: 180 }),
  // ── Việt Nam: AI, số, thương mại ───────────────────────────────────────────────────────
  S({ id: 'vn-ai-2025', area: 'ai', jurisdiction: VN, title: 'Luật Trí tuệ nhân tạo', citation: 'Luật 134/2025/QH15',
    effective: '2026-03-01', status: 'in_force', replaces: [], topics: ['ai', 'image'],
    rules: ['Phân loại rủi ro hệ thống AI (thấp, trung bình, cao); minh bạch khi người dùng tương tác với AI.',
      'Nội dung (ảnh, âm thanh, video, văn bản) do AI tạo phải được gắn nhãn/nhận biết được; có người chịu trách nhiệm giám sát.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-digital-tech-2025', area: 'ai', jurisdiction: VN, title: 'Luật Công nghiệp công nghệ số', citation: 'Luật 71/2025/QH15',
    effective: '2026-01-01', status: 'in_force', replaces: [], topics: ['ai', 'image', 'engineering'],
    rules: ['Sản phẩm số do AI tạo ra phải có dấu hiệu nhận biết; phát triển AI lấy con người làm trung tâm, an toàn, minh bạch.'],
    verified_at: '2026-11-18', review_days: 180 }),
  S({ id: 'vn-ecommerce-2025', area: 'commerce', jurisdiction: VN, title: 'Luật Thương mại điện tử', citation: 'Luật 122/2025/QH15',
    effective: '2026-07-01', status: 'in_force', replaces: ['vn-nd-52-2013'], topics: ['ecommerce', 'payment', 'personal_data'],
    rules: ['Thông tin minh bạch về người bán, giá đủ (gồm thuế, phí), điều kiện giao dịch, đổi trả; định danh người bán, người livestream bán hàng.',
      'Chuyển tiếp đến 30/06/2027 cho nền tảng đang hoạt động.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-nd-52-2013', area: 'commerce', jurisdiction: VN, title: 'Nghị định thương mại điện tử (cũ, kể cả NĐ 85/2021 sửa đổi)', citation: 'Nghị định 52/2013/NĐ-CP',
    effective: '2013-07-01', status: 'superseded', replaces: [], replaced_by: 'vn-ecommerce-2025', topics: ['ecommerce'],
    rules: ['Thay bằng Luật Thương mại điện tử từ 01/07/2026.'], verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'vn-consumer-2023', area: 'commerce', jurisdiction: VN, title: 'Luật Bảo vệ quyền lợi người tiêu dùng', citation: 'Luật 19/2023/QH15 (luật sửa đổi 4 luật thương mại, Quốc hội thông qua 13/11/2026, hiệu lực 01/07/2027)',
    effective: '2024-07-01', status: 'in_force', replaces: [], topics: ['ecommerce', 'ui', 'personal_data'],
    rules: ['Thông tin trung thực, đầy đủ về hàng hoá/dịch vụ và giá; không giao diện lừa dối, không ép mua kèm; hợp đồng mẫu rõ ràng; giải quyết khiếu nại.',
      'Từ 01/07/2027 (luật sửa đổi mới thông qua): khách hàng được đồng ý riêng từng mục đích và phạm vi thu thập, sử dụng dữ liệu; không đòi thông tin không cần cho giao dịch.'],
    verified_at: '2026-11-21', review_days: 180 }),
  S({ id: 'vn-e-transactions-2023', area: 'engineering', jurisdiction: VN, title: 'Luật Giao dịch điện tử', citation: 'Luật 20/2023/QH15, sửa đổi bởi Luật 60/2024, 116/2025, 148/2025 và Luật 20/2026/QH16 (hiệu lực 01/03/2027)',
    effective: '2024-07-01', status: 'in_force', replaces: [], topics: ['invoice', 'payment', 'engineering'],
    rules: ['Thông điệp dữ liệu, chữ ký điện tử, chứng từ điện tử có giá trị pháp lý khi bảo đảm toàn vẹn, xác thực, lưu trữ truy cập được.'],
    verified_at: '2026-11-21', review_days: 180 }),
  S({ id: 'vn-nd-52-2024', area: 'payment', jurisdiction: VN, title: 'Thanh toán không dùng tiền mặt', citation: 'Nghị định 52/2024/NĐ-CP (dự thảo sửa đổi đang lấy ý kiến, chưa ban hành)',
    effective: '2024-07-01', status: 'in_force', replaces: [], topics: ['payment'],
    rules: ['Trung gian thanh toán phải được cấp phép; không tự thu hộ/chi hộ tiền khách khi không có giấy phép; đối soát minh bạch.'],
    verified_at: '2026-11-21', review_days: 180 }),
  // ── Việt Nam: thuế, hoá đơn ───────────────────────────────────────────────────────────
  S({ id: 'vn-tax-admin-2025', area: 'invoice_tax', jurisdiction: VN, title: 'Luật Quản lý thuế 2025', citation: 'Luật 108/2025/QH15',
    effective: '2026-07-01', status: 'in_force', replaces: [], topics: ['invoice', 'payment'],
    rules: ['Hoá đơn điện tử theo Điều 26; hộ kinh doanh dùng hoá đơn điện tử từ 01/01/2026.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-nd-254-2026', area: 'invoice_tax', jurisdiction: VN, title: 'Nghị định về hoá đơn, chứng từ điện tử', citation: 'Nghị định 254/2026/NĐ-CP',
    effective: '2026-07-01', status: 'in_force', replaces: ['vn-nd-123-2020', 'vn-nd-70-2025'], topics: ['invoice', 'payment'],
    rules: ['Không sửa, xoá, lùi ngày hoá đơn đã phát hành: sai sót xử lý bằng hoá đơn điều chỉnh/thay thế đúng thủ tục.',
      'Đúng thời điểm lập hoá đơn, đúng thuế suất; không che giấu doanh thu; hoá đơn đặt in của cơ quan thuế hết giá trị từ 01/07/2026.',
      'Công văn hướng dẫn dựa trên Nghị định 123/2020 không còn tự động áp dụng; Thông tư 78/2021 cần kiểm tra lại hiệu lực.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-nd-123-2020', area: 'invoice_tax', jurisdiction: VN, title: 'Nghị định hoá đơn, chứng từ (cũ)', citation: 'Nghị định 123/2020/NĐ-CP',
    effective: '2022-07-01', status: 'superseded', replaces: [], replaced_by: 'vn-nd-254-2026', topics: ['invoice'],
    rules: ['Hết hiệu lực từ 01/07/2026.'], verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'vn-nd-70-2025', area: 'invoice_tax', jurisdiction: VN, title: 'Nghị định sửa đổi Nghị định 123 (cũ)', citation: 'Nghị định 70/2025/NĐ-CP',
    effective: '2025-06-01', status: 'superseded', replaces: [], replaced_by: 'vn-nd-254-2026', topics: ['invoice'],
    rules: ['Hết hiệu lực từ 01/07/2026.'], verified_at: '2026-11-18', review_days: 365 }),
  // ── Việt Nam: lưu trú ─────────────────────────────────────────────────────────────────
  S({ id: 'vn-tt-116-2026', area: 'hospitality', jurisdiction: VN, title: 'Thông báo lưu trú (sửa Luật Cư trú 118/2025/QH15)', citation: 'Thông tư 116/2026/TT-BCA',
    effective: '2026-07-01', status: 'in_force', replaces: [], topics: ['accommodation', 'personal_data'],
    rules: ['Thông báo lưu trú khách Việt Nam trước 23 giờ ngày đến (đến sau 23 giờ: trước 8 giờ sáng hôm sau), qua VNeID hoặc kênh điện tử.',
      'Thông tin: họ tên, ngày sinh, số định danh/hộ chiếu, lý do, thời gian, địa chỉ lưu trú; chỉ dùng cho mục đích này.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'vn-tt-87-2026', area: 'hospitality', jurisdiction: VN, title: 'Khai báo tạm trú người nước ngoài', citation: 'Thông tư 87/2026/TT-BCA',
    effective: '2026-07-24', status: 'in_force', replaces: [], topics: ['accommodation', 'personal_data'],
    rules: ['Khai báo tạm trú khách nước ngoài ngay khi đến, kể cả khách đặt qua nền tảng; phạt 8–12 triệu đồng khi bỏ sót từ 9 khách.'],
    verified_at: '2026-11-18', review_days: 90 }),
  // ── Liên minh châu Âu ─────────────────────────────────────────────────────────────────
  S({ id: 'eu-gdpr', area: 'privacy', jurisdiction: 'EU', title: 'GDPR', citation: 'Regulation (EU) 2016/679',
    effective: '2018-05-25', status: 'in_force', replaces: [], topics: ['personal_data', 'security', 'ecommerce'],
    rules: ['Áp dụng khi phục vụ khách ở EU (khách sạn đón khách châu Âu): cơ sở pháp lý, tối thiểu hoá, quyền chủ thể, privacy by design/default.',
      'Báo cáo vi phạm dữ liệu trong 72 giờ; chuyển dữ liệu khỏi EU cần cơ chế hợp lệ. Gói Digital Omnibus chỉ là đề xuất, chưa có hiệu lực.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'eu-ai-act', area: 'ai', jurisdiction: 'EU', title: 'EU AI Act (sửa bởi AI Omnibus 2026/1744)', citation: 'Regulation (EU) 2024/1689',
    effective: '2026-08-02', status: 'in_force', replaces: [], topics: ['ai', 'image'],
    rules: ['Minh bạch Điều 50 từ 02/08/2026: báo người dùng khi tương tác với AI, gắn dấu nội dung do AI tạo (ân hạn dấu nước đến 02/12/2026).',
      'Nghĩa vụ hệ thống rủi ro cao Phụ lục III từ 02/12/2027, Phụ lục I từ 02/08/2028.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'eu-cra', area: 'security', jurisdiction: 'EU', title: 'Cyber Resilience Act', citation: 'Regulation (EU) 2024/2847',
    effective: '2026-09-11', status: 'in_force', replaces: [], topics: ['security', 'engineering', 'mobile_app'],
    rules: ['Từ 11/09/2026: báo lỗ hổng bị khai thác/sự cố nghiêm trọng qua nền tảng ENISA: cảnh báo 24 giờ, thông báo 72 giờ, báo cáo cuối 14 ngày/1 tháng.',
      'Từ 11/12/2027: secure by design/default, SBOM, cập nhật bảo mật trong suốt vòng đời.'],
    verified_at: '2026-11-18', review_days: 90 }),
  S({ id: 'eu-nis2', area: 'security', jurisdiction: 'EU', title: 'NIS2', citation: 'Directive (EU) 2022/2555 (đề xuất sửa đổi COM(2026) 13 ngày 20/01/2026, chưa có hiệu lực)',
    effective: '2024-10-18', status: 'in_force', replaces: [], topics: ['security'],
    rules: ['Quản trị rủi ro an ninh mạng, an ninh chuỗi cung ứng, báo cáo sự cố theo mốc 24h/72h/1 tháng.'],
    verified_at: '2026-11-21', review_days: 180 }),
  S({ id: 'eu-eaa', area: 'accessibility', jurisdiction: 'EU', title: 'European Accessibility Act + EN 301 549', citation: 'Directive (EU) 2019/882',
    effective: '2025-06-28', status: 'in_force', replaces: [], topics: ['ui', 'image', 'ecommerce', 'mobile_app'],
    rules: ['Dịch vụ thương mại điện tử, đặt chỗ phải tiếp cận được theo EN 301 549 (đang chuyển sang WCAG 2.2 ở V4.1.1).'],
    verified_at: '2026-11-18', review_days: 180 }),
  // ── Hoa Kỳ ───────────────────────────────────────────────────────────────────────────
  S({ id: 'us-ccpa-regs-2026', area: 'privacy', jurisdiction: 'US', title: 'CCPA/CPRA regulations (California)', citation: 'Cal. Code Regs. tit. 11 §7000+',
    effective: '2026-01-01', status: 'in_force', replaces: [], topics: ['personal_data', 'ai'],
    rules: ['Đánh giá rủi ro từ 2026 (nộp xác nhận 01/04/2028); quyết định tự động (ADMT) từ 01/01/2027; kiểm toán an ninh mạng 2028–2030.'],
    verified_at: '2026-11-18', review_days: 180 }),
  S({ id: 'us-ada-title2', area: 'accessibility', jurisdiction: 'US', title: 'ADA Title II web rule', citation: '28 CFR part 35 subpart H',
    effective: '2027-04-26', status: 'upcoming', replaces: [], topics: ['ui'],
    rules: ['WCAG 2.1 AA cho dịch vụ công; hạn 26/04/2027 (≥50k dân) và 26/04/2028. Thực hành chung: dùng WCAG 2.2 AA.'],
    verified_at: '2026-11-18', review_days: 180 }),
  S({ id: 'us-nist-csf-2', area: 'security', jurisdiction: 'US', title: 'NIST Cybersecurity Framework 2.0 + SSDF', citation: 'NIST CSWP 29; SP 800-218 (Rev.1 / SSDF 1.2 mới ở bản dự thảo 17/12/2025)',
    effective: '2024-02-26', status: 'in_force', replaces: [], topics: ['security', 'engineering'],
    rules: ['Govern, Identify, Protect, Detect, Respond, Recover; phát triển an toàn (SSDF): rà soát mã, quản lý phụ thuộc, xử lý lỗ hổng.'],
    verified_at: '2026-11-21', review_days: 365 }),
  // ── Quốc tế: bảo mật, thanh toán, tiếp cận, thiết kế, kỹ thuật ─────────────────────────
  S({ id: 'owasp-top10-2025', area: 'security', jurisdiction: 'INTL', title: 'OWASP Top 10:2025', citation: 'OWASP Top 10 2025',
    effective: '2025-11-01', status: 'in_force', replaces: [], topics: ['security', 'engineering', 'payment', 'personal_data'],
    rules: ['A01 kiểm soát truy cập (gồm SSRF), A02 cấu hình sai, A03 chuỗi cung ứng phần mềm, A04 mã hoá, A05 injection,',
      'A06 thiết kế không an toàn, A07 xác thực, A08 toàn vẹn dữ liệu/phần mềm, A09 ghi nhật ký và cảnh báo, A10 xử lý ngoại lệ.'],
    verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'owasp-asvs-5', area: 'security', jurisdiction: 'INTL', title: 'OWASP ASVS 5.0 + MASVS (ứng dụng di động)', citation: 'ASVS 5.0.0',
    effective: '2025-05-30', status: 'in_force', replaces: [], topics: ['security', 'mobile_app', 'engineering'],
    rules: ['Kiểm tra bảo mật theo 17 nhóm ASVS (mức 2 cho dữ liệu cá nhân/tiền); app di động theo MASVS: không lưu bí mật trên máy, ghim kênh an toàn.'],
    verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'iso-27001-2022', area: 'security', jurisdiction: 'INTL', title: 'ISO/IEC 27001:2022, SOC 2', citation: 'ISO/IEC 27001:2022, sửa đổi Amd 1:2024 (nội dung biến đổi khí hậu)',
    effective: '2022-10-25', status: 'in_force', replaces: [], topics: ['security', 'engineering'],
    rules: ['Quản lý rủi ro an toàn thông tin, kiểm soát truy cập tối thiểu, sao lưu và khôi phục, quản lý thay đổi, ghi nhật ký có kiểm tra.'],
    verified_at: '2026-11-21', review_days: 365 }),
  S({ id: 'pci-dss-4', area: 'payment', jurisdiction: 'INTL', title: 'PCI DSS v4.0.1', citation: 'PCI DSS 4.0.1',
    effective: '2025-03-31', status: 'in_force', replaces: [], topics: ['payment', 'security'],
    rules: ['Không lưu số thẻ đầy đủ, CVV, dữ liệu dải từ; dùng cổng thanh toán/token hoá; MFA cho truy cập môi trường thẻ; quét lỗ hổng.'],
    verified_at: '2026-11-21', review_days: 365 }),
  S({ id: 'wcag-22', area: 'accessibility', jurisdiction: 'INTL', title: 'WCAG 2.2 (ISO/IEC 40500:2025)', citation: 'W3C WCAG 2.2',
    effective: '2025-10-21', status: 'in_force', replaces: [], topics: ['ui', 'image', 'mobile_app'],
    rules: ['Mức AA: tương phản ≥ 4.5:1, điều khiển được bằng bàn phím, tiêu điểm nhìn thấy và không bị che, vùng chạm ≥ 24px (khuyên 44px).',
      'Ảnh có văn bản thay thế; không chỉ dùng màu để truyền tải; nhãn rõ cho biểu mẫu; thông báo lỗi cụ thể.'],
    verified_at: '2026-11-18', review_days: 365 }),
  S({ id: 'design-systems', area: 'design', jurisdiction: 'INTL', title: 'Material Design 3, Apple Human Interface Guidelines, ISO 9241', citation: 'Material 3 (Expressive); Apple HIG; ISO 9241-110/210 (không xác nhận được ấn bản trên iso.org)',
    effective: '', status: 'in_force', replaces: [], topics: ['ui', 'mobile_app', 'image'],
    rules: ['Theo design system của dự án; nhất quán, phản hồi rõ, chống lỗi, hoàn tác được; hỗ trợ màn hình nhỏ, chế độ tối, safe-area.',
      'Ảnh: đúng tỉ lệ, nén hợp lý (WebP/AVIF), có alt; không dùng ảnh/biểu tượng không có quyền sử dụng; không giao diện lừa dối.'],
    verified_at: '2026-11-21', review_days: 365 }),
  S({ id: 'store-policies', area: 'design', jurisdiction: 'INTL', title: 'App Store Review Guidelines, Google Play policies', citation: 'Apple ASRG (bản cập nhật 16/10/2026); Google Play Developer Policy (cập nhật 04/2026)',
    effective: '', status: 'in_force', replaces: [], topics: ['mobile_app', 'payment', 'personal_data', 'ai'],
    rules: ['Nhãn quyền riêng tư/Data safety đúng thực tế; có xoá tài khoản trong app; thanh toán nội dung số theo quy định cửa hàng.'],
    verified_at: '2026-11-21', review_days: 180 }),
  S({ id: 'engineering-practice', area: 'engineering', jurisdiction: 'INTL', title: '12-Factor, SLSA, ISO/IEC 25010', citation: '12factor.net; SLSA v1.2 (Build và Source track); ISO/IEC 25010:2023',
    effective: '', status: 'in_force', replaces: [], topics: ['engineering', 'security'],
    rules: ['Cấu hình và bí mật ngoài mã; bản dựng truy được nguồn gốc; khoá phiên bản phụ thuộc; chất lượng theo ISO 25010 (bảo mật, tin cậy, dễ bảo trì).'],
    verified_at: '2026-11-21', review_days: 365 }),
  // Service management and request handling (RT-0234): how a request is accepted, decided and kept informed.
  S({ id: 'iso-20000-1-2018', area: 'engineering', jurisdiction: 'INTL', title: 'ISO/IEC 20000-1:2018 (quản lý dịch vụ CNTT)', citation: 'ISO/IEC 20000-1:2018, sửa đổi Amd 1:2024 (biến đổi khí hậu)',
    effective: '2018-09-15', status: 'in_force', replaces: [], topics: ['engineering'],
    rules: ['Mỗi yêu cầu được ghi nhận, phân loại, ưu tiên theo ảnh hưởng và mức khẩn, quyết định có người chịu trách nhiệm, theo dõi đến khi đóng.',
      'Người yêu cầu được báo khi tiếp nhận, khi quyết định, khi kế hoạch thay đổi và khi hoàn tất; thay đổi được đánh giá rủi ro trước khi làm.'],
    verified_at: '2026-11-21', review_days: 365 }),
  S({ id: 'itil-4', area: 'engineering', jurisdiction: 'INTL', title: 'ITIL 4 (thực hành Service Request, Change Enablement, Incident)', citation: 'ITIL 4 (2019); ITIL (Version 5) phát hành từ 2026 theo lộ trình, ITIL 4 vẫn dùng được',
    effective: '2019-02-28', status: 'in_force', replaces: [], topics: ['engineering'],
    rules: ['Yêu cầu chuẩn, rủi ro thấp được phê duyệt trước theo chính sách (tự động); yêu cầu thường/rủi ro cao cần người có thẩm quyền duyệt.',
      'Từ chối phải có lý do và hướng thay thế; người yêu cầu luôn biết trạng thái, ngày dự kiến và bước tiếp theo.'],
    verified_at: '2026-11-21', review_days: 365 }),
  S({ id: 'iso-10002-2018', area: 'commerce', jurisdiction: 'INTL', title: 'ISO 10002:2018 (xử lý khiếu nại, phản hồi khách hàng)', citation: 'ISO 10002:2018',
    effective: '2018-07-01', status: 'in_force', replaces: [], topics: ['engineering', 'ecommerce'],
    rules: ['Xác nhận đã nhận ngay, xử lý khách quan, minh bạch, đúng hạn; báo quyết định kèm lý do.',
      'Người yêu cầu có quyền đề nghị xem lại; việc xem lại do người khác (chủ dự án) quyết, không phải hệ thống đã từ chối.'],
    verified_at: '2026-11-21', review_days: 365 }),
  S({ id: 'iso-42001-2023', area: 'ai', jurisdiction: 'INTL', title: 'ISO/IEC 42001:2023 (hệ thống quản lý AI)', citation: 'ISO/IEC 42001:2023',
    effective: '2023-12-18', status: 'in_force', replaces: [], topics: ['ai'],
    rules: ['Quyết định do AI đưa ra phải được công bố là của AI, có lý do, được ghi nhật ký và có người giám sát có thể dừng/đảo ngược.',
      'Việc rủi ro cao (tiền, bảo mật, phân quyền, pháp lý, phát hành) không để AI tự quyết; đánh giá tác động và theo dõi sai sót của AI.'],
    verified_at: '2026-11-21', review_days: 365 }),
];
