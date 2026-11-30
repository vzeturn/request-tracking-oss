import puppeteer from '@cloudflare/puppeteer';
import { testEmailDomain } from '../deployment';
import type { Env } from '../env';
import { createCaptureSession, revokeSession } from '../sessions';

/**
 * Page screenshots per role for the read-only inspection console (RT-0193 part 2, ADR 0037). The hub itself opens a
 * request's page in a headless browser (Cloudflare Browser Rendering) signed in as a dedicated test account of the asked
 * role: a capture session scoped to that one request and its organisation, read only, a few minutes long, revoked as
 * soon as the shot is taken. No real person's screen, session or cookie is ever used.
 */

export type ShotRole = 'partner' | 'owner';
export const SHOT_ROLES: readonly ShotRole[] = ['partner', 'owner'];
/** The AI's own test account for a role, on the deployment's test e-mail domain (var TEST_EMAIL_DOMAIN). */
export const testAccount = (env: Env, role: ShotRole): string => `ai-shot-${role}@${testEmailDomain(env)}`;
const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } } as const;
export type ShotViewport = keyof typeof VIEWPORTS;
const SETTLE_MS = 20_000;

/** A port so the service is testable without a browser: opens `url` with the cookie set and returns PNG bytes. */
export type Capture = (url: string, cookie: { name: string; value: string; domain: string }, viewport: ShotViewport) => Promise<Uint8Array>;

export const browserCapture = (binding: Fetcher): Capture => async (url, cookie, viewport) => {
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  try {
    const page = await browser.newPage();
    await page.setViewport(VIEWPORTS[viewport]);
    await page.setCookie({ ...cookie, path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
    await page.goto(url, { waitUntil: 'networkidle0', timeout: SETTLE_MS });
    const shot = await page.screenshot({ type: 'png', fullPage: true });
    return new Uint8Array(shot);
  } finally {
    await browser.close();
  }
};

export interface ShotResult { role: ShotRole; account: string; url: string; viewport: ShotViewport; png: Uint8Array }

/** Takes the shot; null when the request does not exist. The capture session is revoked whatever happens. */
export async function roleShot(env: Env, capture: Capture, requestId: number, role: ShotRole, viewport: ShotViewport): Promise<ShotResult | null> {
  const request = await env.DB.prepare('SELECT r.id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ id: number; org: string }>();
  if (!request) return null;
  const account = testAccount(env, role);
  const session = await createCaptureSession(env, account, requestId, request.org, `Ảnh vai trò (AI) yêu cầu #${requestId}`);
  const url = `${env.PUBLIC_URL}/r/${requestId}`;
  try {
    const png = await capture(url, { name: 'rt_session', value: session.token, domain: new URL(env.PUBLIC_URL).hostname }, viewport);
    return { role, account, url, viewport, png };
  } finally {
    await revokeSession(env, session.id);
  }
}

export const isShotRole = (value: unknown): value is ShotRole => SHOT_ROLES.includes(value as ShotRole);
export const isViewport = (value: unknown): value is ShotViewport => value === 'desktop' || value === 'mobile';
