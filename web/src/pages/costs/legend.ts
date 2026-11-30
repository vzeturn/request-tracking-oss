import type { Entry } from '../../i18n/entry';

/**
 * The "how it is calculated" lines (RT-1596). They live with the Costs page, not in the shared dictionary, so their
 * long text loads with the lazy Costs chunk instead of the initial bundle (performance budget).
 */
export const LEGEND = {
  labor: {
    en: 'Labour: the owner\'s real hours (review, test, decisions) × {rate}/hour. Standard rate {standard}/hour; the Acme promotion holds through {until}, standard again from the month after.',
    vi: 'Nhân công: số giờ thực của chủ dự án (xem xét, kiểm thử, quyết định) × {rate}/giờ. Giá chuẩn {standard}/giờ; khuyến mãi Acme đến hết {until}, sau đó về giá chuẩn.',
  },
  design: { en: 'Design: hours × {design}/hour.', vi: 'Thiết kế: số giờ × {design}/giờ.' },
  urgent: { en: 'Urgent requests (urgent priority, critical or blocker bug): hours at the rate ×1.2.', vi: 'Yêu cầu khẩn cấp (ưu tiên khẩn, lỗi critical/blocker): giờ tính theo đơn giá ×1.2.' },
  ai: { en: 'AI: billed by measured use, at most one Ultra plan per project per month. The AI shown on a request is its share of the AI line, never added again.', vi: 'AI: tính theo mức dùng đo được, mỗi dự án tối đa một gói Ultra/tháng. Phần AI ghi ở từng yêu cầu là phần của dòng AI, không cộng thêm.' },
  packages: { en: 'Packages: PDA Order is inside the SPA package, so SPA work is free and other work is billed per request. DevLibrary and Request Tracking are SR internal projects: counted for checking, not billed.', vi: 'Gói: PDA Order thuộc gói SPA, việc SPA miễn phí, việc ngoài gói tính theo từng yêu cầu. DevLibrary và Request Tracking là dự án nội bộ SR: ghi để đối chiếu, không tính.' },
  free: { en: 'Never billed: agent upgrades, internal administration (console, access, monitoring, backup, audit), and IIS-era functions or defects of PadOrder and Check-In.', vi: 'Không bao giờ tính: nâng cấp agent, quản trị nội bộ (console, phân quyền, giám sát, sao lưu, kiểm toán), chức năng và lỗi bản IIS của PadOrder, Check-In.' },
  infra: { en: 'Hosting (servers, storage, Cloudflare, Fly) is always billed; no package waives it.', vi: 'Hạ tầng (máy chủ, lưu trữ, Cloudflare, Fly) luôn tính, không gói nào miễn.' },
  services: { en: 'Third-party services are billed from real invoices. The 3% card fee is in the exchange rate; no management fee, no VAT.', vi: 'Dịch vụ bên thứ ba tính theo hóa đơn thật. Phí thẻ 3% đã gộp vào tỷ giá; không phí quản lý, không VAT.' },
} satisfies Record<string, Entry>;
export type LegendKey = keyof typeof LEGEND;
