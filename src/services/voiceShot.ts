import puppeteer from '@cloudflare/puppeteer';
import type { Env } from '../env';
import { createCaptureSession, revokeSession } from '../sessions';
import { testAccount, type ShotRole, type ShotViewport } from './roleShot';

/**
 * Screenshots of the voice intake page (/voice) of the running hub for the acceptance check (RT-0282, for RT-0270):
 * per role, per state, with a synthetic microphone. The browser is signed in as the role's test account through a
 * capture session scoped to the asked request (read only except the two intake doors that store nothing, see
 * guardCapture), revoked right after. The microphone is an oscillator with speech-like bursts: no recording of anyone,
 * no real request is ever created (the confirmation card is shown, never pressed).
 *
 * States: idle (waiting to talk), listening (meter, clock, live state), transcribe (one full spoken turn: the bursts stop,
 * the page stops by itself after the silence and sends the recording to the real server transcription), confirm (a
 * typed description goes through the real assistant until it answers, showing the confirmation card when it is ready).
 */

export const VOICE_STATES = ['idle', 'listening', 'transcribe', 'confirm'] as const;
export type VoiceState = (typeof VOICE_STATES)[number];
export const isVoiceState = (value: unknown): value is VoiceState => VOICE_STATES.includes(value as VoiceState);

/** A complete sample request, so a single assistant turn usually has enough to show the card. */
export const SAMPLE_REQUEST = 'Dự án Request Tracking, báo lỗi: trên trang Yêu cầu, bộ lọc theo dự án không giữ lựa chọn sau khi tải lại trang. '
  + 'Mong muốn: tải lại vẫn giữ dự án đã chọn. Ưu tiên bình thường. Tiêu chí: chọn dự án, tải lại trang, bộ lọc vẫn là dự án đó.';

const VIEWPORTS = { desktop: { width: 1280, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, deviceScaleFactor: 2 } } as const;
const LOAD_MS = 20_000;
const TURN_MS = 45_000;

/** Runs in the page before its own scripts: a synthetic microphone and no live dictation (so the server path runs). */
export function fakeMicScript(speechSeconds: number): string {
  return `(() => {
  const bursts = ${Math.max(1, Math.min(30, speechSeconds))};
  try { delete window.SpeechRecognition; delete window.webkitSpeechRecognition; } catch (e) { window.webkitSpeechRecognition = undefined; }
  window.SpeechRecognition = undefined; window.webkitSpeechRecognition = undefined;
  if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: {} });
  navigator.mediaDevices.getUserMedia = async () => {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const wobble = ctx.createOscillator();
    const depth = ctx.createGain();
    const gain = ctx.createGain();
    osc.type = 'sawtooth'; osc.frequency.value = 180; wobble.frequency.value = 5; depth.gain.value = 40;
    wobble.connect(depth); depth.connect(osc.frequency);
    const t = ctx.currentTime + 0.1;
    gain.gain.setValueAtTime(0, ctx.currentTime);
    for (let i = 0; i < bursts * 4; i++) {
      gain.gain.setValueAtTime(0.5, t + i * 0.25);
      gain.gain.setValueAtTime(0.12, t + i * 0.25 + 0.17);
    }
    gain.gain.setValueAtTime(0, t + bursts);
    osc.connect(gain);
    const dest = ctx.createMediaStreamDestination();
    gain.connect(dest);
    osc.start(); wobble.start();
    return dest.stream;
  };
})();`;
}

export interface VoiceObservation {
  status: string; heard: string; log_tail: string; confirm_card: boolean; error: string;
  /** Intake calls the page made during the shot and their HTTP status. */
  calls: Array<{ path: string; status: number }>;
}
export interface VoiceShotResult { role: ShotRole; account: string; url: string; viewport: ShotViewport; state: VoiceState; png: Uint8Array; seen: VoiceObservation }

/** A port so the service is testable without a browser. */
export type VoiceCapture = (url: string, cookie: { name: string; value: string; domain: string }, viewport: ShotViewport, state: VoiceState, text: string)
  => Promise<{ png: Uint8Array; seen: VoiceObservation }>;

const OBSERVE = `(() => {
  const text = (sel) => (document.querySelector(sel)?.textContent ?? '').replace(/\\s+/g, ' ').trim();
  const log = text('.voice-log');
  return {
    status: text('.voice-status'), heard: text('.bubble.me.live'), log_tail: log.slice(-600),
    confirm_card: !!document.querySelector('.voice-confirm'),
    error: [...document.querySelectorAll('.bubble.err')].map((e) => e.textContent.trim()).join(' | ').slice(0, 400),
  };
})()`;

export const browserVoiceCapture = (binding: Fetcher): VoiceCapture => async (url, cookie, viewport, state, text) => {
  const browser = await puppeteer.launch(binding as unknown as Parameters<typeof puppeteer.launch>[0]);
  try {
    const page = await browser.newPage();
    const calls: VoiceObservation['calls'] = [];
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith('/api/intake')) calls.push({ path, status: response.status() });
    });
    await page.setViewport(VIEWPORTS[viewport]);
    await page.setCookie({ ...cookie, path: '/', httpOnly: true, secure: true, sameSite: 'Lax' });
    await page.evaluateOnNewDocument(fakeMicScript(state === 'listening' ? 20 : 2));
    await page.goto(url, { waitUntil: 'networkidle0', timeout: LOAD_MS });
    await page.waitForSelector('button.mic', { timeout: LOAD_MS });
    if (state === 'listening' || state === 'transcribe') {
      await page.click('button.mic');
      if (state === 'listening') {
        await page.waitForFunction("document.querySelector('.voice-mic.on') !== null", { timeout: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 2500));
      } else {
        // Bursts end after ~2 s; the page stops after 1.5 s of silence, then the server transcribes.
        await page.waitForFunction("document.querySelector('.voice-mic.on') === null && !document.querySelector('.bubble.dots')", { timeout: TURN_MS });
      }
    }
    if (state === 'confirm') {
      await page.type('.voice-input input', text);
      await page.click('.voice-input button[type=submit]');
      await page.waitForFunction(
        "(document.querySelector('.bubble.dots') === null && document.querySelectorAll('.bubble.bot').length > 1) || document.querySelector('.bubble.err') !== null",
        { timeout: TURN_MS },
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const seen = (await page.evaluate(OBSERVE)) as Omit<VoiceObservation, 'calls'>;
    const shot = await page.screenshot({ type: 'png', fullPage: true });
    return { png: new Uint8Array(shot), seen: { ...seen, calls } };
  } finally {
    await browser.close();
  }
};

/** Takes the shot; null when the request does not exist. The capture session is revoked whatever happens. */
export async function voiceShot(
  env: Env, capture: VoiceCapture, requestId: number, role: ShotRole, viewport: ShotViewport, state: VoiceState, text = SAMPLE_REQUEST,
): Promise<VoiceShotResult | null> {
  const request = await env.DB.prepare('SELECT r.id, p.org FROM requests r JOIN projects p ON p.id = r.project_id WHERE r.id = ?')
    .bind(requestId).first<{ id: number; org: string }>();
  if (!request) return null;
  const account = testAccount(env, role);
  const session = await createCaptureSession(env, account, requestId, request.org, `Ảnh trang nói (AI) yêu cầu #${requestId}`);
  const url = `${env.PUBLIC_URL}/voice`;
  try {
    const { png, seen } = await capture(url, { name: 'rt_session', value: session.token, domain: new URL(env.PUBLIC_URL).hostname }, viewport, state, text.slice(0, 1500));
    return { role, account, url, viewport, state, png, seen };
  } finally {
    await revokeSession(env, session.id);
  }
}
