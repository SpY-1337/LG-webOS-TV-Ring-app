// @vitest-environment jsdom
// Camera zoom in the full-screen live view and the doorbell view (camera zoom spec, plan Task 3).
// Driven by remote keys through the real ScreenStack, FocusProvider, useAutoHide and ControlBar.
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LiveView } from '../../src/screens/LiveView';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import { Button } from '../../src/ui/Button';
import type { Camera } from '../../src/ring/types';
import type { LiveState, Unavailable } from '../../src/live/liveSession';
import { offerSession } from '../../src/live/handoff';
import { handOffVideo } from '../../src/ui/LiveVideo';
import { resetSirenState } from '../../src/ring/sirenState';
import { resetRepliesCache } from '../../src/ring/replies';
import { ZOOM_IDENTITY, frameBox, pan, stepZoom, toTransform } from '../../src/ui/zoom/zoomModel';
import type { ZoomState } from '../../src/ui/zoom/zoomModel';
import { afterEnter, afterExit, afterPress } from '../motionHelpers';
import { expectNoBlack } from '../zoomHelpers';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { CAM_CAPS } from '../fakes/camera';

const CH_UP = 33;
const CH_DOWN = 34;
const LEFT = 37;
const UP = 38;
const RIGHT = 39;
const DOWN = 40;
const OK = 13;
const BACK = 461;

const URL_OFF = 'https://api.ring.com/clients_api/doorbots/7/siren_off';
const LIST = 'https://api.ring.com/ars/v2/replies?doorbot_id=7&feature=autoreply&country=GB';
const REPLIES = {
  feature: 'autoreply', replies: [],
  categories: [{ type: 'preset', category_name: 'UK English', replies: [{ reply_id: 'u1', reply_type: 'x', message: 'Hi! Can I help you?', audio_url: '' }] }],
};
const STILL = 'data:image/jpeg;base64,STILL7';

beforeEach(() => {
  localStorage.clear();
  resetSirenState();
  resetRepliesCache();
  vi.useFakeTimers();
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const cam = (over: Partial<Camera> = {}): Camera => ({
  id: 7, name: 'Kitchen', kind: 'stickup_cam_mini', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: true, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false,
  iconName: 'camera', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...over,
});

class FakeSession {
  state: LiveState = 'connecting';
  reason: Unavailable | undefined;
  stream: any = null;
  isRunning = true;
  listeners: Array<(s: LiveState, r?: Unavailable) => void> = [];
  start = vi.fn();
  stop = vi.fn(async () => {});
  setAudio = vi.fn();
  onChange(cb: any) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter((l) => l !== cb); }; }
  emit(s: LiveState, r?: Unavailable) { this.state = s; this.reason = r; this.listeners.slice().forEach((l) => l(s, r)); }
}

/** A stand-in for the screen under the live view (the Dashboard). */
function Under(props: { name: string; active: boolean }) {
  return <div class="under" data-name={props.name} data-active={props.active ? 'yes' : 'no'}>{props.name}</div>;
}

