// @vitest-environment jsdom
import { getTheme, setTheme, applyStoredTheme } from '../../src/ui/theme';

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe('theme', () => {
  it('defaults to dark', () => {
    expect(getTheme()).toBe('dark');
  });
  it('setTheme stores and applies', () => {
    setTheme('light');
    expect(localStorage.getItem('ring.theme')).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(getTheme()).toBe('light');
  });
  it('falls back to dark on garbage', () => {
    localStorage.setItem('ring.theme', 'purple');
    expect(getTheme()).toBe('dark');
  });
  it('applyStoredTheme applies stored value', () => {
    localStorage.setItem('ring.theme', 'light');
    applyStoredTheme();
    expect(document.documentElement.dataset.theme).toBe('light');
  });
});
