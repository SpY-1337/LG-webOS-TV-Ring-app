export type Theme = 'dark' | 'light';

const KEY = 'ring.theme';

export function getTheme(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    if (v === 'dark' || v === 'light') return v;
  } catch (e) {
    // storage unavailable
  }
  return 'dark';
}

export function setTheme(t: Theme): void {
  try {
    localStorage.setItem(KEY, t);
  } catch (e) {
    // storage unavailable
  }
  document.documentElement.dataset.theme = t;
}

export function applyStoredTheme(): void {
  document.documentElement.dataset.theme = getTheme();
}
