// @vitest-environment jsdom
// Move camera in Live View (camera controls Task 4): the Move button, Move mode's arrow keys and its
// hint, and how it gives way to the zoom, the siren and a lost session. Driven by remote keys through
// the real ScreenStack, FocusProvider, useAutoHide, useZoomKeys and ControlBar, with a fake session
// and a fake pan/tilt adapter.
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LiveView } from '../../src/screens/LiveView';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import type { LiveState, Unavailable } from '../../src/live/liveSession';
import type { PtzAxis, PtzDirection, PtzHaltKind, PtzHaltReason, PtzPosition } from '../../src/live/ptz';
import { MOVE_FLASH_MS, MOVE_HINT, MSG_MOVE_LIMIT, MSG_MOVE_UNAVAILABLE, SETTLE_MAX_MS, SETTLE_POLL_MS } from '../../src/live/useMoveKeys';
import { resetSirenState } from '../../src/ring/sirenState';
import { resetRepliesCache } from '../../src/ring/replies';
import { afterEnter } from '../motionHelpers';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { CAM_CAPS } from '../fakes/camera';

const CH_UP = 33;
const LEFT = 37;
const UP = 38;
const RIGHT = 39;
const DOWN = 40;
const OK = 13;
const BACK = 461;
const STOP = 413;
const PAUSE = 19;
const PLAY = 415;
const PLAY_PAUSE = 10252;

const URL_OFF = 'https://api.ring.com/clients_api/doorbots/7/siren_off';

beforeEach(() => {
  localStorage.clear();
  resetSirenState();
  resetRepliesCache();
  vi.useFakeTimers();
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

/** Kitchen: a pan/tilt camera (every pan/tilt kind gets Move, owner ruling). */
const cam = (over: Partial<Camera> = {}): Camera => ({
  id: 7, name: 'Kitchen', kind: 'stickup_cam_mini_ptz_v1', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: true, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false,
  iconName: 'camera', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, canMove: true, ...over,
});
/** The other Downstairs: a mini that cannot move. */
const MINI = { kind: 'stickup_cam_mini_v2', canMove: false };

class FakePtz {
  steps: Array<[PtzAxis, PtzDirection]> = [];
  gets = 0;
  position: PtzPosition = { pan: 0, tilt: 0 };
  /** What successive get()s return (the camera still moving); `position` once used up. */
  reads: PtzPosition[] = [];
  /** get() never answers (a read that hangs). */
  hangGets = false;
  getsInFlight = 0;
  /** A step sent while a read was outstanding, or a read while a step was: never allowed. */
  overlaps = 0;
  busy = false;
  private settle: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  private haltLs: Array<(a: PtzAxis, r: PtzHaltReason, k: PtzHaltKind) => void> = [];
  step(axis: PtzAxis, dir: PtzDirection) {
    if (this.busy) return Promise.reject(new Error('BUSY'));
    if (this.getsInFlight > 0) this.overlaps++;
    this.busy = true;
    this.steps.push([axis, dir]);
    return new Promise<void>((resolve, reject) => {
      this.settle = {
        resolve: () => { this.busy = false; resolve(); },
        reject: (e) => { this.busy = false; reject(e); },
      };
    });
  }
  get() {
    this.gets++;
    if (this.busy) this.overlaps++;
    if (this.hangGets) return new Promise<PtzPosition>(() => {});
    const pos = this.reads.length ? this.reads.shift()! : this.position;
    this.getsInFlight++;
    return Promise.resolve(pos).then((v) => { this.getsInFlight--; return v; });
  }
  onHalted(cb: (a: PtzAxis, r: PtzHaltReason, k: PtzHaltKind) => void) {
    this.haltLs.push(cb);
    return () => { this.haltLs = this.haltLs.filter((l) => l !== cb); };
  }
  /** The camera acknowledges the step in flight. */
  ack() { const s = this.settle; this.settle = null; if (s) s.resolve(); }
  fail(code: string) { const s = this.settle; this.settle = null; if (s) s.reject(new Error(code)); }
  halt(axis: PtzAxis, reason: PtzHaltReason, kind: PtzHaltKind = 'halted') { this.haltLs.slice().forEach((l) => l(axis, reason, kind)); }
  get listeners() { return this.haltLs.length; }
}

class FakeSession {
  state: LiveState = 'connecting';
  reason: Unavailable | undefined;
  stream: any = null;
  ptz: FakePtz | null = null;
  isRunning = true;
  listeners: Array<(s: LiveState, r?: Unavailable) => void> = [];
  start = vi.fn();
  stop = vi.fn(async () => {});
  setAudio = vi.fn();
  constructor(public options: any) {}
  onChange(cb: any) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter((l) => l !== cb); }; }
  emit(s: LiveState, r?: Unavailable) { this.state = s; this.reason = r; this.listeners.slice().forEach((l) => l(s, r)); }
}

