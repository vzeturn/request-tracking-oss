import { api } from './api';
import { isIos, standalone } from './install';

/**
 * Installable app and device notifications (RT-0366 L4). The service worker (web/public/sw.js) is registered in
 * production builds only, so the Vite dev server never serves a stale cached shell.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      // The app works without it; only install and notifications are lost, so this is a warning, not a crash.
      console.warn('Service worker registration failed', error);
    });
  });
}

export type PushState = 'unsupported' | 'ios-install' | 'denied' | 'off' | 'on';

function supported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration('/');
  return registration ? registration.pushManager.getSubscription() : null;
}

export async function pushState(): Promise<PushState> {
  if (!supported()) return isIos() && !standalone() ? 'ios-install' : 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return (await currentSubscription()) ? 'on' : 'off';
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '='));
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function sameKey(current: ArrayBuffer | null, wanted: Uint8Array): boolean {
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === wanted.length && bytes.every((b, i) => b === wanted[i]);
}

export class PushError extends Error {}

/** Asks for permission, subscribes this browser and hands the subscription to the server. */
export async function enablePush(): Promise<void> {
  if (!supported()) throw new PushError('Trình duyệt này không hỗ trợ thông báo đẩy.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new PushError(permission === 'denied'
      ? 'Bạn đã chặn thông báo cho trang này. Mở cài đặt trang của trình duyệt, cho phép Thông báo rồi thử lại.'
      : 'Chưa được cho phép gửi thông báo.');
  }
  const { key } = await api.pushKey();
  if (!key) throw new PushError('Máy chủ chưa bật thông báo đẩy. Hãy báo chủ hệ thống.');
  await navigator.serviceWorker.register('/sw.js');
  const registration = await navigator.serviceWorker.ready;
  const wanted = keyBytes(key);
  let existing = await registration.pushManager.getSubscription();
  // A subscription made with an older server key would be refused by the push service: start over.
  if (existing && !sameKey(existing.options.applicationServerKey, wanted)) {
    await existing.unsubscribe();
    existing = null;
  }
  const subscription = existing ?? await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
  await api.pushSubscribe(subscription.toJSON());
}

/** Unsubscribes this browser and tells the server to forget it. */
export async function disablePush(): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) return;
  // Server first: if it fails the browser stays subscribed and the card still says "on", so a retry is possible.
  await api.pushUnsubscribe(subscription.endpoint);
  await subscription.unsubscribe();
}
