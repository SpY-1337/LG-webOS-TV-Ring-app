// @vitest-environment jsdom
// Tasks 7 and 8: the doorbell bar app (com.family.ringtv.bar), a see-through overlay over other apps
// that shows the real in-app DoorbellBar with a still picture. Never video. It reports to the alerts
// service over the service's loopback port (the TV refuses its Luna calls), takes its picture access
// token from the launch params, and opens Ring itself on Watch.
import { act, cleanup } from '@testing-library/preact';
import { render as preactRender } from 'preact';
import { afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { CHECK_HOLD_MS, CLOSE_LIMIT_MS, REPORT_WAIT_MS, parseBarAccess, parseBarLink, parseBarParams, startBarApp } from '../../src/bar/barApp';
import type { BarApp, BarEvent, BarLink } from '../../src/bar/barApp';
import { forceVisible } from '../../src/bar/forceVisible';
import { createStillGuard } from '../../src/bar/guards';

const BLOCKED_CAMERA_ID = 90000; // synthetic, test-only blocked camera
import type { StillGuard } from '../../src/bar/guards';
import { STILL_REFRESH_MS } from '../../src/bar/stillThumb';
import type { BarAccess, StillPicture, StillSource } from '../../src/bar/stillSource';
import { DOORBELL_BAR_MS } from '../../src/ui/DoorbellBar';
import { PRESS_MS } from '../motionHelpers';

const KITCHEN = 11;
const FRONT = 22;
const OK = 13;
const BACK = 461;
const N1 = 'a1'.repeat(16);
const N2 = 'b2'.repeat(16);
const TOKEN = 'SECRET-ACCESS-TOKEN';
/** Drawn: the bar is in the DOM and has had its frame (or the wait for one). */
const DRAWN_MS = 150;

beforeAll(() => {
  // What main.tsx does first: over another app the page reports hidden (spike).
  forceVisible(document);
});

let urlSeq = 0;
beforeEach(() => {
  vi.useFakeTimers();
  urlSeq = 0;
  (URL as any).createObjectURL = vi.fn(() => 'blob:pic-' + ++urlSeq);
  (URL as any).revokeObjectURL = vi.fn();
});

let app: BarApp | null = null;
let root: HTMLElement | null = null;
afterEach(() => {
  if (app) app.stop();
  app = null;
  if (root) {
    preactRender(null, root);
    root.remove();
  }
  root = null;
  delete (window as any).webOSSystem;
  cleanup();
  vi.useRealTimers();
});

const pic = (sig: string): StillPicture => ({ blob: new Blob([sig], { type: 'image/jpeg' }), sig });

function fakeSource(guard: StillGuard) {
  const calls: Array<{ id: number; force: boolean; token: string | null }> = [];
  const access: Array<BarAccess | null> = [];
  let held: BarAccess | null = null;
  const source: StillSource = {
    allows: (id) => guard.allows(id),
    setAccess: (a) => { held = a; access.push(a); },
    fetch: vi.fn(async (id: number, force: boolean) => {
      if (!guard.allows(id)) throw new Error('camera guard');
      calls.push({ id, force, token: held ? held.token : null });
      return pic('p' + calls.length);
    }),
  };
  return { source, calls, access };
}

interface Report { nonce: string; state: string; reason: string }

function start(params: unknown, opts: { answer?: boolean; ring?: boolean | 'hang' | 'unknown' } = {}) {
  root = document.createElement('div');
  root.id = 'app';
  document.body.appendChild(root);
  const reports: Report[] = [];
  const lives: Array<{ link: BarLink; cmd: (c: string) => void; cancelled: boolean }> = [];
  const ringLaunches: any[] = [];
  const close = vi.fn();
  const guard = createStillGuard([BLOCKED_CAMERA_ID]);
  const { source, calls, access } = fakeSource(guard);
  let launch: unknown = params;
  act(() => {
    app = startBarApp({
      root: root!,
      readParams: () => launch,
      channel: {
        report: (link, e: BarEvent) => {
          reports.push({ nonce: link.nonce, state: e.state, reason: e.reason });
          // The service answers at once, unless the test says it never does.
          return opts.answer === false ? new Promise(() => {}) : Promise.resolve();
        },
        live: (link, cmd) => {
          const l = { link, cmd, cancelled: false };
          lives.push(l);
          return () => { l.cancelled = true; };
        },
      },
      launchRing: (p) => {
        ringLaunches.push(p);
        if (opts.ring === 'hang') return new Promise(() => {});
        if (opts.ring === 'unknown') return Promise.resolve(null);
        return Promise.resolve(opts.ring !== false);
      },
      close,
      source,
      guard,
    });
  });
  return {
    reports, lives, ringLaunches, close, calls, access, source, guard,
    said: () => reports.map((r) => r.state + ':' + r.reason),
    setParams: (p: unknown) => { launch = p; },
    relaunch: () => act(() => { document.dispatchEvent(new Event('webOSRelaunch')); }),
    bar: () => root!.querySelector('.dbar') as HTMLElement | null,
  };
}

const link = (nonce = N1, port = 41234) => ({ port, nonce });
const show = (cameraId = KITCHEN, cameraName = 'Kitchen', extra: object = {}) => ({
  mode: 'show', cameraId, cameraName, kind: 'ding', at: 1000,
  access: { token: TOKEN, hardwareId: 'hw-1' }, report: link(),
  ...extra,
});
const key = (keyCode: number) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'keyCode', { value: keyCode });
  act(() => { document.dispatchEvent(e); });
};
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe('launch params', () => {
  it('show needs a whole positive camera id and a known kind; check and close need nothing else', () => {
    expect(parseBarParams({ mode: 'check' })).toMatchObject({ mode: 'check' });
    expect(parseBarParams({ mode: 'close' })).toMatchObject({ mode: 'close' });
    expect(parseBarParams(JSON.stringify(show()))).toEqual({ mode: 'show', cameraId: KITCHEN, cameraName: 'Kitchen', kind: 'ding', at: 1000 });
    expect(parseBarParams(show(KITCHEN, 'Kitchen', { cameraId: '11' }))).toMatchObject({ cameraId: 11 });
    expect(parseBarParams(show(KITCHEN, 'Kitchen', { kind: 'motion' }))).toMatchObject({ kind: 'motion' });
    for (const bad of [null, '', '{', {}, { mode: 'live' }, show(0), show(-3), show(1.5), show(KITCHEN, 'K', { cameraId: 'x' }), show(KITCHEN, 'K', { kind: 'siren' })]) {
      expect(parseBarParams(bad)).toBeNull();
    }
  });

  it('the report link and the access token are read apart, and the token never into the params the bar draws from', () => {
    expect(parseBarLink(show())).toEqual({ port: 41234, nonce: N1 });
    expect(parseBarAccess(JSON.stringify(show()))).toEqual({ token: TOKEN, hardwareId: 'hw-1' });
    expect(JSON.stringify(parseBarParams(show()))).not.toContain(TOKEN);
    for (const bad of [{ port: 0, nonce: N1 }, { port: 70000, nonce: N1 }, { port: 1.5, nonce: N1 }, { port: 41234, nonce: 'short' }, { port: 41234, nonce: 'Z'.repeat(32) }, null]) {
      expect(parseBarLink({ mode: 'show', report: bad })).toBeNull();
    }
    for (const bad of [{ token: '', hardwareId: 'h' }, { token: 'T' }, { token: 7, hardwareId: 'h' }, null]) {
      expect(parseBarAccess({ mode: 'show', access: bad })).toBeNull();
    }
  });
});