function Under(props: { name: string; active: boolean }) {
  return <div class="under" data-name={props.name} data-active={props.active ? 'yes' : 'no'}>{props.name}</div>;
}

function setup(opts: { camera?: Camera; popup?: boolean } = {}) {
  let camera = opts.camera || cam();
  const request = vi.fn(async () => ({}));
  const sessions: FakeSession[] = [];
  const createSession = vi.fn((_c: unknown, _cam: Camera, o: any) => { const s = new FakeSession(o); sessions.push(s); return s as any; });
  let router!: Router;
  const Grab = () => { router = useRouter(); return null; };
  const ui = () => {
    const ctx = { client: { request }, cameras: [camera], locations: [], reloadDevices: vi.fn(async () => {}), snapshots: null } as unknown as AppContextValue;
    return (
      <AppContext.Provider value={ctx}>
        <ScreenStack
          initial={{ name: 'dashboard' }}
          render={(route: Route, active: boolean) => {
            if (route.name === 'live') return <LiveView active={active} cameraId={route.cameraId} createSession={createSession as any} />;
            if (route.name === 'doorbell') return <DoorbellPopup active={active} cameraId={route.cameraId} createSession={createSession as any} />;
            return <Under name={route.name} active={active} />;
          }}
        >
          <Grab />
        </ScreenStack>
      </AppContext.Provider>
    );
  };
  const r = render(ui());
  const open = async () => {
    act(() => { router.push(opts.popup ? { name: 'doorbell', cameraId: 7 } : { name: 'live', cameraId: 7 }); });
    await afterEnter();
  };
  const reload = (c: Camera) => { camera = c; act(() => { r.rerender(ui()); }); };
  return { r, request, sessions, createSession, router: () => router, open, reload };
}
type H = ReturnType<typeof setup>;

const q = (h: H, sel: string) => h.r.container.querySelector(sel) as HTMLElement | null;
const key = (keyCode: number, extra: object = {}) => act(() => { fireEvent.keyDown(document, { keyCode, ...extra }); });
const tick = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
const focusedId = (h: H) => { const f = q(h, '.focused'); return f ? f.id : null; };
const dashboardActive = (h: H) => q(h, '.under[data-name="dashboard"]')!.getAttribute('data-active') === 'yes';
const hint = (h: H) => { const el = q(h, '.move-hint'); return el ? el.textContent : null; };
const transform = (h: H) => q(h, '.zoom-pane')!.style.transform;

/** Opens Live View with the session live and its pan/tilt adapter ready. */
async function openLive(opts: { camera?: Camera; popup?: boolean; ptz?: boolean } = {}) {
  const h = setup(opts);
  await h.open();
  const s = h.sessions[0];
  if (opts.ptz !== false) s.ptz = new FakePtz();
  act(() => s.emit('live'));
  await flush();
  return h;
}

/** Focus Move (jsdom has no layout for arrow moves; the pointer focuses it), then OK on the remote. */
async function enterMove(h: H) {
  expect(focusedId(h)).toBe('live-pause');
  act(() => { fireEvent.mouseEnter(q(h, '#live-move')!); });
  expect(focusedId(h)).toBe('live-move');
  await key(OK);
  await flush();
  expect(hint(h)).toBe(MOVE_HINT);
}

const ptzOf = (h: H, i = 0) => h.sessions[i].ptz as FakePtz;

