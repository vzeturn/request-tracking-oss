// Orca F2 (RT-1536): element evidence. PII redaction is the risk floor, so most cases here are about what never reaches storage.
// Every name, address and number below is invented for the test; none is a real guest.
import { describe, expect, it } from 'vitest';
import {
  ELEMENT_HTML_MAX_BYTES, ORCA_F2_KEY, elementHosts, f2Active, redactElementHtml, sanitizeCapture, storeElementEvidence,
  type ElementCapture,
} from '../../src/services/elementEvidence';
import { criterionItems, elementItems, toItem } from '../../src/shared';
import { createRequest, getRequest } from '../../src/services/requests';
import { act } from '../../src/services/workflow';
import { AGENT, FEATURE, OWNER, PARTNER, VIEWER, ctxOf } from '../d1';
import { loopEnv, raw } from '../acceptKit';

const ORIGIN = 'https://pda.example.test';
const NOW = Date.parse('2026-11-28T10:00:00.000Z');
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

const capture = (patch: Partial<ElementCapture> = {}): ElementCapture => ({
  selector: 'main > table.guests > tbody > tr:nth-child(2)',
  html: '<tr class="guest-row"><td>Trần Thị Mai</td><td>mai.tran@example.com</td><td>0912 345 678</td></tr>',
  style: { color: 'rgb(20, 20, 20)', 'font-family': 'Be Vietnam Pro, sans-serif', 'background-color': 'rgb(255, 255, 255)' },
  box: { x: 12, y: 340.5, w: 800, h: 44 },
  pngBase64: b64(PNG),
  ...patch,
});

function setFlag(env: ReturnType<typeof loopEnv>, value: string, updatedAt = new Date(NOW).toISOString()): void {
  raw(env).prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(ORCA_F2_KEY, value, updatedAt);
}
function setHosts(env: ReturnType<typeof loopEnv>, project: string, value: string): void {
  raw(env).prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(`ui_hosts:${project}`, value, '2026-11-28T00:00:00.000Z');
}
async function ready(): Promise<{ env: ReturnType<typeof loopEnv>; id: number }> {
  const env = loopEnv();
  setFlag(env, 'on');
  setHosts(env, 'pad-order', `${ORIGIN}, https://staging.pda.example.test`);
  const created = await createRequest(ctxOf(env, PARTNER), FEATURE);
  return { env, id: created.id };
}

