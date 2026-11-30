import type { Domain } from '../services/demoCrawl';
import type { Knowledge } from './designKnowledge';

/**
 * Industry benchmarks (RT-1407 slice 3, ADR 0152): the 3-5 leading products of each demo domain, each with the product page
 * it was checked against and the checklist features (src/services/industryChecklist.ts) it is known for. They sit in the
 * design knowledge catalogue under area "industry", so the weekly review lists them when due; their review period is the
 * runtime setting demo_growth.benchmark_review_days (review_days here is the default). The weekly demo filing quotes the
 * leaders that offer a feature a demo lacks. Page claims were checked on verified_at; a page that moves is a review item.
 */

const VERIFIED = '2026-11-27';
const REVIEW_DAYS = 90;
type Benchmark = Omit<Knowledge, 'area' | 'verified_at' | 'review_days'> & { domain: Domain; features: string[] };

const LEADERS: Benchmark[] = [
  // Hotel PMS
  { id: 'opera-cloud', domain: 'hotel_pms', title: 'Oracle OPERA Cloud PMS', source: 'https://www.oracle.com/hospitality/hotel-property-management/',
    principles: 'Chuẩn của các chuỗi khách sạn lớn: đặt phòng, phòng trống, nhận/trả phòng, danh sách khách đến, buồng phòng, folio, giá phòng, hồ sơ khách và khách đoàn, công nợ phải thu, chốt ngày (end-of-day), báo cáo.',
    features: ['reservations', 'check_in_out', 'arrivals', 'availability', 'housekeeping', 'folio', 'rates', 'night_audit', 'ar_ap', 'reports', 'guest_profiles', 'groups'] },
  { id: 'mews-pms', domain: 'hotel_pms', title: 'Mews PMS', source: 'https://www.mews.com/en/property-management-system',
    principles: 'PMS đám mây hiện đại: lịch phòng dạng timeline, buồng phòng thời gian thực, thanh toán tích hợp, kế toán và công nợ, channel manager, hồ sơ khách; lễ tân ít bước, khách tự phục vụ.',
    features: ['reservations', 'room_rack', 'check_in_out', 'availability', 'housekeeping', 'folio', 'rates', 'channel_manager', 'general_ledger', 'ar_ap', 'cash_bank', 'reports', 'guest_profiles', 'groups'] },
  { id: 'apaleo', domain: 'hotel_pms', title: 'apaleo (PMS mở, API-first)', source: 'https://apaleo.com/',
    principles: 'Mọi chức năng có API công khai và kho ứng dụng; đặt phòng, giá, folio, khách đoàn, xử lý no-show tự động, kế toán; giao diện gọn, nhiều ngôn ngữ.',
    features: ['reservations', 'room_rack', 'check_in_out', 'rates', 'folio', 'groups', 'general_ledger'] },
  { id: 'ezcloud', domain: 'hotel_pms', title: 'ezCloud (PMS phổ biến tại Việt Nam)', source: 'https://ezcloud.vn/',
    principles: 'Chuẩn quen thuộc với khách sạn Việt Nam: sơ đồ phòng ở lễ tân, đặt phòng, folio và hóa đơn, kết nối kênh OTA, giá phòng, báo cáo; tiếng Việt và tiếng Anh.',
    features: ['reservations', 'room_rack', 'check_in_out', 'folio', 'channel_manager', 'rates', 'reports'] },

  // F&B, spa and salon POS
  { id: 'zenoti', domain: 'fnb_spa_pos', title: 'Zenoti (spa, salon, wellness)', source: 'https://www.zenoti.com/',
    principles: 'Lịch hẹn theo nhân viên và phòng, danh sách chờ, gói và thẻ thành viên, hoa hồng và lương, tồn kho, đặt cọc chống no-show, tích điểm và đánh giá, quản lý nhiều chi nhánh.',
    features: ['booking', 'resource_calendar', 'walk_in_waitlist', 'staff_roster', 'packages', 'service_catalog', 'payments', 'deposits_noshow', 'reports', 'commission', 'retention', 'inventory', 'multi_branch'] },
  { id: 'mindbody', domain: 'fnb_spa_pos', title: 'Mindbody (wellness, spa)', source: 'https://www.mindbodyonline.com/',
    principles: 'Đặt lịch và lịch nhân viên, lương, gói và thẻ thành viên, thanh toán, chống no-show, tiếp thị và tích điểm, báo cáo nhiều địa điểm, xuất dữ liệu.',
    features: ['booking', 'resource_calendar', 'staff_roster', 'packages', 'payments', 'deposits_noshow', 'reports', 'retention', 'multi_branch', 'data_export'] },
  { id: 'fresha', domain: 'fnb_spa_pos', title: 'Fresha', source: 'https://www.fresha.com/',
    principles: 'Đặt lịch trực tuyến 24/7 ít bước trên điện thoại, lịch theo nhân viên, nhắc lịch tự động, danh mục dịch vụ, thanh toán tích hợp, đánh giá của khách, nhiều địa điểm.',
    features: ['booking', 'resource_calendar', 'service_catalog', 'payments', 'retention', 'multi_branch'] },
  { id: 'square-pos', domain: 'fnb_spa_pos', title: 'Square POS và Square Appointments', source: 'https://squareup.com/us/en/point-of-sale',
    principles: 'Thu ngân nhanh trên máy tính bảng, két tiền theo ca, giảm giá có kiểm soát, tồn kho, ca làm của nhân viên, báo cáo và xuất dữ liệu; Appointments thêm đặt lịch, đặt cọc chống no-show, danh sách chờ.',
    features: ['booking', 'walk_in_waitlist', 'staff_roster', 'packages', 'payments', 'deposits_noshow', 'cash_drawer', 'reports', 'retention', 'inventory', 'multi_branch', 'discounts', 'data_export'] },
  { id: 'kiotviet', domain: 'fnb_spa_pos', title: 'KiotViet (POS phổ biến tại Việt Nam)', source: 'https://www.kiotviet.vn/',
    principles: 'Chuẩn quen thuộc với cửa hàng Việt Nam: bán hàng nhanh, khuyến mãi, hoa hồng nhân viên, nhiều chi nhánh, báo cáo doanh thu nhanh; giao diện tiếng Việt.',
    features: ['payments', 'discounts', 'commission', 'multi_branch', 'reports'] },

  // Online check-in
  { id: 'canary', domain: 'online_checkin', title: 'Canary Technologies (check-in không tiếp xúc)', source: 'https://www.canarytechnologies.com/',
    principles: 'Check-in trên điện thoại trước khi đến: tìm đặt phòng, chụp giấy tờ, phiếu đăng ký ký điện tử, đặt cọc, bán thêm, giờ đến, chìa khóa di động, nhắn tin với khách, đăng ký bằng máy tính bảng tại quầy, trả phòng không tiếp xúc.',
    features: ['booking_lookup', 'id_capture', 'registration', 'e_signature', 'payment', 'upsell', 'arrival_time', 'kiosk', 'multilingual', 'digital_key', 'messaging', 'express_checkout'] },
  { id: 'chekin', domain: 'online_checkin', title: 'Chekin', source: 'https://chekin.com/en/',
    principles: 'Xác minh danh tính và giấy tờ tự động, chữ ký số, khai báo lưu trú với cơ quan chức năng, tuân thủ GDPR, thanh toán và đặt cọc, bán thêm, chìa khóa số; nhiều ngôn ngữ.',
    features: ['booking_lookup', 'id_capture', 'registration', 'e_signature', 'payment', 'upsell', 'multilingual', 'privacy_consent', 'digital_key'] },
  { id: 'mews-guest', domain: 'online_checkin', title: 'Mews Guest Experience (online check-in, kiosk)', source: 'https://www.mews.com/en/products/guest-experience',
    principles: 'Check-in trực tuyến và kiosk tự phục vụ nối thẳng PMS, giờ đến, thanh toán lưu thẻ, bán thêm, chìa khóa số, nhắn tin, trả phòng nhanh; hành trình không tiếp xúc từ đầu đến cuối, nhiều ngôn ngữ.',
    features: ['registration', 'payment', 'upsell', 'arrival_time', 'kiosk', 'multilingual', 'privacy_consent', 'digital_key', 'messaging', 'express_checkout'] },
];

export const INDUSTRY_BENCHMARKS: Knowledge[] = LEADERS.map((b) => ({ ...b, area: 'industry', verified_at: VERIFIED, review_days: REVIEW_DAYS }));

export interface BenchmarkRef { id: string; title: string; source: string; covers: string[] }

/**
 * The leaders of a domain to quote for some features: those offering the most of them first (ties keep catalogue order),
 * each with the features it covers. With no features, the domain's leaders in catalogue order.
 */
export function benchmarksFor(domain: Domain, features: string[] = [], max = 3): BenchmarkRef[] {
  const wanted = new Set(features);
  const refs = INDUSTRY_BENCHMARKS.filter((b) => b.domain === domain).map((b) => ({
    id: b.id, title: b.title, source: b.source, covers: (b.features ?? []).filter((f) => wanted.has(f)),
  }));
  const ranked = wanted.size ? refs.filter((r) => r.covers.length > 0).sort((a, b) => b.covers.length - a.covers.length) : refs;
  return ranked.slice(0, Math.max(0, max));
}