describe('the gate', () => {
  it('a camera that can move (Kitchen, a pan/tilt kind) has Move after Zoom; Live View offers Move to its session', async () => {
    const h = await openLive();
    const ids = Array.prototype.map.call(h.r.container.querySelectorAll('.cb .cb-btn'), (b: HTMLElement) => b.id);
    expect(ids).toEqual(['live-pause', 'live-stop', 'live-mute', 'live-zoom', 'live-move', 'live-reply', 'live-info', 'live-siren']);
    expect(q(h, '#live-move')!.textContent).toBe('Move');
    expect(q(h, '.cb')!.classList.contains('cb-move-wide')).toBe(true);
    expect(h.createSession.mock.calls[0][2]).toEqual({ audio: true, move: true });
  });

  it('a camera that cannot move (the mini Downstairs) has no Move button and no Move mode', async () => {
    const h = await openLive({ camera: cam(Object.assign({ id: 7, name: 'Downstairs' }, MINI)), ptz: false });
    expect(q(h, '#live-move')).toBeNull();
    expect(q(h, '.cb')!.classList.contains('cb-move-wide')).toBe(false);
    expect(q(h, '.move-hint')).toBeNull();
  });

  it('the doorbell (cannot move) has no Move in its pop-up', async () => {
    const h = await openLive({ camera: cam({ kind: 'lpd_v2', isDoorbell: true, canMove: false }), popup: true, ptz: false });
    expect(q(h, '#live-move')).toBeNull();
  });

  it('Move is disabled until the session is live with its pan/tilt adapter', async () => {
    const h = setup();
    await h.open();
    const btn = () => q(h, '#live-move')!;
    expect(btn().getAttribute('aria-disabled')).toBe('true');
    act(() => h.sessions[0].emit('live')); // live, but no adapter (e.g. the liveview/start fallback)
    await flush();
    expect(btn().getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(btn());
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    h.sessions[0].ptz = new FakePtz();
    act(() => h.sessions[0].emit('live'));
    await flush();
    expect(btn().getAttribute('aria-disabled')).toBe('false');
  });
});

describe('final review fixes', () => {
  it('a camera Ring marks as shared with this account has no Move, and its session is not offered Move', async () => {
    const h = await openLive({ camera: cam({ shared: true }), ptz: false });
    expect(q(h, '#live-move')).toBeNull();
    expect(q(h, '.cb')!.classList.contains('cb-move-wide')).toBe(false);
    expect(h.createSession.mock.calls[0][2]).toEqual({ audio: true, move: false });
  });

  it('the remote Pause key leaves Move mode, and Move is disabled while paused', async () => {
    const h = await openLive();
    await enterMove(h);
    await key(PAUSE);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    expect(q(h, '.live-pill')!.textContent).toBe('PAUSED');
    const btn = q(h, '#live-move')!;
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(btn.getAttribute('aria-label')).toBe('Move. Not available while the picture is paused.');
    fireEvent.click(btn);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    await key(LEFT);
    expect(ptzOf(h).steps).toEqual([]);
    // Play: Move works again.
    await key(PLAY);
    await flush();
    expect(q(h, '#live-move')!.getAttribute('aria-disabled')).toBe('false');
    act(() => { fireEvent.click(q(h, '#live-move')!); });
    await flush();
    expect(hint(h)).toBe(MOVE_HINT);
  });

  it('Play/Pause pausing also leaves Move mode; a step in flight sends nothing more', async () => {
    const h = await openLive();
    await enterMove(h);
    await key(LEFT);
    await key(PLAY_PAUSE);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    ptzOf(h).ack();
    await flush();
    await key(RIGHT);
    expect(ptzOf(h).steps).toEqual([['pan', 'LEFT']]);
  });

  it('Stop leaves Move mode, and Move is gone with the stopped picture', async () => {
    const h = await openLive();
    await enterMove(h);
    await key(STOP);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    expect(q(h, '#live-move')).toBeNull();
    await key(LEFT);
    expect(ptzOf(h).steps).toEqual([]);
  });
});

describe('Move mode', () => {
  it('shows the hint and the arrow pad; the bar is inert', async () => {
    const h = await openLive();
    await enterMove(h);
    expect(q(h, '.move-pad')).toBeTruthy();
    expect(q(h, '.cb')!.classList.contains('cb-inert')).toBe(true);
    expect(dashboardActive(h)).toBe(false);
  });

  it('each arrow sends one step: Left/Right pan, Up/Down tilt; the position is read after each', async () => {
    const h = await openLive();
    await enterMove(h);
    const p = ptzOf(h);
    const expected: Array<[number, [PtzAxis, PtzDirection]]> = [[LEFT, ['pan', 'LEFT']], [RIGHT, ['pan', 'RIGHT']], [UP, ['tilt', 'UP']], [DOWN, ['tilt', 'DOWN']]];
    let n = 0;
    for (const [k, step] of expected) {
      p.position = { pan: n * 10, tilt: -n };
      await key(k);
      expect(p.steps[n]).toEqual(step);
      p.ack();
      await flush();
      await tick(SETTLE_POLL_MS); // a second read agrees: settled
      await flush();
      n++;
      expect(p.gets).toBe(2 * n);
    }
    expect(p.steps.length).toBe(4);
    expect(p.overlaps).toBe(0);
    expect(q(h, '.move-pos')!.textContent).toBe('Pan 30 · Tilt -3');
    // The arrows moved the camera, not the bar's focus.
    expect(focusedId(h)).toBe('live-move');
  });

  it('Review Focus 4: presses while a step is in flight are dropped, not queued (key repeat too)', async () => {
    const h = await openLive();
    await enterMove(h);
    const p = ptzOf(h);
    await key(LEFT);
    expect(q(h, '.move-pad')!.getAttribute('data-moving')).toBe('left');
    await key(LEFT, { repeat: true });
    await key(LEFT, { repeat: true });
    await key(UP);
    await key(RIGHT);
    expect(p.steps).toEqual([['pan', 'LEFT']]);
    p.ack();
    await flush();
    await tick(SETTLE_POLL_MS);
    await flush();
    expect(p.steps).toEqual([['pan', 'LEFT']]); // nothing was queued
    expect(q(h, '.move-pad')!.getAttribute('data-moving')).toBeNull();
    await key(UP);
    expect(p.steps).toEqual([['pan', 'LEFT'], ['tilt', 'UP']]);
  });

  it('the position is shown only once it has settled: reads every 400 ms until two agree (Task 5: Pan 9 mid-move, 14 final)', async () => {
    expect(SETTLE_POLL_MS).toBe(400);
    const h = await openLive();
    await enterMove(h);
    const p = ptzOf(h);
    p.reads = [{ pan: 9, tilt: 0 }, { pan: 13, tilt: 0 }, { pan: 14, tilt: 0 }, { pan: 14, tilt: 0 }];
    await key(RIGHT);
    p.ack();
    await flush();
    expect(p.gets).toBe(1);
    expect(q(h, '.move-pos')).toBeNull(); // never the mid-move value
    // The arrow stays lit and presses are dropped while the camera settles.
    expect(q(h, '.move-pad')!.getAttribute('data-moving')).toBe('right');
    await key(LEFT);
    await tick(SETTLE_POLL_MS - 1);
    expect(p.gets).toBe(1);
    await tick(1);
    await flush();
    expect(p.gets).toBe(2);
    await key(UP);
    await tick(SETTLE_POLL_MS);
    await flush();
    expect(q(h, '.move-pos')).toBeNull();
    await tick(SETTLE_POLL_MS);
    await flush();
    expect(p.gets).toBe(4);
    expect(q(h, '.move-pos')!.textContent).toBe('Pan 14 · Tilt 0');
    expect(q(h, '.move-pad')!.getAttribute('data-moving')).toBeNull();
    expect(p.steps).toEqual([['pan', 'RIGHT']]);
    // Settled: no more reads, and the next press goes.
    await tick(5000);
    expect(p.gets).toBe(4);
    await key(LEFT);
    expect(p.steps).toEqual([['pan', 'RIGHT'], ['pan', 'LEFT']]);
    expect(p.overlaps).toBe(0);
  });

  it('back at the start, the position says so (not a stale mid-move value)', async () => {
    const h = await openLive();
    await enterMove(h);
    const p = ptzOf(h);
    p.reads = [{ pan: 0, tilt: 3 }, { pan: 0, tilt: 10 }, { pan: 0, tilt: 10 }];
    await key(UP);
    p.ack();
    await flush();
    for (let i = 0; i < 2; i++) { await tick(SETTLE_POLL_MS); await flush(); }
    expect(q(h, '.move-pos')!.textContent).toBe('Pan 0 · Tilt 10');
    p.reads = [{ pan: 0, tilt: 7 }, { pan: 0, tilt: 0 }, { pan: 0, tilt: 0 }];
    await key(DOWN);
    p.ack();
    await flush();
    expect(q(h, '.move-pos')!.textContent).toBe('Pan 0 · Tilt 10'); // the last settled value until this one settles
    for (let i = 0; i < 2; i++) { await tick(SETTLE_POLL_MS); await flush(); }
    expect(q(h, '.move-pos')!.textContent).toBe('Pan 0 · Tilt 0');
  });

  it('a camera that never settles: after 1.5 s the last read is shown and the next press goes', async () => {
    expect(SETTLE_MAX_MS).toBe(1500);
    const h = await openLive();
    await enterMove(h);
    const p = ptzOf(h);
    p.reads = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ pan: n, tilt: 0 }));
    await key(RIGHT);
    p.ack();
    await flush();
    for (let i = 0; i < 3; i++) { await tick(SETTLE_POLL_MS); await flush(); }
    expect(p.gets).toBe(4); // at 0, 400, 800 and 1200 ms
    expect(q(h, '.move-pos')).toBeNull();
    await key(LEFT);
    expect(p.steps.length).toBe(1);
    await tick(SETTLE_MAX_MS - 3 * SETTLE_POLL_MS);
    await flush();
    expect(p.gets).toBe(4); // no read starts after the deadline
    expect(q(h, '.move-pos')!.textContent).toBe('Pan 4 · Tilt 0');
    await key(LEFT);
    expect(p.steps.length).toBe(2);
    expect(p.overlaps).toBe(0);
  });

  it('a read that hangs past 1.5 s: the next step waits for it (reads and steps never overlap)', async () => {
    const h = await openLive();
    await enterMove(h);
    const p = ptzOf(h);
    p.hangGets = true;
    await key(RIGHT);
    p.ack();
    await flush();
    expect(p.gets).toBe(1);
    await tick(SETTLE_MAX_MS + 1000);
    await flush();
    expect(p.gets).toBe(1); // one read at a time
    await key(LEFT);
    expect(p.steps.length).toBe(1);
    expect(p.overlaps).toBe(0);
  });

  it('a read that fails is retried within the window; the step lock is released at the end', async () => {
    const h = await openLive();
    await enterMove(h);
    const p = ptzOf(h);
    let calls = 0;
    const real = p.get.bind(p);
    p.get = () => (++calls === 1 ? Promise.reject(new Error('RPC_TIMEOUT')) : real());
    p.position = { pan: 5, tilt: 5 };
    await key(RIGHT);
    p.ack();
    await flush();
    await tick(SETTLE_POLL_MS);
    await flush();
    await tick(SETTLE_POLL_MS);
    await flush();
    expect(q(h, '.move-pos')!.textContent).toBe('Pan 5 · Tilt 5');
    await key(LEFT);
    expect(p.steps.length).toBe(2);
  });

  it('OK does nothing in Move mode', async () => {
    const h = await openLive();
    await enterMove(h);
    await key(OK);
    await flush();
    expect(hint(h)).toBe(MOVE_HINT);
    expect(ptzOf(h).steps).toEqual([]);
  });

  it('Back finishes: no hint or pad, the focus is back on Move, the bar works; a second Back leaves', async () => {
    const h = await openLive();
    await enterMove(h);
    await key(LEFT);
    ptzOf(h).ack();
    await flush();
    await key(BACK);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    expect(q(h, '.move-pad')).toBeNull();
    expect(dashboardActive(h)).toBe(false);
    expect(focusedId(h)).toBe('live-move');
    expect(q(h, '.cb')!.classList.contains('cb-inert')).toBe(false);
    expect(h.r.container.querySelector('.live')!.getAttribute('data-controls')).toBe('visible');
    // The arrows are the bar's again: they send nothing.
    await key(LEFT);
    await key(UP);
    expect(ptzOf(h).steps.length).toBe(1);
    await key(BACK);
    expect(dashboardActive(h)).toBe(true);
  });

  it('Back with the bar hidden also lands on Move, with the bar shown', async () => {
    const h = await openLive();
    await enterMove(h);
    await tick(8000);
    expect(h.r.container.querySelector('.live')!.getAttribute('data-controls')).toBe('hidden');
    // The hint and pad do not fade.
    expect(hint(h)).toBe(MOVE_HINT);
    await key(UP);
    expect(ptzOf(h).steps).toEqual([['tilt', 'UP']]);
    await key(BACK);
    await flush();
    expect(h.r.container.querySelector('.live')!.getAttribute('data-controls')).toBe('visible');
    expect(focusedId(h)).toBe('live-move');
  });

  it("a Halted with LIMIT_REACHED shows Can't move further that way for 2 s", async () => {
    const h = await openLive();
    await enterMove(h);
    await key(RIGHT);
    ptzOf(h).ack();
    await flush();
    act(() => ptzOf(h).halt('pan', 'LIMIT_REACHED'));
    expect(hint(h)).toBe(MSG_MOVE_LIMIT);
    expect(MOVE_FLASH_MS).toBe(2000);
    await tick(1999);
    expect(hint(h)).toBe(MSG_MOVE_LIMIT);
    await tick(1);
    expect(hint(h)).toBe(MOVE_HINT);
    // Other halts stay quiet.
    act(() => ptzOf(h).halt('tilt', 'CALIBRATION_LOST'));
    act(() => ptzOf(h).halt('tilt', 'OTHER', 'aborted'));
    expect(hint(h)).toBe(MOVE_HINT);
  });

  it("a step the camera refuses or never answers shows Move isn't available right now for 2 s", async () => {
    const h = await openLive();
    await enterMove(h);
    await key(LEFT);
    ptzOf(h).fail('RPC_TIMEOUT');
    await flush();
    expect(hint(h)).toBe(MSG_MOVE_UNAVAILABLE);
    await tick(2000);
    expect(hint(h)).toBe(MOVE_HINT);
    // The step lock was released.
    await key(RIGHT);
    expect(ptzOf(h).steps.length).toBe(2);
  });

  it('leaving Move mode stops listening for halts', async () => {
    const h = await openLive();
    await enterMove(h);
    expect(ptzOf(h).listeners).toBe(1);
    await key(BACK);
    await flush();
    expect(ptzOf(h).listeners).toBe(0);
  });
});