describe('element evidence redaction (Orca F2)', () => {
  it('redacts_emails_phones_and_secret_patterns_from_html', () => {
    const html = '<div data-contact="lan.nguyen@example.org" title="Gọi +84 912 345 678">' +
      'Email: lan.nguyen@example.org, phone 0987654321, hotline (028) 3823 4567' +
      '<a href="mailto:lan.nguyen@example.org?subject=x">mail</a>' +
      '<span>token=abcd1234efgh5678 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl sk-ant-api03-FAKEFAKEFAKEFAKE</span>' +
      '<code>ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 AKIAABCDEFGHIJKLMNOP</code></div>';
    const out = redactElementHtml(html);
    expect(out).not.toMatch(/lan\.nguyen|example\.org/);
    expect(out).not.toMatch(/912 345 678|0987654321|3823 4567/);
    expect(out).not.toMatch(/abcd1234efgh5678|eyJhbGci|sk-ant-api03|ghp_ABCDEF|AKIAABCDEFGHIJKLMNOP/);
    expect(out).toContain('[email]');
    expect(out).toContain('[phone]');
    expect(out).toContain('<div');
  });

  it('redacts guest names in text and human-facing attributes but keeps class, id and style', () => {
    const html = '<td class="guest-name" id="row-2" style="font-family: Be Vietnam Pro">Nguyễn Văn An</td>' +
      '<img alt="Ảnh của Lê Hoàng Phúc" src="/a.png"><span aria-label="PHAM MINH TUAN">PHAM MINH TUAN</span>';
    const out = redactElementHtml(html);
    expect(out).not.toMatch(/Nguyễn Văn An|Lê Hoàng Phúc|PHAM MINH TUAN/);
    expect(out).toContain('class="guest-name"');
    expect(out).toContain('id="row-2"');
    expect(out).toContain('font-family: Be Vietnam Pro');
  });

  it('removes what people typed: input values, textarea and select contents, scripts and comments', () => {
    const html = '<form><input name="guest" value="Đỗ Thu Hà"><input type="hidden" value=\'CCCD 001203004567\'>' +
      '<textarea>Phòng 1203, khách Vũ Thị Hằng</textarea><select><option selected>Ms Hằng</option></select>' +
      '<script>window.secret = "x"</script><!-- Bùi Quang Huy --></form>';
    const out = redactElementHtml(html);
    expect(out).not.toMatch(/Đỗ Thu Hà|001203004567|Vũ Thị Hằng|Hằng|secret|Bùi Quang Huy/);
    expect(out).toContain('<input name="guest">');
    expect(out).toContain('<textarea></textarea>');
  });

  it('masks every text inside an element marked as personal data, whatever it looks like', () => {
    const html = '<div><span class="guest-email">anything at all</span><p data-pii>room 12 note</p><b>Check-in</b></div>';
    const out = redactElementHtml(html);
    expect(out).not.toMatch(/anything at all|room 12 note/);
    expect(out).toContain('Check-in');
  });

  it('redacts names and contacts hidden in data attributes, unquoted values, entities and odd casing', () => {
    const html = '<DIV data-guest-name="Hoàng Lan" data-note="Phạm Thị Thu" data-mail=an&#64;example.com TITLE=\'Hồ Ngọc Hà\'>' +
      '<INPUT VALUE="Lý Thanh Bình"><select><option>Trịnh Công Sơn<option>Đặng Thái Sơn</select>' +
      '<p>liên hệ an&#x40;example.com hoặc 09&#56;7654321</p><input value=unquoted-secret-value></DIV>';
    const out = redactElementHtml(html);
    expect(out).not.toMatch(/Hoàng Lan|Phạm Thị Thu|an@example|example\.com|Hồ Ngọc Hà|Lý Thanh Bình|Trịnh Công Sơn|Đặng Thái Sơn|0987654321|unquoted-secret-value/);
    expect(out).toContain('data-guest-name="[redacted]"');
  });

  it('keeps an element unmasked when nothing marks it, so the evidence still says what the page showed', () => {
    const out = redactElementHtml('<button class="btn primary" type="submit">Lưu thay đổi</button>');
    expect(out).toBe('<button class="btn primary" type="submit">Lưu thay đổi</button>');
  });

  it('truncates_html_to_8kb', () => {
    const html = `<ul>${'<li class="x">ô mục</li>'.repeat(2000)}</ul>`;
    const out = redactElementHtml(html);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(ELEMENT_HTML_MAX_BYTES);
    expect(ELEMENT_HTML_MAX_BYTES).toBe(8 * 1024);
    expect(out.endsWith('…')).toBe(true);
  });

  it('redacts the selector and style values too, and refuses input that is not a capture', () => {
    const clean = sanitizeCapture(capture({
      selector: '#guest-hoa.tran@example.com > td',
      style: { content: '"call 0912345678"', color: 'red', ['x'.repeat(80)]: 'y', 'background-image': 'url(https://cdn.example.test/a.png?sig=abcdef1234567890abcdef)' },
    }));
    expect(clean.selector).not.toContain('example.com');
    expect(clean.style.content).not.toContain('0912345678');
    expect(clean.style.color).toBe('red');
    expect(Object.keys(clean.style)).not.toContain('x'.repeat(80));
    expect(clean.style['background-image']).not.toContain('sig=');
    expect(() => sanitizeCapture({ selector: '', html: '<b>x</b>', style: {}, box: { x: 0, y: 0, w: 1, h: 1 }, pngBase64: '' })).toThrow(/selector/);
    expect(() => sanitizeCapture(capture({ box: { x: Number.NaN, y: 0, w: 1, h: 1 } }))).toThrow(/box/);
    expect(() => sanitizeCapture(capture({ html: 'a'.repeat(70 * 1024) }))).toThrow(/HTML/);
  });
});

describe('orca_f2_enabled setting', () => {
  it('is off by default and for anything it cannot read', () => {
    expect(f2Active('', '', NOW)).toBe(false);
    expect(f2Active('off', '2026-11-28T00:00:00Z', NOW)).toBe(false);
    expect(f2Active('maybe', '2026-11-28T00:00:00Z', NOW)).toBe(false);
  });
  it('turned on without a date expires 30 days after it was set', () => {
    expect(f2Active('on', '2026-11-20T00:00:00Z', NOW)).toBe(true);
    expect(f2Active('1', '2026-10-01T00:00:00Z', NOW)).toBe(false);
  });
  it('can carry its own expiry as an ISO time', () => {
    expect(f2Active('2026-12-31T23:59:59+07:00', '2026-11-01T00:00:00Z', NOW)).toBe(true);
    expect(f2Active('2026-11-27T00:00:00Z', '2026-11-01T00:00:00Z', NOW)).toBe(false);
  });
});

