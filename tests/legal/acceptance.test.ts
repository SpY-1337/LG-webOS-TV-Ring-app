// @vitest-environment jsdom
import { beforeEach } from 'vitest';
import { accept, hasAccepted, TERMS_VERSION } from '../../src/legal/acceptance';

beforeEach(() => localStorage.clear());

describe('acceptance', () => {
  it('is false with nothing stored', () => {
    expect(hasAccepted()).toBe(false);
  });
  it('is false for another version', () => {
    localStorage.setItem('ring.terms', JSON.stringify({ version: '0.9', acceptedAt: '2026-01-01T00:00:00.000Z' }));
    expect(hasAccepted()).toBe(false);
  });
  it('is false for garbage', () => {
    localStorage.setItem('ring.terms', 'nope');
    expect(hasAccepted()).toBe(false);
  });
  it('is true after accept(), storing version and ISO time', () => {
    accept(new Date('2026-10-23T12:00:00.000Z'));
    expect(hasAccepted()).toBe(true);
    expect(JSON.parse(localStorage.getItem('ring.terms')!)).toEqual({ version: TERMS_VERSION, acceptedAt: '2026-10-23T12:00:00.000Z' });
    expect(TERMS_VERSION).toBe('1.1');
  });
  it('asks again when the stored acceptance is for 1.0', () => {
    localStorage.setItem('ring.terms', JSON.stringify({ version: '1.0', acceptedAt: '2026-10-23T12:00:00.000Z' }));
    expect(hasAccepted()).toBe(false);
  });
});
