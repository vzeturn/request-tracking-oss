import { requestCode } from '../shared';
import { ACCEPT_SYSTEM } from './acceptPrompt';
import { untrusted } from './untrusted';

/**
 * RT-1621 (ADR 0168): the verify pass after the hub deployed its own merge. The same independent acceptance checker as
 * the AI acceptance check (ACCEPT_SYSTEM, its JSON verdict), told that nobody has checked yet: it checks each criterion
 * on the running product itself, through read-only tools and the public pages the hub fetched, and writes every
 * evidence as "where checked -> what seen".
 */

export const SHIP_VERIFY_RULES = `
Lượt này khác lượt nghiệm thu thường: AI hub vừa tự triển khai bản merge của chính nó và CHƯA ai kiểm tra. Không có lời tự kiểm tra của nhóm làm để tin theo.
- Tự kiểm tra từng tiêu chí trên sản phẩm đang chạy: công cụ đọc của bảng quản trị (nếu có), read_repo_changes cho PR và commit, và các trang công khai hub đã đọc sẵn bên dưới. Chỉ ĐỌC.
- Với mỗi tiêu chí "met", "evidence" viết đúng một dòng dạng "<nơi kiểm> -> <điều thấy>", ví dụ "GET https://ví-dụ/health/version -> commit abc1234 đang chạy" hoặc "công cụ tenants_list -> có 3 khách sạn, đúng như tiêu chí".
- Không thấy tận mắt thì không ghi "met". Tiêu chí cần thiết bị, máy in, dữ liệu thật của khách hay thao tác tại chỗ: "external", provider partner (người gửi) hoặc owner.`;

export const SHIP_VERIFY_SYSTEM = `${ACCEPT_SYSTEM}\n${SHIP_VERIFY_RULES}`;

export interface ShipVerifySource {
  request: { id: number; title: string; description: string; expected_behavior: string; acceptance_criteria: string };
  pr_url: string; merge_sha: string; files: readonly string[];
  version_url: string; version_body: string;
  pages: ReadonlyArray<{ url: string; status: number; text: string }>;
  tests: { command: string; passed: number; failed: number } | null;
}

const clip = (value: unknown, max: number): string => String(value ?? '').trim().slice(0, max);

/** Visible text of an HTML page, short: tags, scripts and styles dropped, whitespace folded. */
export function pageText(html: string, max = 6000): string {
  return html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** The cacheable request prefix and the deployment prompt; everything not written by the hub is framed as data. */
export function composeShipVerify(src: ShipVerifySource): { system: string; prefix: string; prompt: string } {
  const r = src.request;
  const fields = [`# Yêu cầu ${requestCode(r.id)}: ${clip(r.title, 300)}`];
  if (clip(r.description, 10)) fields.push('## Mô tả', clip(r.description, 4000));
  if (clip(r.expected_behavior, 10)) fields.push('## Kết quả mong muốn', clip(r.expected_behavior, 4000));
  fields.push('## Tiêu chí nghiệm thu', clip(r.acceptance_criteria, 4000) || '(không ghi)');
  const prefix = untrusted('request', fields.join('\n'));
  const lines = [
    '# Bản AI hub vừa triển khai',
    `- Pull request: ${clip(src.pr_url, 300) || '(không rõ)'}`,
    `- Merge commit: ${clip(src.merge_sha, 40)}`,
    '- Tệp đã đổi:', untrusted('files', src.files.slice(0, 60).map((f) => `- ${clip(f, 300)}`).join('\n') || '(không rõ)'),
    `## Phiên bản đang chạy (GET ${src.version_url})`, untrusted('version', clip(src.version_body, 2000)),
    '## Kết quả kiểm thử của cổng triển khai',
    src.tests ? `- ${clip(src.tests.command, 300)}: ${src.tests.passed} đạt, ${src.tests.failed} lỗi` : '- (cổng không in tóm tắt kiểm thử)',
  ];
  if (src.pages.length) {
    lines.push('## Trang công khai hub đã đọc (GET, sau khi triển khai)');
    for (const page of src.pages) lines.push(`### ${page.url} (HTTP ${page.status})`, untrusted('page', page.text));
  }
  lines.push('Kiểm từng tiêu chí theo đúng thứ tự, rồi trả JSON.');
  return { system: SHIP_VERIFY_SYSTEM, prefix, prompt: lines.join('\n') };
}
