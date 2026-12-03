import type { Theme } from '../storage/settings';

let current: Theme = 'system';

export function applyTheme(theme: Theme) {
  current = theme;
  const root = document.documentElement;
  if (theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = theme;
  syncThemeColor();
}

/** Webbläsarens list följer temat, utom på startsidan (låsskärmen), som alltid är mörk. */
export function syncThemeColor() {
  const dark = !!document.querySelector('.lock') || current === 'dark' || (current === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0b1114' : '#ffffff');
}