describe('Review Focus 1: Move and Zoom never fight over the keys', () => {
  it('in Move mode Channel up does not zoom and the arrows never pan; after Back, zoom works again', async () => {
    const h = await openLive();
    await key(CH_UP);
    await key(CH_UP);
    const zoomed = transform(h);
    expect(zoomed).not.toBe('none');
    await enterMove(h);
    await key(CH_UP);
    expect(transform(h)).toBe(zoomed);
    await tick(8000); // bar hidden: at 2× these arrows would pan
    await key(RIGHT);
    expect(transform(h)).toBe(zoomed);
    expect(ptzOf(h).steps).toEqual([['pan', 'RIGHT']]);
    ptzOf(h).ack();
    await flush();
    await key(BACK);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    // Zoom is live again: Channel up zooms in further.
    await key(CH_UP);
    expect(transform(h)).not.toBe(zoomed);
    // And Back steps the zoom out rather than leaving.
    await key(BACK);
    expect(dashboardActive(h)).toBe(false);
  });

  it('the wheel does not zoom in Move mode', async () => {
    const h = await openLive();
    await enterMove(h);
    const layer = q(h, '.zoom')!;
    (layer as any).getBoundingClientRect = () => ({ left: 0, top: 0, width: 1920, height: 1080, right: 1920, bottom: 1080 });
    act(() => { fireEvent.wheel(layer, { deltaY: -100, clientX: 960, clientY: 540 }); });
    await tick(500);
    expect(transform(h)).toBe('none');
  });
});