describe('the bar app: show', () => {
  it('renders the real in-app bar: exact copy and classes, in the notice slot', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    const bar = s.bar()!;
    expect(bar).not.toBeNull();
    expect(bar.closest('.notice')).not.toBeNull();
    expect(bar.getAttribute('role')).toBe('alert');
    expect(bar.querySelector('.dbar-thumb')).not.toBeNull();
    expect(bar.querySelector('.dbar-title .dbar-icon')).not.toBeNull();
    expect(bar.querySelector('.dbar-name')!.textContent).toBe("Someone's at the Kitchen");
    expect(bar.querySelector('.dbar-when')!.textContent).toBe('Just now · press OK to see them');
    expect(bar.querySelector('#dbar-watch')!.textContent).toContain('Watch');
    expect(bar.querySelector('#dbar-watch')!.classList.contains('focused')).toBe(true);
    expect(bar.querySelector('.dbar-hint')!.textContent).toBe('Back to dismiss');
    expect(s.close).not.toHaveBeenCalled();
  });

  it('motion reads "Motion at the {name}"', async () => {
    const s = start(show(KITCHEN, 'Kitchen', { kind: 'motion' }));
    await advance(DRAWN_MS);
    expect(s.bar()!.querySelector('.dbar-name')!.textContent).toBe('Motion at the Kitchen');
  });

  it('opens the live line for its launch at once, and says ready (shown) only once the bar is drawn', async () => {
    const s = start(show());
    expect(s.lives.map((l) => l.link)).toEqual([link()]);
    expect(s.reports).toEqual([]); // not yet drawn
    await advance(DRAWN_MS);
    expect(s.reports).toEqual([{ nonce: N1, state: 'ready', reason: 'shown' }]);
  });

  it('the access token goes to the picture source only: not in a report, the DOM or storage', async () => {
    localStorage.clear();
    const s = start(show());
    await advance(STILL_REFRESH_MS + DRAWN_MS);
    expect(s.access[0]).toEqual({ token: TOKEN, hardwareId: 'hw-1' });
    expect(s.calls.length).toBeGreaterThan(0);
    expect(s.calls.every((c) => c.token === TOKEN)).toBe(true);
    expect(JSON.stringify(s.reports)).not.toContain(TOKEN);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
  });

  it('OK (Watch) opens Ring at that doorbell\'s view itself, then reports watch (ok) and closes', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    key(OK);
    await advance(PRESS_MS);
    await advance(0);
    expect(s.ringLaunches).toEqual([{ alert: { cameraId: KITCHEN, cameraName: 'Kitchen', kind: 'ding', at: 1000 } }]);
    expect(s.said()).toEqual(['ready:shown', 'watch:ok']);
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(s.lives[0].cancelled).toBe(true);
    window.dispatchEvent(new Event('pagehide'));
    expect(s.reports).toHaveLength(2);
  });

  it('Watch: Ring\'s launch refused says launch-failed (the service then opens Ring); a launch that never answers still closes within 2 s', async () => {
    const s = start(show(), { ring: false });
    await advance(DRAWN_MS);
    key(OK);
    await advance(PRESS_MS);
    await advance(0);
    expect(s.said()).toEqual(['ready:shown', 'watch:launch-failed']);

    if (app) app.stop();
    preactRender(null, root!);
    root!.remove();
    const h = start(show(), { ring: 'hang', answer: false });
    await advance(DRAWN_MS);
    key(OK);
    await advance(PRESS_MS);
    await advance(CLOSE_LIMIT_MS);
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it("Watch: no answer from the TV in time is not a refusal: watch (launch-unknown), so the service opens Ring only if it didn't open", async () => {
    const s = start(show(), { ring: 'unknown' });
    await advance(DRAWN_MS);
    key(OK);
    await advance(PRESS_MS);
    await advance(0);
    expect(s.ringLaunches).toHaveLength(1);
    expect(s.said()).toEqual(['ready:shown', 'watch:launch-unknown']);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('Back reports closed (back), then closes', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    key(BACK);
    await advance(0);
    expect(s.said()).toEqual(['ready:shown', 'closed:back']);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('closes by itself at 30 s with closed (timeout), not before', async () => {
    const s = start(show());
    await advance(DOORBELL_BAR_MS - 100);
    expect(s.close).not.toHaveBeenCalled();
    expect(s.reports).toHaveLength(1);
    await advance(100);
    await advance(0);
    expect(s.said()).toEqual(['ready:shown', 'closed:timeout']);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('closes even when the service never answers a report (within half a second)', async () => {
    const s = start(show(), { answer: false });
    await advance(DRAWN_MS);
    key(BACK);
    await advance(REPORT_WAIT_MS - 10);
    expect(s.close).not.toHaveBeenCalled();
    await advance(10);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('M1: a close takes the bar down at once; with window.close() doing nothing, no timer or picture request carries on', async () => {
    const s = start(show(), { answer: false });
    await advance(STILL_REFRESH_MS + DRAWN_MS);
    key(BACK);
    await advance(0);
    expect(root!.innerHTML).toBe(''); // unmounted before the report is even answered
    expect(s.guard.allows(KITCHEN)).toBe(false);
    expect(s.access[s.access.length - 1]).toBeNull();
    const n = s.calls.length;
    await advance(CLOSE_LIMIT_MS);
    expect(s.close).toHaveBeenCalledTimes(1); // and it does nothing here
    expect(s.lives[0].cancelled).toBe(true);
    await advance(DOORBELL_BAR_MS * 2);
    expect(s.calls).toHaveLength(n);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the service asking (close on the live line) closes it: closed (service)', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    act(() => s.lives[0].cmd('close'));
    await advance(0);
    expect(s.said()).toEqual(['ready:shown', 'closed:service']);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('a close relaunch closes it too', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    s.setParams({ mode: 'close' });
    s.relaunch();
    await advance(0);
    expect(s.said()).toEqual(['ready:shown', 'closed:service']);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('the window going away by itself while the bar shows reports closed (early)', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    window.dispatchEvent(new Event('pagehide'));
    expect(s.said()).toEqual(['ready:shown', 'closed:early']);
  });

  it('M4: a failure after the first render (an effect, a later render) closes cleanly with error (render)', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    act(() => { window.dispatchEvent(new ErrorEvent('error', { message: 'boom' })); });
    await advance(0);
    expect(s.said()).toEqual(['ready:shown', 'error:render']);
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(root!.innerHTML).toBe('');
  });

  it('a relaunch with new params switches the camera (fresh token, new live line), restarts the 30 s and reports ready again; it never activates the window', async () => {
    const activate = vi.fn();
    (window as any).webOSSystem = { activate };
    const s = start(show());
    await advance(STILL_REFRESH_MS + 10);
    expect(s.calls.every((c) => c.id === KITCHEN)).toBe(true);
    await advance(20000);
    s.setParams(show(FRONT, 'Front Door', { at: 2000, access: { token: 'FRESH', hardwareId: 'hw-1' }, report: link(N2) }));
    s.relaunch();
    await advance(DRAWN_MS);
    expect(activate).not.toHaveBeenCalled(); // the app underneath keeps the foreground
    expect(s.bar()!.querySelector('.dbar-name')!.textContent).toBe("Someone's at the Front Door");
    expect(s.reports[s.reports.length - 1]).toEqual({ nonce: N2, state: 'ready', reason: 'shown' });
    expect(s.lives.map((l) => [l.link.nonce, l.cancelled])).toEqual([[N1, true], [N2, false]]);
    const before = s.calls.length;
    await advance(STILL_REFRESH_MS * 2 + 10);
    const after = s.calls.slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((c) => c.id === FRONT && c.token === 'FRESH')).toBe(true);
    // Kitchen is no longer allowed: the guard follows the camera the bar was launched with.
    expect(s.guard.allows(KITCHEN)).toBe(false);
    await advance(DOORBELL_BAR_MS - 100 - (STILL_REFRESH_MS * 2 + 10) - DRAWN_MS);
    expect(s.close).not.toHaveBeenCalled();
    await advance(200);
    expect(s.reports[s.reports.length - 1]).toEqual({ nonce: N2, state: 'closed', reason: 'timeout' });
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it('a show relaunch after the bar was dismissed (window not gone yet) shows a fresh bar that still answers keys', async () => {
    const s = start(show(), { answer: false });
    await advance(DRAWN_MS);
    key(BACK);
    s.setParams(show(KITCHEN, 'Kitchen', { at: 3000 }));
    s.relaunch();
    await advance(REPORT_WAIT_MS + 10);
    expect(s.close).not.toHaveBeenCalled();
    expect(s.bar()).not.toBeNull();
    key(BACK);
    await advance(REPORT_WAIT_MS + 10);
    expect(s.said()).toEqual(['ready:shown', 'closed:back', 'ready:shown', 'closed:back']);
    expect(s.close).toHaveBeenCalledTimes(1);
  });

  it("invalid camera: the bar shows with the copy unchanged and a dark thumbnail; no picture is ever asked for", async () => {
    const s = start(show(BLOCKED_CAMERA_ID, "invalid camera"));
    await advance(STILL_REFRESH_MS * 4);
    const bar = s.bar()!;
    expect(bar.querySelector('.dbar-name')!.textContent).toBe("Someone's at the invalid camera");
    expect(bar.querySelector('.dbar-thumb')!.children).toHaveLength(0);
    expect(s.source.fetch).not.toHaveBeenCalled();
    expect(s.guard.allows(BLOCKED_CAMERA_ID)).toBe(false);
  });

  it('bad params: reports error (bad-params) and closes, drawing nothing', async () => {
    const s = start({ mode: 'show', cameraName: 'Kitchen', report: link() });
    await advance(REPORT_WAIT_MS);
    expect(s.reports).toEqual([{ nonce: N1, state: 'error', reason: 'bad-params' }]);
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(root!.innerHTML).toBe('');
  });
});

describe('the bar app: check', () => {
  it('draws nothing, says ready (check) at once with its live line open, and holds the window for about a second', async () => {
    const s = start({ mode: 'check', report: link() });
    await advance(0);
    expect(s.reports).toEqual([{ nonce: N1, state: 'ready', reason: 'check' }]);
    expect(s.lives.map((l) => l.link)).toEqual([link()]);
    expect(root!.innerHTML).toBe('');
    await advance(CHECK_HOLD_MS - 50);
    expect(s.close).not.toHaveBeenCalled();
    await advance(60);
    expect(s.close).toHaveBeenCalledTimes(1);
    expect(s.lives[0].cancelled).toBe(true);
    expect(s.source.fetch).not.toHaveBeenCalled();
  });

  it('a check relaunch while a bar shows reports ready and leaves the bar up', async () => {
    const s = start(show());
    await advance(DRAWN_MS);
    s.setParams({ mode: 'check', report: link(N2) });
    s.relaunch();
    await advance(CHECK_HOLD_MS + 100);
    expect(s.reports).toEqual([{ nonce: N1, state: 'ready', reason: 'shown' }, { nonce: N2, state: 'ready', reason: 'check' }]);
    expect(s.close).not.toHaveBeenCalled();
    expect(s.bar()).not.toBeNull();
  });

  it('a show relaunch during the check hold shows the bar', async () => {
    const s = start({ mode: 'check', report: link() });
    await advance(100);
    s.setParams(show(KITCHEN, 'Kitchen', { report: link(N2) }));
    s.relaunch();
    await advance(CHECK_HOLD_MS + DRAWN_MS);
    expect(s.close).not.toHaveBeenCalled();
    expect(s.bar()).not.toBeNull();
    expect(s.said()).toEqual(['ready:check', 'ready:shown']);
  });
});

describe('never video', () => {
  it('no <video> (or <audio>) element is ever created, across a whole show with pictures, a switch and the close', async () => {
    const created: string[] = [];
    const realCreate = document.createElement.bind(document);
    const realCreateNS = document.createElementNS.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string, o?: any) => {
      created.push(String(tag).toLowerCase());
      return realCreate(tag, o);
    }) as any);
    // Preact 11 makes every element with createElementNS.
    const spyNS = vi.spyOn(document, 'createElementNS').mockImplementation(((ns: string, tag: string, o?: any) => {
      created.push(String(tag).toLowerCase());
      return realCreateNS(ns, tag, o);
    }) as any);
    const seen: string[] = [];
    const mo = new MutationObserver((list) => {
      list.forEach((m) => m.addedNodes.forEach((n) => {
        if (n.nodeType === 1) {
          const el = n as Element;
          seen.push(el.tagName.toLowerCase());
          el.querySelectorAll('*').forEach((c) => seen.push(c.tagName.toLowerCase()));
        }
      }));
    });
    mo.observe(document.body, { childList: true, subtree: true });
    try {
      const s = start(show());
      await advance(STILL_REFRESH_MS * 3);
      s.setParams(show(FRONT, 'Front Door', { report: link(N2) }));
      s.relaunch();
      await advance(STILL_REFRESH_MS * 3);
      key(OK);
      await advance(PRESS_MS + REPORT_WAIT_MS);
      await act(async () => { await Promise.resolve(); });
      mo.takeRecords();
      expect(created).toContain('img'); // the pictures were drawn
      expect(created.filter((t) => t === 'video' || t === 'audio')).toEqual([]);
      expect(seen.filter((t) => t === 'video' || t === 'audio')).toEqual([]);
      expect(document.querySelectorAll('video, audio')).toHaveLength(0);
    } finally {
      mo.disconnect();
      spy.mockRestore();
      spyNS.mockRestore();
    }
  });
});
