// @vitest-environment jsdom
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { afterEach, vi } from 'vitest';

const original = window.queueMicrotask;
afterEach(() => {
  window.queueMicrotask = original;
  vi.resetModules();
});

describe('polyfills', () => {
  // Preact 11 schedules renders with queueMicrotask, which Chromium 68 (webOS 5) lacks.
  it('installs queueMicrotask when missing, running callbacks as microtasks', async () => {
    delete (window as any).queueMicrotask;
    await import('../../src/platform/polyfills');
    expect(typeof window.queueMicrotask).toBe('function');
    const order: string[] = [];
    window.queueMicrotask(() => order.push('micro'));
    setTimeout(() => order.push('timer'), 0);
    order.push('sync');
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual(['sync', 'micro', 'timer']);
  });

  // webOS 23's native queueMicrotask drops callbacks queued while the app is in the background.
  it('replaces a native queueMicrotask with the Promise-based one', async () => {
    const native = vi.fn();
    window.queueMicrotask = native as any;
    await import('../../src/platform/polyfills');
    expect(window.queueMicrotask).not.toBe(native);
    const ran = vi.fn();
    window.queueMicrotask(ran);
    await Promise.resolve();
    await Promise.resolve();
    expect(ran).toHaveBeenCalledTimes(1);
    expect(native).not.toHaveBeenCalled();
  });

  it('is the first import of main.tsx, before Preact is evaluated', () => {
    const main: string = readFileSync('src/main.tsx', 'utf8');
    const firstImport = main.split(/\r?\n/).find((l) => l.indexOf('import ') === 0);
    expect(firstImport).toBe("import './platform/polyfills';");
  });
});