function setup(opts: { camera?: Camera; popup?: boolean; still?: boolean } = {}) {
  let camera = opts.camera || cam();
  const request = vi.fn(async (url: string) => (url === LIST ? REPLIES : {}));
  const sessions: FakeSession[] = [];
  const createSession = vi.fn(() => { const s = new FakeSession(); sessions.push(s); return s as any; });
  const snapshots = { get: (id: number) => (opts.still && id === 7 ? STILL : null), subscribe: () => () => {}, refresh: vi.fn(async () => {}) };
  let router!: Router;
  const Grab = () => { router = useRouter(); return null; };
  const ui = () => {
    const ctx = { client: { request }, cameras: [camera], locations: [], reloadDevices: vi.fn(async () => {}), snapshots } as unknown as AppContextValue;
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
  /** A device reload: the same camera as a new object with new Ring data. */
  const reload = (c: Camera) => { camera = c; act(() => { r.rerender(ui()); }); };
  return { r, request, sessions, createSession, router: () => router, open, reload };
}
type H = ReturnType<typeof setup>;

const q = (h: H, sel: string) => h.r.container.querySelector(sel) as HTMLElement | null;
const key = (keyCode: number) => act(() => { fireEvent.keyDown(document, { keyCode }); });
const tick = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
/** The live view's (not a covered one's) zoom pane. */
const pane = (h: H) => q(h, '.zoom-pane')!;
const transform = (h: H) => pane(h).style.transform;
const expectZoom = (h: H, s: ZoomState) => expect(transform(h)).toBe(s.level > 1 ? toTransform(s) : 'none');
const controls = (h: H) => q(h, '.live')!.getAttribute('data-controls');
const focusedId = (h: H) => { const f = q(h, '.focused'); return f ? f.id : null; };
const dashboardActive = (h: H) => q(h, '.under[data-name="dashboard"]')!.getAttribute('data-active') === 'yes';
const at = (level: number): ZoomState => ({ level, cx: 0.5, cy: 0.5 });
/** Lets the control bar hide (4 s, or the doorbell banner's 8 s). */
const hideBar = async (h: H) => { await tick(8000); expect(controls(h)).toBe('hidden'); };

async function openLive(opts: { camera?: Camera; popup?: boolean; still?: boolean } = {}) {
  const h = setup(opts);
  await h.open();
  return h;
}

for (const popup of [false, true]) {
  const where = popup ? 'the doorbell view' : 'live view';
  describe('zoom keys in ' + where, () => {
    it('Channel up zooms, the arrows pan with the bar hidden, OK shows the bar, Back steps out then leaves', async () => {
      const h = await openLive({ popup });
      expectZoom(h, ZOOM_IDENTITY);
      await hideBar(h);
      await key(CH_UP);
      expectZoom(h, at(1.5));
      await key(CH_UP);
      expectZoom(h, at(2));
      // Channel keys never bring the bar back.
      expect(controls(h)).toBe('hidden');

      const focusBefore = focusedId(h);
      await key(RIGHT);
      let z = pan(at(2), 0.1, 0);
      expectZoom(h, z);
      await key(DOWN);
      z = pan(z, 0, 0.1);
      expectZoom(h, z);
      // Panning: no bar, and the bar's focus did not move.
      expect(controls(h)).toBe('hidden');
      expect(focusedId(h)).toBe(focusBefore);

      // OK brings the bar back at the same zoom (and presses nothing).
      await key(OK);
      expect(controls(h)).toBe('visible');
      expectZoom(h, z);
      expect(h.sessions[0].stop).not.toHaveBeenCalled();
      // With the bar showing, the arrows move its focus, not the picture.
      await key(LEFT);
      expectZoom(h, z);

      await key(BACK);
      expectZoom(h, stepZoom(z, -1));
      expect(q(h, '.zoom-badge')!.textContent).toBe('1.5×');
      await key(BACK);
      expectZoom(h, ZOOM_IDENTITY);
      expect(dashboardActive(h)).toBe(false);
      await key(BACK);
      expect(dashboardActive(h)).toBe(true);
    });

    it('Channel down zooms out and never goes under 1×', async () => {
      const h = await openLive({ popup });
      await key(CH_UP);
      await key(CH_UP);
      await key(CH_DOWN);
      expectZoom(h, at(1.5));
      await key(CH_DOWN);
      await key(CH_DOWN);
      expectZoom(h, ZOOM_IDENTITY);
      expect(dashboardActive(h)).toBe(false);
    });

    it('Review Focus 1: from the box opened at 3×, Back reaches the Dashboard in at most 5 presses', async () => {
      const h = await openLive({ popup });
      for (let i = 0; i < 3; i++) await key(CH_UP);
      expectZoom(h, at(3));
      fireEvent.click(q(h, '#live-zoom')!);
      await flush();
      expect(q(h, '.zoom-box')).toBeTruthy();
      let presses = 0;
      while (!dashboardActive(h) && presses < 10) {
        await key(BACK);
        presses++;
      }
      expect(dashboardActive(h)).toBe(true);
      expect(presses).toBeLessThanOrEqual(5);
    });

    it('the Zoom button opens the box: arrows move it, OK zooms into it, and the bar is inert meanwhile', async () => {
      const h = await openLive({ popup });
      const video = q(h, 'video') as HTMLVideoElement;
      expect(q(h, '#live-zoom')!.textContent).toBe('Zoom');
      fireEvent.click(q(h, '#live-zoom')!);
      await flush();
      expect(q(h, '.zoom-box')).toBeTruthy();
      const bar = q(h, '.cb')!;
      expect(bar.classList.contains('cb-inert')).toBe(true);
      // A pointer click on a bar button does nothing while the box is open.
      fireEvent.click(q(h, '#live-mute')!);
      await afterPress();
      expect(video.muted).toBe(false);
      await key(RIGHT);
      await key(RIGHT);
      await key(UP);
      await key(OK);
      expect(q(h, '.zoom-box')).toBeNull();
      expectZoom(h, frameBox({ cx: 0.7, cy: 0.4 }, 2));
      expect(q(h, '.cb')!.classList.contains('cb-inert')).toBe(false);
      // The bar works again.
      fireEvent.click(q(h, '#live-mute')!);
      await afterPress();
      expect(video.muted).toBe(true);
    });

    it('Back cancels the box and restores the zoom it was opened at', async () => {
      const h = await openLive({ popup });
      await key(CH_UP);
      await key(CH_UP);
      fireEvent.click(q(h, '#live-zoom')!);
      await flush();
      expectZoom(h, ZOOM_IDENTITY);
      await key(BACK);
      expect(q(h, '.zoom-box')).toBeNull();
      expectZoom(h, at(2));
      expect(dashboardActive(h)).toBe(false);
    });

    it('Review Focus 2: the siren starting at 2× with the bar hidden: Stop siren has the focus and OK stops it; the zoom stays', async () => {
      const h = await openLive({ popup });
      await key(CH_UP);
      await key(CH_UP);
      await hideBar(h);
      h.reload(cam({ sirenSecondsRemaining: 20 }));
      await flush();
      expect(q(h, '#siren-stop')).toBeTruthy();
      expect(focusedId(h)).toBe('siren-stop');
      await key(OK);
      await flush();
      expect(h.request).toHaveBeenLastCalledWith(URL_OFF, { method: 'PUT' });
      expectZoom(h, at(2));
      expect(q(h, '.zoom-box')).toBeNull();
    });

    it('the siren starting while the box is open closes it, so OK still stops the siren', async () => {
      const h = await openLive({ popup });
      await key(CH_UP);
      await key(CH_UP);
      fireEvent.click(q(h, '#live-zoom')!);
      await flush();
      await key(RIGHT); // the box moved: OK would frame (0.6, 0.5) if it were still open
      h.reload(cam({ sirenSecondsRemaining: 20 }));
      await flush();
      expect(q(h, '.zoom-box')).toBeNull();
      expectZoom(h, at(2)); // restored, not framed
      expect(focusedId(h)).toBe('siren-stop');
      await key(OK);
      await flush();
      expect(h.request).toHaveBeenLastCalledWith(URL_OFF, { method: 'PUT' });
      expectZoom(h, at(2));
    });

    it('while the siren sounds the Zoom button cannot open the box', async () => {
      const h = await openLive({ popup });
      h.reload(cam({ sirenSecondsRemaining: 20 }));
      await flush();
      const zoomBtn = q(h, '#live-zoom')!;
      expect(zoomBtn.getAttribute('aria-disabled')).toBe('true');
      fireEvent.click(zoomBtn);
      await afterPress();
      expect(q(h, '.zoom-box')).toBeNull();
    });

    it('Review Focus 3: the stream restarting at 2× keeps the zoom (and an open box)', async () => {
      const h = await openLive({ popup });
      const s = h.sessions[0];
      act(() => s.emit('live'));
      await key(CH_UP);
      await key(CH_UP);
      await hideBar(h); // with the bar showing the arrows move its focus
      await key(LEFT);
      const z = pan(at(2), -0.1, 0);
      expectZoom(h, z);
      act(() => s.emit('reconnecting'));
      expect(q(h, '.live-overlay')!.textContent).toBe('Reconnecting…');
      expectZoom(h, z);
      act(() => s.emit('connecting'));
      act(() => s.emit('live'));
      expectZoom(h, z);
      // The picture is still inside the zoom.
      expect(q(h, '.zoom-pane video')).toBeTruthy();
      // And the box survives a reconnect too.
      fireEvent.click(q(h, '#live-zoom')!);
      await flush();
      act(() => s.emit('reconnecting'));
      act(() => s.emit('live'));
      expect(q(h, '.zoom-box')).toBeTruthy();
      await key(BACK);
      expectZoom(h, z);
    });

    it('the mini-map shows the camera\'s latest still from the snapshot cache', async () => {
      const h = await openLive({ popup, still: true });
      await key(CH_UP);
      expect((q(h, '.zoom-map-still') as HTMLImageElement).getAttribute('src')).toBe(STILL);
    });

    it('the bar, the siren overlay and the banner sit outside the zoomed picture', async () => {
      const h = await openLive({ popup });
      h.reload(cam({ sirenSecondsRemaining: 20 }));
      await flush();
      await key(CH_UP);
      const zoom = q(h, '.zoom')!;
      const others = ['.cb', '.siren-box', '.live-top'].concat(popup ? ['.doorbell-banner'] : []);
      for (const sel of others) {
        const el = q(h, sel)!;
        expect(el).toBeTruthy();
        expect(zoom.contains(el)).toBe(false);
        // Later in the page, so drawn over the picture.
        expect(zoom.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      expect(zoom.contains(q(h, 'video'))).toBe(true);
    });
  });
}

describe('zoom only listens on the top screen with nothing over it', () => {
  it('the Replies panel open: Back closes the panel first, and Channel keys do not zoom', async () => {
    const h = await openLive({ camera: cam({ hasSiren: false }) });
    await key(CH_UP);
    await key(CH_UP);
    fireEvent.click(q(h, '#live-reply')!);
    await afterPress();
    await flush();
    expect(q(h, '.replies')).toBeTruthy();
    await key(CH_UP);
    expectZoom(h, at(2));
    // The badge and map do not sit under the panel.
    expect(q(h, '.zoom-chrome')!.classList.contains('is-hidden')).toBe(true);
    await key(BACK);
    expect(q(h, '.replies')).toBeNull();
    expectZoom(h, at(2));
    await key(BACK);
    expectZoom(h, at(1.5));
  });

  it('a Yes/No question open: Back answers No, with no zoom step', async () => {
    const h = await openLive();
    await key(CH_UP);
    await key(CH_UP);
    fireEvent.click(q(h, '#live-siren')!);
    await afterPress();
    expect(q(h, '.dialog-scrim')).toBeTruthy();
    await key(CH_UP);
    expectZoom(h, at(2));
    await key(BACK);
    await afterExit();
    await flush();
    expect(q(h, '.dialog-scrim')).toBeNull();
    expectZoom(h, at(2));
    expect(h.request).not.toHaveBeenCalled();
  });

  it('the doorbell bar over the zoomed view has the keys: Back closes it, the zoom stays', async () => {
    const h = await openLive({ popup: true });
    await key(CH_UP);
    await key(CH_UP);
    const dismiss = vi.fn();
    act(() => { h.router().showNotice(<Button id="n-dismiss" label="Dismiss" onOk={dismiss} />); });
    await afterEnter();
    await key(CH_UP);
    await key(LEFT);
    expectZoom(h, at(2));
    await key(BACK);
    await afterExit();
    expect(q(h, '#n-dismiss')).toBeNull();
    expectZoom(h, at(2));
    expect(dashboardActive(h)).toBe(false);
    await key(CH_UP);
    expectZoom(h, at(3));
  });

  it('a screen opened over the live view: its keys never zoom the covered view', async () => {
    const h = await openLive();
    await key(CH_UP);
    await key(CH_UP);
    act(() => { h.router().push({ name: 'settings' }); });
    await afterEnter();
    const covered = q(h, '.zoom-pane')!;
    await key(CH_UP);
    await key(CH_DOWN);
    expect(covered.style.transform).toBe(toTransform(at(2)));
    await key(BACK); // closes Settings, not a zoom step
    await afterExit();
    expect(q(h, '.under[data-name="settings"]')).toBeNull();
    expectZoom(h, at(2));
  });
});

describe('zoom resets', () => {
  it('re-opening the camera shows the whole picture', async () => {
    const h = await openLive();
    await key(CH_UP);
    await key(CH_UP);
    act(() => { h.router().pop(); });
    await afterExit();
    expect(dashboardActive(h)).toBe(true);
    await h.open();
    expectZoom(h, ZOOM_IDENTITY);
    expect(q(h, '.zoom-chrome')).toBeNull();
  });

  it('Stop shows the whole still; Play comes back at 1×', async () => {
    const h = await openLive();
    await key(CH_UP);
    await key(CH_UP);
    fireEvent.click(q(h, '#live-stop')!);
    await flush();
    expect(q(h, '.live-stopped')).toBeTruthy();
    fireEvent.click(q(h, '#live-play')!);
    await flush();
    expectZoom(h, ZOOM_IDENTITY);
  });
});

describe('the doorbell view zooms whichever video it shows', () => {
  it('a <video> handed over from the doorbell bar is adopted inside the zoom', async () => {
    const h = setup({ popup: true });
    const video = document.createElement('video');
    handOffVideo(video);
    const s = new FakeSession();
    s.state = 'live';
    offerSession(7, s as any, video);
    await h.open();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(q(h, '.zoom-pane video')).toBe(video);
    await key(CH_UP);
    await key(CH_UP);
    expectZoom(h, at(2));
  });

  it('the badge and map sit above the doorbell banner (app.css)', () => {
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
      const bannerH = parseFloat(rule('.doorbell-banner').getPropertyValue('height'));
      expect(parseFloat(rule('.doorbell .zoom-chrome').getPropertyValue('bottom'))).toBeGreaterThanOrEqual(bannerH + 16);
    } finally {
      el.remove();
    }
  });
});

// Final re-review N1: the doorbell bar's <video> is moved into the pop-up already playing. It fires
// no loadedmetadata, and the pane is empty when the zoom first measures: it must be measured as it
// arrives, so a 4:3 or square doorbell never zooms into the black bars beside it.
describe('the doorbell pop-up measures the video it adopts', () => {
  const AREA = { w: 1920, h: 1080 };
  let restore: (() => void) | null = null;
  afterEach(() => { if (restore) restore(); restore = null; });
  /** Every zoom area measures as the full 1920 × 1080 screen (jsdom has no layout). */
  function screenSizedAreas() {
    const orig = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains('zoom-area')) return { left: 0, top: 0, width: AREA.w, height: AREA.h, right: AREA.w, bottom: AREA.h, x: 0, y: 0 } as DOMRect;
      return orig.call(this);
    };
    restore = () => { HTMLElement.prototype.getBoundingClientRect = orig; };
  }
  async function adopted(vw: number, vh: number) {
    screenSizedAreas();
    const h = setup({ popup: true });
    // The bar's thumbnail: playing, its size long known, no more metadata events to come.
    const video = document.createElement('video');
    Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => vw });
    Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => vh });
    handOffVideo(video);
    const s = new FakeSession();
    s.state = 'live';
    offerSession(7, s as any, video);
    await h.open();
    await flush();
    expect(q(h, '.zoom-pane video')).toBe(video);
    return h;
  }

  for (const [name, vw, vh] of [['square', 1080, 1080], ['4:3', 1440, 1080]] as [string, number, number][]) {
    it('a ' + name + ' doorbell: the layer is its drawn rectangle at once, and the mini-map frame lines up', async () => {
      const h = await adopted(vw, vh);
      const layer = q(h, '.zoom')!;
      const w = (AREA.h * vw) / vh;
      expect(parseFloat(layer.style.width)).toBeCloseTo(w, 1);
      expect(parseFloat(layer.style.height)).toBeCloseTo(AREA.h, 1);
      expect(parseFloat(layer.style.left)).toBeCloseTo((AREA.w - w) / 2, 1);
      await key(CH_UP);
      await key(CH_UP);
      // The map's picture box has the doorbell's shape, and the frame sits in its fractions.
      const pic = q(h, '.zoom-map-pic')!;
      const mw = (180 * vw) / vh;
      expect(parseFloat(pic.style.width)).toBeCloseTo(mw, 1);
      expect(parseFloat(pic.style.height)).toBeCloseTo(180, 1);
      expect(parseFloat(pic.style.left)).toBeCloseTo((320 - mw) / 2, 1);
      const frame = q(h, '.zoom-frame')!;
      expect(frame.style.left).toBe('25%');
      expect(frame.style.width).toBe('50%');
    });

    for (const level of [2, 4]) {
      it('a ' + name + ' doorbell at ' + level + '×: no black at any edge', async () => {
        const h = await adopted(vw, vh);
        for (let i = 0; i < (level === 2 ? 2 : 4); i++) await key(CH_UP);
        expect(q(h, '.zoom-badge')!.textContent).toBe(level + '×');
        await hideBar(h);
        for (const [dir, n] of [[LEFT, 12], [RIGHT, 24], [UP, 12], [DOWN, 24], [LEFT, 24]] as [number, number][]) {
          for (let i = 0; i < n; i++) await key(dir);
          expectNoBlack(q(h, '.zoom')!, pane(h), AREA, { w: vw, h: vh });
        }
      });
    }
  }
});

// Final re-review N3: OK went down with zoom on (it opened the Replies panel) and came up while zoom
// was off. That must not leave OK "held": a box opened later by the pointer takes its first OK.
describe('a held OK never outlives zoom being switched off', () => {
  it('Replies opened with OK, Back, then a pointer-opened box: the next OK frames it', async () => {
    const h = await openLive({ camera: cam({ hasSiren: false }) });
    fireEvent.mouseOver(q(h, '#live-reply')!);
    expect(focusedId(h)).toBe('live-reply');
    act(() => { fireEvent.keyDown(document, { keyCode: OK }); });
    await flush();
    expect(q(h, '.replies')).toBeTruthy();
    act(() => { fireEvent.keyUp(document, { keyCode: OK }); });
    await key(BACK);
    await flush();
    expect(q(h, '.replies')).toBeNull();
    fireEvent.click(q(h, '#live-zoom')!);
    await flush();
    expect(q(h, '.zoom-box')).toBeTruthy();
    await key(OK);
    expect(q(h, '.zoom-box')).toBeNull();
    expectZoom(h, { level: 2, cx: 0.5, cy: 0.5 });
  });
});