describe('the siren takes priority', () => {
  it('the siren starting ends Move mode first: Stop siren has the focus and one OK stops it', async () => {
    const h = await openLive();
    await enterMove(h);
    h.reload(cam({ sirenSecondsRemaining: 20 }));
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    expect(focusedId(h)).toBe('siren-stop');
    await key(OK);
    await flush();
    expect(h.request).toHaveBeenLastCalledWith(URL_OFF, { method: 'PUT' });
    expect(ptzOf(h).steps).toEqual([]);
  });

  it('the siren starting with a step in flight: no step is sent after, and OK still stops the siren', async () => {
    const h = await openLive();
    await enterMove(h);
    await key(LEFT);
    h.reload(cam({ sirenSecondsRemaining: 20 }));
    await flush();
    ptzOf(h).ack();
    await flush();
    await key(RIGHT);
    expect(ptzOf(h).steps).toEqual([['pan', 'LEFT']]);
    expect(focusedId(h)).toBe('siren-stop');
  });

  it('while the siren sounds Move is disabled', async () => {
    const h = await openLive();
    h.reload(cam({ sirenSecondsRemaining: 20 }));
    await flush();
    const btn = q(h, '#live-move')!;
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    expect(focusedId(h)).toBe('siren-stop');
    fireEvent.click(btn);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
  });
});

