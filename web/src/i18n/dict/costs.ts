import { WAIVE_REASON_VI, type WaiveReason } from '@shared';
import { section, type Entry } from '../entry';

/** English names of the waiver rules; the Vietnamese is the one the invoice prints (src/shared.ts). */
const REASON_EN: Record<WaiveReason, string> = {
  spa_package: 'In the SPA package',
  pda_regression: 'IIS/PDA regression, not billed',
  admin_internal: 'Internal administration',
  agent_upgrade: 'Agent upgrade',
  sr_internal: 'SR internal project',
  package_project: 'In the development package',
  logged_free: 'Logged at 0 VND, not billed',
};

/** The cost statement (RT-1596): summary equation, per-project statement table, reconciliation and the "how" legend. */
export const costs = {
  ...section('cost.reason', REASON_EN, WAIVE_REASON_VI),
  'cost.kpiGross': { en: 'Total value', vi: 'Tổng giá trị' },
  'cost.kpiWaived': { en: 'Waived (package / policy)', vi: 'Được miễn (gói/chính sách)' },
  'cost.kpiPay': { en: 'To pay', vi: 'Phải trả' },
  'cost.equation': { en: 'Total value minus waived equals to pay', vi: 'Tổng giá trị trừ được miễn bằng phải trả' },
  'cost.groupProjects': { en: 'Projects', vi: 'Dự án' },
  'cost.colItem': { en: 'Item', vi: 'Khoản' },
  'cost.colDetail': { en: 'Description', vi: 'Diễn giải' },
  'cost.colQty': { en: 'Qty × unit price', vi: 'SL × Đơn giá' },
  'cost.colAmount': { en: 'Amount', vi: 'Thành tiền' },
  'cost.colStatus': { en: 'Status', vi: 'Trạng thái' },
  'cost.colReason': { en: 'Waiver reason', vi: 'Lý do miễn' },
  'cost.st.charged': { en: 'Billed', vi: 'Tính phí' },
  'cost.st.free': { en: 'Free', vi: 'Miễn phí' },
  'cost.st.partial': { en: 'Partly free', vi: 'Miễn một phần' },
  'cost.infraAlways': { en: 'Hosting is always billed', vi: 'Hạ tầng luôn tính' },
  'cost.aiIncluded': { en: 'already in the AI line', vi: 'đã gồm trong dòng AI' },
  'cost.aiInAmount': { en: 'included in the amount', vi: 'đã tính trong thành tiền' },
  'cost.fixedPart': { en: 'fixed amount', vi: 'khoản trọn gói' },
  'cost.requestsHead': { en: 'Requests', vi: 'Các yêu cầu' },
  'cost.subWaived': { en: 'Waived', vi: 'Được miễn' },
  'cost.recon': { en: 'Reconciliation', vi: 'Đối chiếu' },
  'cost.reconOk': { en: 'Adds up', vi: 'Khớp' },
  'cost.reconOff': { en: 'Off by {diff}', vi: 'Lệch {diff}' },
  'cost.reconProjects': { en: 'Projects to pay', vi: 'Dự án phải trả' },
  'cost.reconTotal': { en: 'Total to pay', vi: 'Tổng phải trả' },
  'cost.reconProject': { en: '{name}: rows add up to {rows}, project total {total}', vi: '{name}: các dòng cộng lại {rows}, tổng dự án {total}' },
  'cost.reconWarn': { en: 'Some figures do not add up: report it before paying or issuing the invoice.', vi: 'Có số không khớp: báo lại trước khi thanh toán hoặc lập hóa đơn.' },
  'cost.howTitle': { en: 'How it is calculated', vi: 'Cách tính' },
} satisfies Record<string, Entry>;
