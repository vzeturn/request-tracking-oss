import { Icon } from './Icon';
import { useState } from 'react';
import { Bi } from '../i18n/Bi';
import { t } from '../i18n';

type Theme = 'system' | 'light' | 'dark';
const KEY = 'rt-theme';
const LABELS = { system: 'theme.system', light: 'theme.light', dark: 'theme.dark' } as const;
const NEXT: Record<Theme, Theme> = { system: 'light', light: 'dark', dark: 'system' };

function stored(): Theme {
  try {
    const value = window.localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    // Storage can be blocked (private window); the page then simply follows the system theme.
    return 'system';
  }
}

function apply(theme: Theme): void {
  if (theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

/** Called once before the first render so the saved theme is in place when the page paints. */
export function initTheme(): void {
  apply(stored());
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(stored);
  const change = () => {
    const next = NEXT[theme];
    setTheme(next);
    apply(next);
    try {
      if (next === 'system') window.localStorage.removeItem(KEY); else window.localStorage.setItem(KEY, next);
    } catch {
      // Not persisted when storage is blocked; the choice still holds for this visit.
    }
  };
  return (
    <button type="button" className="btn ghost sm" onClick={change} aria-label={`${t('theme.label', { name: t(LABELS[theme]) })}. Click to change.`}>
      <Icon name="sliders" size={16} /><span className="foot-label"><Bi k="theme.label" vars={{ name: t(LABELS[theme]) }} /></span>
    </button>
  );
}