describe('Review Focus 2: the session is lost mid-mode', () => {
  it("the hint says Move isn't available right now, nothing is sent, Move is disabled; it comes back on reconnect", async () => {
    const h = await openLive();
    await enterMove(h);
    const s = h.sessions[0];
    const old = ptzOf(h);
    s.ptz = null;
    act(() => s.emit('reconnecting'));
    await flush();
    expect(hint(h)).toBe(MSG_MOVE_UNAVAILABLE);
    expect(q(h, '#live-move')!.getAttribute('aria-disabled')).toBe('true');
    await key(LEFT);
    await key(UP);
    expect(old.steps).toEqual([]);
    // Still in Move mode: the arrows are not the zoom's or the bar's.
    expect(focusedId(h)).toBe('live-move');
    // Reconnected: a new session's adapter.
    const fresh = new FakePtz();
    s.ptz = fresh;
    act(() => s.emit('live'));
    await flush();
    expect(hint(h)).toBe(MOVE_HINT);
    expect(q(h, '#live-move')!.getAttribute('aria-disabled')).toBe('false');
    await key(DOWN);
    expect(fresh.steps).toEqual([['tilt', 'DOWN']]);
    expect(old.steps).toEqual([]);
  });

  it('a step in flight when the session goes: its late outcome changes nothing on the new one', async () => {
    const h = await openLive();
    await enterMove(h);
    const s = h.sessions[0];
    const old = ptzOf(h);
    await key(LEFT);
    s.ptz = null;
    act(() => s.emit('reconnecting'));
    const fresh = new FakePtz();
    s.ptz = fresh;
    act(() => s.emit('live'));
    await flush();
    old.fail('SESSION_CLOSED');
    await flush();
    expect(hint(h)).toBe(MOVE_HINT);
    await key(RIGHT);
    expect(fresh.steps).toEqual([['pan', 'RIGHT']]);
    expect(q(h, '.move-pos')).toBeNull();
  });

  it('Back still finishes while Move is unavailable, and lands on the (disabled) Move button', async () => {
    const h = await openLive();
    await enterMove(h);
    h.sessions[0].ptz = null;
    act(() => h.sessions[0].emit('reconnecting'));
    await key(BACK);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    expect(focusedId(h)).toBe('live-move');
  });

  it('Stop ends Move mode', async () => {
    const h = await openLive();
    await enterMove(h);
    await key(STOP);
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    expect(h.sessions[0].stop).toHaveBeenCalled();
  });

  it('the stream becoming unavailable ends Move mode', async () => {
    const h = await openLive();
    await enterMove(h);
    h.sessions[0].ptz = null;
    act(() => h.sessions[0].emit('unavailable', 'error'));
    await flush();
    expect(q(h, '.move-hint')).toBeNull();
    expect(q(h, '.move-pad')).toBeNull();
  });
});

