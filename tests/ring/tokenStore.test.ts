// @vitest-environment jsdom
import { TokenStore } from '../../src/ring/tokenStore';
import { getJSON, setJSON, remove } from '../../src/platform/storage';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => localStorage.clear());

describe('storage', () => {
  it('round-trips JSON and returns null for missing or broken values', () => {
    setJSON('x', { a: 1 });
    expect(getJSON<{ a: number }>('x')).toEqual({ a: 1 });
    expect(getJSON('missing')).toBeNull();
    localStorage.setItem('bad', '{not json');
    expect(getJSON('bad')).toBeNull();
    remove('x');
    expect(getJSON('x')).toBeNull();
  });
});

describe('TokenStore', () => {
  it('creates a uuid v4 hardware id once and keeps it across calls and instances', () => {
    const a = new TokenStore();
    const id = a.getHardwareId();
    expect(id).toMatch(UUID_V4);
    expect(a.getHardwareId()).toBe(id);
    expect(new TokenStore().getHardwareId()).toBe(id);
    expect(getJSON('ring.hardwareId')).toBe(id);
  });

  it('accepts a hardware id stored as a plain string', () => {
    localStorage.setItem('ring.hardwareId', 'abc-plain-id');
    expect(new TokenStore().getHardwareId()).toBe('abc-plain-id');
  });

  it('saves and reads the refresh token under ring.auth', () => {
    const s = new TokenStore();
    expect(s.getRefreshToken()).toBeNull();
    s.saveRefreshToken('a');
    expect(s.getRefreshToken()).toBe('a');
    expect(new TokenStore().getRefreshToken()).toBe('a');
    expect(getJSON('ring.auth')).toEqual({ refreshToken: 'a' });
  });

  it('clear() removes the login but keeps the hardware id', () => {
    const s = new TokenStore();
    const id = s.getHardwareId();
    s.saveRefreshToken('a');
    s.clear();
    expect(s.getRefreshToken()).toBeNull();
    expect(localStorage.getItem('ring.auth')).toBeNull();
    expect(s.getHardwareId()).toBe(id);
  });
});
