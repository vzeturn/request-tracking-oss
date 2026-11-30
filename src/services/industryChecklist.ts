import type { Domain } from './demoCrawl';

/**
 * Industry feature checklist (RT-1407 slice 2, ADR 0152): what the leading products of each demo domain offer, as features
 * a crawl can see in UI labels (navigation, buttons, headings). The "function" dimension of the demo rubric is the share
 * found. A keyword matches a whole word or phrase of a label, case-insensitive, Vietnamese or English. The leaders and
 * sources behind each list are the designKnowledge industry entries (slice 3). The crawl sees only what the demo routes
 * show, so a missing feature may be a route the registry does not visit: the weekly filing fixes UI/UX first.
 */

export interface IndustryFeature { id: string; label: string; keywords: string[] }

export const INDUSTRY_FEATURES: Record<Domain, IndustryFeature[]> = {
  fnb_spa_pos: [
    { id: 'booking', label: 'Appointment booking', keywords: ['booking', 'appointment', 'appointments', 'book slot', 'đặt lịch', 'lịch hẹn'] },
    { id: 'resource_calendar', label: 'Staff and room calendar views', keywords: ['by therapist', 'by bed', 'by staff', 'therapist schedule', 'calendar', 'lịch làm việc'] },
    { id: 'walk_in_waitlist', label: 'Walk-ins and waitlist', keywords: ['walk-in', 'walk in', 'waitlist', 'khách vãng lai', 'danh sách chờ'] },
    { id: 'staff_roster', label: 'Staff roster and time clock', keywords: ['roster', 'clock in', 'ca làm', 'chấm công', 'xếp ca'] },
    { id: 'packages', label: 'Packages and memberships', keywords: ['package', 'packages', 'membership', 'gói', 'thẻ thành viên', 'liệu trình'] },
    { id: 'service_catalog', label: 'Service catalogue', keywords: ['services', 'service group', 'spa services', 'add service', 'dịch vụ'] },
    { id: 'payments', label: 'Integrated payments (cards, QR)', keywords: ['payments', 'payment', 'vietqr', 'qr', 'thanh toán'] },
    { id: 'deposits_noshow', label: 'Deposits and no-show protection', keywords: ['deposit', 'deposits', 'no-show', 'no-shows', 'awaiting deposit', 'đặt cọc'] },
    { id: 'cash_drawer', label: 'Shift cash drawer and Z report', keywords: ['cash declaration', 'opening float', 'z reports', 'z report', 'drawer', 'két', 'kết ca'] },
    { id: 'reports', label: 'Reports and analytics', keywords: ['reports', 'report', 'utilisation', 'utilization', 'revenue mix', 'báo cáo', 'doanh thu'] },
    { id: 'commission', label: 'Staff commission', keywords: ['commission', 'hoa hồng'] },
    { id: 'retention', label: 'Client retention and reviews', keywords: ['retention', 'ratings', 'reviews', 'loyalty', 'đánh giá', 'tích điểm'] },
    { id: 'inventory', label: 'Retail stock and supplies', keywords: ['supplies used', 'inventory', 'stock', 'tồn kho', 'vật tư'] },
    { id: 'multi_branch', label: 'Multi-branch management', keywords: ['branches', 'branch comparison', 'chi nhánh'] },
    { id: 'discounts', label: 'Discounts and voids with control', keywords: ['discounts', 'discount', 'void', 'giảm giá', 'huỷ món', 'hủy món'] },
    { id: 'data_export', label: 'Data export', keywords: ['export csv', 'export xlsx', 'export', 'xuất excel', 'xuất file'] },
  ],
  hotel_pms: [
    { id: 'reservations', label: 'Reservations', keywords: ['reservations', 'reservation', 'booking', 'đặt phòng'] },
    { id: 'room_rack', label: 'Front desk room rack / tape chart', keywords: ['reception', 'room rack', 'tape chart', 'room plan', 'lễ tân', 'sơ đồ phòng'] },
    { id: 'check_in_out', label: 'Check-in and check-out', keywords: ['check-in', 'check in', 'check-out', 'check out', 'nhận phòng', 'trả phòng'] },
    { id: 'arrivals', label: 'Arrivals and departures lists', keywords: ['arrivals', 'departures', 'khách đến', 'khách đi'] },
    { id: 'availability', label: 'Availability', keywords: ['free rooms', 'availability', 'phòng trống'] },
    { id: 'housekeeping', label: 'Housekeeping and room status', keywords: ['housekeeping', 'room status', 'buồng phòng', 'dọn phòng'] },
    { id: 'folio', label: 'Guest folio and billing', keywords: ['folio', 'billing', 'invoice', 'hóa đơn', 'hoá đơn'] },
    { id: 'rates', label: 'Rate plans', keywords: ['rate plan', 'rates', 'rate code', 'giá phòng'] },
    { id: 'channel_manager', label: 'Channel manager / OTA', keywords: ['channel manager', 'channels', 'ota', 'kênh bán'] },
    { id: 'night_audit', label: 'Night audit / end of day', keywords: ['night audit', 'end of day', 'kiểm toán đêm', 'chốt ngày'] },
    { id: 'general_ledger', label: 'General ledger', keywords: ['chart of accounts', 'general ledger', 'gl', 'sổ cái', 'hệ thống tài khoản'] },
    { id: 'ar_ap', label: 'Receivables and payables', keywords: ['ageing', 'aging', 'receivable', 'payable', 'công nợ'] },
    { id: 'cash_bank', label: 'Cash and bank', keywords: ['cash', 'bank', 'cash & bank', 'quỹ', 'ngân hàng'] },
    { id: 'reports', label: 'Dashboard and reports', keywords: ['dashboard', 'reports', 'report', 'báo cáo'] },
    { id: 'guest_profiles', label: 'Guest profiles', keywords: ['guest profile', 'guest profiles', 'profiles', 'hồ sơ khách'] },
    { id: 'groups', label: 'Groups and allotments', keywords: ['group', 'groups', 'allotment', 'block', 'khách đoàn'] },
  ],
  online_checkin: [
    { id: 'booking_lookup', label: 'Find the booking', keywords: ['find your booking', 'find my booking', 'confirmation number', 'tìm đặt phòng', 'mã đặt phòng'] },
    { id: 'id_capture', label: 'ID / passport capture', keywords: ['passport', 'id card', 'scan', 'hộ chiếu', 'cccd', 'giấy tờ'] },
    { id: 'registration', label: 'Guest registration form', keywords: ['registration', 'guest details', 'your details', 'đăng ký', 'thông tin khách'] },
    { id: 'e_signature', label: 'Electronic signature', keywords: ['signature', 'sign here', 'chữ ký', 'ký tên'] },
    { id: 'payment', label: 'Online payment or pre-authorisation', keywords: ['pay', 'payment', 'pay now', 'deposit', 'thanh toán'] },
    { id: 'upsell', label: 'Upsells and add-ons', keywords: ['upgrade', 'add-on', 'add-ons', 'extras', 'nâng hạng', 'dịch vụ thêm'] },
    { id: 'arrival_time', label: 'Arrival time', keywords: ['arrival time', 'eta', 'giờ đến'] },
    { id: 'kiosk', label: 'Lobby kiosk mode', keywords: ['kiosk'] },
    { id: 'multilingual', label: 'Language choice', keywords: ['en', 'vi', 'english', 'tiếng việt', 'language', 'ngôn ngữ'] },
    { id: 'privacy_consent', label: 'Privacy notice and consent', keywords: ['privacy', 'privacy notice', 'consent', 'quyền riêng tư', 'đồng ý'] },
    { id: 'digital_key', label: 'Digital key / room ready notice', keywords: ['digital key', 'mobile key', 'room ready', 'chìa khóa', 'chìa khoá'] },
    { id: 'messaging', label: 'Guest messaging', keywords: ['message', 'messages', 'chat', 'tin nhắn'] },
    { id: 'express_checkout', label: 'Express check-out', keywords: ['check-out', 'checkout', 'express check-out', 'trả phòng'] },
  ],
  other: [],
};

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const patterns = new Map<string, RegExp>();
function patternOf(keyword: string): RegExp {
  let re = patterns.get(keyword);
  if (!re) {
    re = new RegExp(`(^|[^\\p{L}\\p{N}])${escape(keyword.normalize('NFC').toLowerCase())}(?=$|[^\\p{L}\\p{N}])`, 'u');
    patterns.set(keyword, re);
  }
  return re;
}

/** Which checklist features the labels show, each with the first label that showed it. */
export function matchFeatures(domain: Domain, labels: string[]): { found: Array<{ id: string; evidence: string }>; missing: string[] } {
  const clean = labels.map((l) => ({ raw: l, text: l.normalize('NFC').toLowerCase() }));
  const found: Array<{ id: string; evidence: string }> = [];
  const missing: string[] = [];
  for (const feature of INDUSTRY_FEATURES[domain]) {
    const hit = clean.find((label) => feature.keywords.some((k) => patternOf(k).test(label.text)));
    if (hit) found.push({ id: feature.id, evidence: hit.raw });
    else missing.push(feature.id);
  }
  return { found, missing };
}

export const featureOf = (domain: Domain, id: string): IndustryFeature | undefined => INDUSTRY_FEATURES[domain].find((f) => f.id === id);