describe('styles', () => {
  it('the hint, pad and position use theme tokens and text of at least 28px; the bar adds a Move slot', () => {
    const el = document.createElement('style');
    el.textContent = readFileSync('src/ui/app.css', 'utf8');
    document.head.appendChild(el);
    try {
      const sheet = el.sheet as CSSStyleSheet;
      const rule = (sel: string) => {
        let found: CSSStyleDeclaration | null = null;
        for (const r of Array.prototype.slice.call(sheet.cssRules) as CSSStyleRule[]) {
          if (r.selectorText && r.selectorText.split(',').map((x) => x.trim()).indexOf(sel) >= 0) found = r.style;
        }
        if (!found) throw new Error('no rule for ' + sel);
        return found;
      };
      for (const sel of ['.move-hint', '.move-pos']) {
        expect(parseInt(rule(sel).fontSize, 10)).toBeGreaterThanOrEqual(28);
        expect(rule(sel).color).toMatch(/^var\(--overlay-text/);
        expect(rule(sel).background || rule(sel).backgroundColor).toMatch(/^var\(--overlay-/);
      }
      expect(rule('.move-pad').background || rule('.move-pad').backgroundColor).toMatch(/^var\(--overlay-/);
      expect(rule('.cb.cb-move-wide').getPropertyValue('--cb-move').trim()).toBe('192px');
      expect(rule('.cb').width).toContain('var(--cb-move)');
    } finally {
      el.remove();
    }
  });
});
