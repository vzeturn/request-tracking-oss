import { afterEach, describe, expect, it, vi } from 'vitest';

// install.ts keeps module state (saved prompt), so each case loads a fresh copy.
async function load(opts: { standalone?: boolean; ios?: boolean; android?: boolean; chromium?: boolean }) {
  vi.resetModules();
  const handlers = new Map<string, (event: Event) => void>();
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: opts.standalone === true }),
    ...(opts.chromium ? { onbeforeinstallprompt: null } : {}),
    addEventListener: (name: string, handler: (event: Event) => void) => handlers.set(name, handler),
  });
  vi.stubGlobal('navigator', {
    userAgent: opts.ios ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' : opts.android ? 'Mozilla/5.0 (Linux; Android 14)' : 'Mozilla/5.0 (X11; Linux x86_64)',
    platform: 'Linux', maxTouchPoints: 0,
  });
  const mod = await import('../web/src/install');
  mod.initInstallPrompt();
  return { mod, handlers };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('installState', () => {
  it('is installed when running standalone', async () => {
    expect((await load({ standalone: true })).mod.installState()).toBe('installed');
  });

  it('is ios on iPhone and manual elsewhere when no prompt was saved', async () => {
    expect((await load({ ios: true })).mod.installState()).toBe('ios');
    expect((await load({ chromium: true })).mod.installState()).toBe('manual');
    expect((await load({ android: true })).mod.installState()).toBe('manual');
  });

  it('offers the saved prompt once, then falls back to manual', async () => {
    const { mod, handlers } = await load({ chromium: true });
    const prompt = vi.fn(async () => undefined);
    const event = Object.assign(new Event('beforeinstallprompt'), { prompt, userChoice: Promise.resolve({ outcome: 'accepted' as const }) });
    const changed = vi.fn();
    mod.onInstallChange(changed);
    handlers.get('beforeinstallprompt')!(event);
    expect(mod.installState()).toBe('prompt');
    expect(changed).toHaveBeenCalled();
    expect(await mod.promptInstall()).toBe('accepted');
    expect(prompt).toHaveBeenCalledOnce();
    expect(mod.installState()).toBe('manual');
    expect(await mod.promptInstall()).toBe('unavailable');
  });

  it('is unsupported on a desktop browser without the install event', async () => {
    expect((await load({})).mod.installState()).toBe('unsupported');
  });

  it('becomes installed after the appinstalled event', async () => {
    const { mod, handlers } = await load({});
    handlers.get('appinstalled')!(new Event('appinstalled'));
    expect(mod.installState()).toBe('installed');
  });
});
