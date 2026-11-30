/**
 * Installing the app on the device (RT-0366). Chromium browsers fire `beforeinstallprompt` once, early; the event is
 * kept here so the "Ứng dụng & thông báo" page can offer a real button instead of relying on the browser menu.
 */
export type InstallState = 'installed' | 'prompt' | 'ios' | 'manual' | 'unsupported';
export type InstallOutcome = 'accepted' | 'dismissed' | 'unavailable';

/** The non-standard event Chromium fires when the app can be installed. */
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export const isIos = (): boolean => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const standalone = (): boolean => window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;

let saved: InstallPromptEvent | null = null;
let installedNow = false;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((listener) => listener());

/** Call once at startup, before the page renders: the browser fires the event only once. */
export function initInstallPrompt(): void {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    saved = event as InstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    saved = null;
    installedNow = true;
    notify();
  });
}

export function installState(): InstallState {
  if (installedNow || standalone()) return 'installed';
  if (saved) return 'prompt';
  if (isIos()) return 'ios';
  // A desktop browser without the install event (Firefox, desktop Safari) cannot install the app at all.
  if (!('onbeforeinstallprompt' in window) && !/Android/.test(navigator.userAgent)) return 'unsupported';
  return 'manual';
}

/** Subscribes to changes of `installState()`; returns the unsubscribe function. */
export function onInstallChange(callback: () => void): () => void {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

/** Shows the browser's install dialog. The saved event works once, so it is dropped either way. */
export async function promptInstall(): Promise<InstallOutcome> {
  const event = saved;
  if (!event) return 'unavailable';
  saved = null;
  try {
    await event.prompt();
    return (await event.userChoice).outcome;
  } finally {
    notify();
  }
}
