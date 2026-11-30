import puppeteer from '@cloudflare/puppeteer';
import type { Env } from '../env';
import { createCaptureSession, revokeSession } from '../sessions';
import { READOUT, type PageSeen } from './pageShot';
import { testAccount, type ShotViewport } from './roleShot';

/**
 * A dry run of the "from documents" page (/documents) of the running hub for the acceptance check (RT-0283, for
 * RT-0271): the sender's test account chooses a project and a customer, hands over one synthetic text file and runs the
 * analysis. The analysis stores nothing (the drafts live only in the page); the "create" button is never pressed, so no
 * request is made, nothing is mailed or posted, and no pre-review runs. The capture session is scoped to the asked
 * request and to the chosen project's organisation, may read that project's customers and call the analysis door only
 * (see guardCapture), and is revoked right after. Only the sender role is offered: the check never acts as the owner.
 */

export const DOCUMENTS_ROLE = 'partner' as const;

/** The synthetic source: one clear change request, so a single analysis returns a ready draft. */
export const SAMPLE_DOCUMENT = 'Biên bản góp ý (tài liệu thử của trợ lý kiểm tra nghiệm thu, không phải yêu cầu thật).\n'
  + 'Bếp cần in phiếu riêng cho từng món sau phiếu tổng để xào nấu đúng thứ tự. '
  + 'Tiêu chí: gọi 2 món thì bếp nhận 2 phiếu riêng ngoài phiếu tổng.';
export const SAMPLE_FILE_NAME = 'gop-y-thu.txt';

const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } } as const;
const LOAD_MS = 20_000;
const ANALYZE_MS = 150_000;

/** What the analysis answered, kept to what the check needs (no descriptions of other people's work). */
export interface DocumentsDraft { title: string; project_id: string; tenant_id: string; tenant_name: string; type: string; ready: boolean }
export interface DocumentsObservation {
  /** The customer picker as the page offered it: shown or not, and its options. */
  tenant_field: { shown: boolean; options: string[] };
  /** Intake calls the page made and their HTTP status. */
  calls: Array<{ path: string; status: number }>;
  drafts: DocumentsDraft[];
  error: string;
  page: PageSeen;
}
export interface DocumentsShotResult { role: typeof DOCUMENTS_ROLE; account: string; url: string; viewport: ShotViewport; png: Uint8Array; seen: DocumentsObservation }

export interface DocumentsChoice { project: string; tenant: string; text: string }
/** A port so the service is testable without a browser. */
export type DocumentsCapture = (url: string, cookie: { name: string; value: string; domain: string }, viewport: ShotViewport, choice: DocumentsChoice)
  => Promise<{ png: Uint8Array; seen: DocumentsObservation }>;

const draftsOf = (body: unknown): DocumentsDraft[] => {
  const items = (body && typeof body === 'object' && Array.isArray((body as { items?: unknown }).items)) ? (body as { items: Array<Record<string, unknown>> }).items : [];
  return items.slice(0, 10).map((item) => {
    const d = (item.draft ?? {}) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === 'string' ? v.slice(0, 150) : '');
    return { title: s(d.title), project_id: s(d.project_id), tenant_id: s(d.tenant_id), tenant_name: s(d.tenant_name), type: s(d.type), ready: item.ready === true };
  });
};

/** Runs in the page: puts one text file into the hidden file input the way a person's pick would. */
const attachScript = (name: string, text: string) => `(() => {
  const input = document.querySelector('input[type=file]');
  const dt = new DataTransfer();
  dt.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)}, { type: 'text/plain' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
})()`;

const TENANT_FIELD = `(() => {
  const s = document.querySelector('#docs-tenant');
  return { shown: !!s, options: s ? Array.from(s.options).map((o) => o.textContent.trim()).slice(0, 80) : [] };
})()`;

export const browserDocumentsCapture = (binding: Fetcher): DocumentsCapture => async (url, cookie, viewport, choice) => {
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  try {
    const page = await browser.newPage();
    const calls: DocumentsObservation['calls'] = [];
    let drafts: DocumentsDraft[] = [];
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (!path.startsWith('/api/intake') && !/^\/api\/projects\/[^/]+\/tenants$/.test(path)) return;
      calls.push({ path, status: response.status() });
      if (path === '/api/intake/analyze' && response.ok()) {
        response.json().then((body) => { drafts = draftsOf(body); }, (error: unknown) => {
          console.error(JSON.stringify({ event: 'documents_shot_unreadable', error: String(error) }));
        });
      }
    });
    await page.setViewport(VIEWPORTS[viewport]);
    await page.setCookie({ ...cookie, path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
    await page.goto(url, { waitUntil: 'networkidle0', timeout: LOAD_MS });
    await page.waitForSelector('#docs-project', { timeout: LOAD_MS });
    if (choice.project) {
      await page.select('#docs-project', choice.project);
      // The customer list loads from the project's console; it may not exist (not SaaS, or no list handed over).
      await page.waitForNetworkIdle({ idleTime: 500, timeout: LOAD_MS });
      if (choice.tenant && await page.$('#docs-tenant')) await page.select('#docs-tenant', choice.tenant);
    }
    const tenantField = (await page.evaluate(TENANT_FIELD)) as DocumentsObservation['tenant_field'];
    await page.evaluate(attachScript(SAMPLE_FILE_NAME, choice.text));
    await page.waitForFunction("!document.querySelector('.voice-chat button.btn.primary')?.disabled", { timeout: LOAD_MS });
    const answered = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/intake/analyze', { timeout: ANALYZE_MS });
    await page.click('.voice-chat button.btn.primary');
    await answered;
    await new Promise((resolve) => setTimeout(resolve, 800));
    const error = (await page.evaluate("(document.querySelector('.bubble.err')?.textContent ?? '').trim().slice(0, 400)")) as string;
    const seen = (await page.evaluate(READOUT)) as PageSeen;
    const shot = await page.screenshot({ type: 'png', fullPage: true });
    return { png: new Uint8Array(shot), seen: { tenant_field: tenantField, calls, drafts, error, page: seen } };
  } finally {
    await browser.close();
  }
};

export type DocumentsShotOutcome = DocumentsShotResult | { missing: 'request' | 'project' };

/** Takes the dry run. The capture session is revoked whatever happens. */
export async function documentsShot(
  env: Env, capture: DocumentsCapture, requestId: number, viewport: ShotViewport, choice: { project?: string; tenant?: string; text?: string },
): Promise<DocumentsShotOutcome> {
  const request = await env.DB.prepare('SELECT r.id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ id: number; org: string }>();
  if (!request) return { missing: 'request' };
  let org = request.org;
  if (choice.project) {
    const project = await env.DB.prepare('SELECT org FROM projects WHERE id = ? AND active = 1').bind(choice.project).first<{ org: string }>();
    if (!project) return { missing: 'project' };
    org = project.org;
  }
  const account = testAccount(env, DOCUMENTS_ROLE);
  const session = await createCaptureSession(env, account, requestId, org, `Thử trang tài liệu (AI) yêu cầu #${requestId}`, true);
  const url = `${env.PUBLIC_URL}/documents`;
  const text = (choice.text?.trim() || SAMPLE_DOCUMENT).slice(0, 3000);
  try {
    const { png, seen } = await capture(url, { name: 'rt_session', value: session.token, domain: new URL(env.PUBLIC_URL).hostname }, viewport,
      { project: choice.project ?? '', tenant: choice.tenant ?? '', text });
    return { role: DOCUMENTS_ROLE, account, url, viewport, png, seen };
  } finally {
    await revokeSession(env, session.id);
  }
}
