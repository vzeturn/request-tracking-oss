/**
 * Renders the SYNTHETIC images of the document-reader golden set (RT-1684) from eval/doc-read/cases.json into
 * eval/doc-read/images (gitignored): one JPEG per sample and variant (clean, blur, glare). Every image carries a
 * SPECIMEN watermark, invented people and numbers no state issues; no emblem or security feature of a real document.
 *
 *   pnpm eval:doc-read:images            # render the missing images
 *   pnpm eval:doc-read:images --force    # render all again
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { DOC_EVAL_FILE, imageName, type DocEvalSample } from '../src/eval/docReadEval';

const ROOT = join(import.meta.dirname, '..');
const IMAGE_DIR = join(ROOT, 'eval', 'doc-read', 'images');
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const intl = (iso: string): string => `${iso.slice(8, 10)} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
const vn = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const field = (label: string, value: string, span = 1): string =>
  `<div class="f" style="grid-column: span ${span}"><div class="lbl">${esc(label)}</div><div class="val">${esc(value)}</div></div>`;
const photo = '<div class="photo"><div class="head-shape"></div><div class="body-shape"></div></div>';

function passport(s: DocEvalSample): string {
  const f = s.fields;
  return `<div class="hdr blue"><span>UTOPIA</span><span>PASSPORT · PASSEPORT</span></div>
  <div class="main">${photo}<div class="grid">
    ${field('Type', 'P')}${field('Code', 'UTO')}${field('Passport No. / No. du passeport', f.document_number!)}
    ${field('Surname / Nom', f.surname!, 3)}${field('Given names / Prénoms', f.given_names!, 3)}
    ${field('Nationality / Nationalité', f.nationality!)}${field('Date of birth / Date de naissance', intl(f.date_of_birth!))}${field('Sex / Sexe', f.sex!)}
    ${field('Place of birth / Lieu de naissance', f.place_of_birth!)}${field('Date of issue / Date de délivrance', intl(f.date_of_issue!))}${field('Date of expiry / Date d\'expiration', intl(f.date_of_expiry!))}
    ${field('Authority / Autorité', 'UTOPIA TEST OFFICE', 3)}
  </div></div>
  <div class="mrz">${esc(s.mrz!.join('\n'))}</div>`;
}

function evisa(s: DocEvalSample): string {
  const f = s.fields;
  const sex = f.sex === 'F' ? 'Nữ / Female' : 'Nam / Male';
  return `<div class="hdr red"><span>CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM<br><small>SOCIALIST REPUBLIC OF VIET NAM</small></span><span>THỊ THỰC ĐIỆN TỬ<br><small>E-VISA</small></span></div>
  <div class="main">${photo}<div class="grid">
    ${field('Số thị thực / Visa number', f.visa_number!, 3)}
    ${field('Họ và tên / Full name', f.full_name!, 3)}
    ${field('Ngày sinh / Date of birth', vn(f.date_of_birth!))}${field('Giới tính / Sex', sex)}${field('Quốc tịch / Nationality', f.nationality!)}
    ${field('Số hộ chiếu / Passport number', f.document_number!)}${field('Loại thị thực / Visa type', 'Một lần / Single entry', 2)}
    ${field('Có giá trị từ ngày / Valid from', vn(f.entry_valid_from!))}${field('Đến ngày / Valid until', vn(f.entry_valid_to!))}${field('Mục đích / Purpose', 'DL / Tourism')}
  </div></div>
  <div class="foot">Bản mẫu thử nghiệm, không có giá trị sử dụng · Synthetic test sample, not valid for travel</div>`;
}

function cccd(s: DocEvalSample): string {
  const f = s.fields;
  return `<div class="hdr green"><span class="seal">TEST</span><span>CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM<br><small>Độc lập - Tự do - Hạnh phúc</small><br>CĂN CƯỚC CÔNG DÂN <small>/ Citizen Identity Card</small></span></div>
  <div class="main">${photo}<div class="grid">
    ${field('Số / No.', f.document_number!, 3)}
    ${field('Họ và tên / Full name', f.full_name!, 3)}
    ${field('Ngày sinh / Date of birth', vn(f.date_of_birth!))}${field('Giới tính / Sex', f.sex === 'F' ? 'Nữ' : 'Nam')}${field('Quốc tịch / Nationality', 'Việt Nam')}
    ${field('Quê quán / Place of origin', s.print?.place_of_origin ?? '', 3)}
    ${field('Nơi thường trú / Place of residence', s.print?.address ?? '', 3)}
    ${field('Có giá trị đến / Date of expiry', vn(f.date_of_expiry!), 3)}
  </div></div>`;
}

const CSS = `
body { margin: 0; padding: 24px; background: #7d838c; font-family: Arial, Helvetica, sans-serif; }
.doc { position: relative; width: 760px; border-radius: 14px; overflow: hidden; color: #1b1f24;
  background: repeating-linear-gradient(135deg, #f4f1e6 0 6px, #efeadb 6px 12px); box-shadow: 0 2px 10px rgba(0,0,0,.45); }
.hdr { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 12px 18px; color: #fff; font-weight: 700; font-size: 17px; }
.hdr small { font-weight: 400; font-size: 12px; }
.blue { background: #1f3b6e; } .red { background: #8c1d1d; } .green { background: #24553b; justify-content: flex-start; }
.seal { width: 54px; height: 54px; border-radius: 50%; border: 3px solid #f3d36b; display: flex; align-items: center; justify-content: center; font-size: 13px; }
.main { display: flex; gap: 18px; padding: 16px 18px; }
.photo { width: 140px; height: 180px; flex: none; background: #c9d0d9; border: 1px solid #8a93a0; position: relative; overflow: hidden; }
.head-shape { position: absolute; left: 42px; top: 28px; width: 56px; height: 66px; border-radius: 50%; background: #8f99a6; }
.body-shape { position: absolute; left: 18px; top: 104px; width: 104px; height: 100px; border-radius: 50% 50% 0 0; background: #8f99a6; }
.grid { flex: 1; display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px 14px; align-content: start; }
.lbl { font-size: 11px; color: #4b5563; } .val { font-size: 17px; font-weight: 700; letter-spacing: .3px; }
.mrz { font-family: 'Courier New', Courier, monospace; font-size: 24px; white-space: pre; background: #fbfaf5; padding: 8px 14px; letter-spacing: .6px; }
.foot { font-size: 12px; padding: 6px 18px 12px; color: #6b7280; }
.wm { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: none;
  font-size: 92px; font-weight: 700; color: rgba(190, 30, 30, .12); transform: rotate(-16deg); }
.blur .doc { filter: blur(2.6px); }
.glare { position: absolute; left: 30%; top: 14%; width: 380px; height: 250px; border-radius: 50%; pointer-events: none;
  background: radial-gradient(closest-side, rgba(255,255,255,.98), rgba(255,255,255,.92) 55%, rgba(255,255,255,0)); }
`;

const TEMPLATES = { passport, evisa_vn: evisa, cccd } as const;

function pageHtml(s: DocEvalSample, variant: string): string {
  const body = TEMPLATES[s.doc_type](s);
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><style>${CSS}</style></head>
  <body class="${variant}"><div class="doc">${body}<div class="wm">SPECIMEN</div>${variant === 'glare' ? '<div class="glare"></div>' : ''}</div></body></html>`;
}

async function main(): Promise<void> {
  const file = DOC_EVAL_FILE.parse(JSON.parse(readFileSync(join(ROOT, 'eval', 'doc-read', 'cases.json'), 'utf8')));
  const force = process.argv.includes('--force');
  const samples = new Map(file.samples.map((s) => [s.id, s]));
  const wanted = new Map(file.cases.map((c) => [imageName(c), c]));
  const todo = [...wanted].filter(([name]) => force || !existsSync(join(IMAGE_DIR, name)));
  if (!todo.length) { process.stdout.write(`All ${wanted.size} images present in ${IMAGE_DIR}\n`); return; }
  mkdirSync(IMAGE_DIR, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 820, height: 640 }, deviceScaleFactor: 1 });
    for (const [name, c] of todo) {
      await page.setContent(pageHtml(samples.get(c.sample)!, c.variant), { waitUntil: 'load' });
      await page.locator('.doc').screenshot({ path: join(IMAGE_DIR, name), type: 'jpeg', quality: 72 });
      process.stdout.write(`  ${name}\n`);
    }
  } finally {
    await browser.close();
  }
  process.stdout.write(`Rendered ${todo.length} of ${wanted.size} images into ${IMAGE_DIR}\n`);
}

main().catch((error) => {
  process.stderr.write(`doc-read-images: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