describe('storeElementEvidence', () => {
  it('stores a redacted element item with its PNG and get_request shows it', async () => {
    const { env, id } = await ready();
    const item = await storeElementEvidence(id, capture(), { ctx: ctxOf(env, PARTNER), origin: ORIGIN });
    expect(item.kind).toBe('element');
    expect(item.element!.html).not.toMatch(/Trần Thị Mai|mai\.tran|0912 345 678/);
    expect(item.element!.origin).toBe(ORIGIN);
    expect(item.attachment_ids).toHaveLength(1);
    const detail = await getRequest(ctxOf(env, AGENT), id);
    const stored = elementItems(detail.evidence_items);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.element!.selector).toBe(capture().selector);
    expect(detail.attachments.map((f) => f.id)).toContain(item.attachment_ids[0]);
    expect(criterionItems(detail.evidence_items)).toHaveLength(0);
    const rawRow = raw(env).prepare('SELECT evidence_items FROM requests WHERE id = ?').get(id) as { evidence_items: string };
    expect(rawRow.evidence_items).not.toMatch(/Trần Thị Mai|mai\.tran@example\.com|0912 345 678/);
  });

  it('stores without a picture when the page could not draw one', async () => {
    const { env, id } = await ready();
    const item = await storeElementEvidence(id, capture({ pngBase64: '' }), { ctx: ctxOf(env, OWNER), origin: ORIGIN });
    expect(item.attachment_ids).toEqual([]);
  });

  it('is refused while the setting is off or expired', async () => {
    const { env, id } = await ready();
    setFlag(env, 'off');
    await expect(storeElementEvidence(id, capture(), { ctx: ctxOf(env, PARTNER), origin: ORIGIN })).rejects.toMatchObject({ status: 403 });
    setFlag(env, 'on', '2026-01-01T00:00:00.000Z');
    await expect(storeElementEvidence(id, capture(), { ctx: ctxOf(env, PARTNER), origin: ORIGIN })).rejects.toMatchObject({ status: 403 });
  });

  it('only accepts pages on hosts the project registered in ui_hosts', async () => {
    const { env, id } = await ready();
    await expect(storeElementEvidence(id, capture(), { ctx: ctxOf(env, PARTNER), origin: 'https://evil.example.test' }))
      .rejects.toMatchObject({ status: 403 });
    expect(await elementHosts(ctxOf(env, PARTNER), id)).toEqual([ORIGIN, 'https://staging.pda.example.test']);
  });

  it('refuses a viewer, a picture over 300 KB and bytes that are not a PNG', async () => {
    const { env, id } = await ready();
    await expect(storeElementEvidence(id, capture(), { ctx: ctxOf(env, VIEWER), origin: ORIGIN })).rejects.toMatchObject({ status: 403 });
    const big = new Uint8Array(300 * 1024 + 1); big.set(PNG);
    await expect(storeElementEvidence(id, capture({ pngBase64: b64(big) }), { ctx: ctxOf(env, PARTNER), origin: ORIGIN }))
      .rejects.toMatchObject({ message: expect.stringContaining('300 KB') });
    await expect(storeElementEvidence(id, capture({ pngBase64: btoa('GIF89a not a png') }), { ctx: ctxOf(env, PARTNER), origin: ORIGIN }))
      .rejects.toMatchObject({ message: expect.stringContaining('PNG') });
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM attachments WHERE request_id = ?').get(id)).toEqual({ n: 0 });
  });

  it('caps the element items per request', async () => {
    const { env, id } = await ready();
    for (let i = 0; i < 10; i++) await storeElementEvidence(id, capture({ pngBase64: '' }), { ctx: ctxOf(env, PARTNER), origin: ORIGIN });
    await expect(storeElementEvidence(id, capture(), { ctx: ctxOf(env, PARTNER), origin: ORIGIN })).rejects.toMatchObject({ status: 400 });
    expect(raw(env).prepare('SELECT COUNT(*) AS n FROM attachments WHERE request_id = ?').get(id)).toEqual({ n: 0 });
  });

  it('survives a delivery, which replaces only the boxes per criterion', async () => {
    const { env, id } = await ready();
    await act(ctxOf(env, OWNER), id, 'approve', {});
    await act(ctxOf(env, AGENT), id, 'start', {});
    await storeElementEvidence(id, capture({ pngBase64: '' }), { ctx: ctxOf(env, PARTNER), origin: ORIGIN });
    const [c1, c2] = FEATURE.acceptance_criteria.split('\n');
    const box = (criterion: string) => ({ criterion, na: false, text: 'Nơi kiểm tra: máy in bếp chi nhánh 2, thấy đủ phiếu.', links: [], attachment_ids: [] });
    await act(ctxOf(env, AGENT), id, 'deliver', { solution: 'Thêm phiếu món.', result: 'In ra đủ phiếu.', evidence: [box(c1!), box(c2!)] });
    const items = (await getRequest(ctxOf(env, OWNER), id)).evidence_items;
    expect(criterionItems(items).map((i) => i.criterion)).toEqual([c1, c2]);
    expect(elementItems(items)).toHaveLength(1);
  });

  it('never takes an element item from an API body (it would skip redaction)', () => {
    const item = toItem({ criterion: 'x', text: 'y', kind: 'element', element: { selector: 's', html: 'Trần Thị Mai' } });
    expect(item).not.toHaveProperty('kind');
    expect(item).not.toHaveProperty('element');
  });
});
