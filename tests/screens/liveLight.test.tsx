// @vitest-environment jsdom
// Camera quick settings, Task 3: the Light button in Live View's control bar (a camera with a
// spotlight or floodlight). What it shows is always Ring's word: the reloaded devices' led_status.
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LIGHT_COOLDOWN_MS, LiveView, MSG_LIGHT_FAILED } from '../../src/screens/LiveView';
import { MSG_REFRESH_FAILED, PAGE_TITLE_EDIT, pageTitle } from '../../src/screens/cameraTitle';
import { ControlBar } from '../../src/ui/ControlBar';
import { ScreenStack } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import { CAM_CAPS } from '../fakes/camera';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';

afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => {
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});

const OK = 13;
const URL_ON = 'https://api.ring.com/clients_api/doorbots/7/floodlight_light_on';
const URL_OFF = 'https://api.ring.com/clients_api/doorbots/7/floodlight_light_off';

/** A keydown alone (held, no keyup yet); `repeat` as an auto-repeat marks it. */
const down = (keyCode: number, init: { repeat?: boolean } = {}) => act(() => { fireEvent.keyDown(document, { keyCode, ...init }); });
const up = (keyCode: number) => act(() => { fireEvent.keyUp(document, { keyCode }); });
/** Lets pending promise callbacks run (real or fake timers). */
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
/** Lets `ms` pass (fake timers; Date.now moves with them). */
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); for (let i = 0; i < 10; i++) await Promise.resolve(); });
const BACK = 461;

/** The Garden spotlight as Ring reported it in the spike: light on, owned, with a siren. */
const cam = (over: Partial<Camera> = {}): Camera => ({
  id: 7, name: 'Garden', kind: 'spotlightw_v2', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: true, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false,
  iconName: 'spotlight', signal: { rssi: null, level: null }, privacyCover: false,
  ...CAM_CAPS,
  light: 'on',
  ...over,
});

function fakeSession() {
  return { state: 'connecting', reason: undefined, stream: null, start: vi.fn(), stop: vi.fn(async () => {}), setAudio: vi.fn(), onChange: () => () => {} } as any;
}

interface Deferred { resolve(v?: unknown): void; reject(e?: unknown): void; promise: Promise<unknown> }
function deferred(): Deferred {
  let resolve!: (v?: unknown) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<unknown>((a, b) => { resolve = a; reject = b; });
  return { resolve, reject, promise };
}

/**
 * Live View of one camera. Ring is a fake: the light PUTs change its led_status, and a device reload
 * reports it (a new camera object), unless the test holds the PUT, makes it fail, or fails reloads.
 */
function mount(camera: Camera) {
  const ring = { light: camera.light };
  let setCams: (c: Camera[]) => void = () => {};
  let latest: Camera[] = [camera];
  let failPut = false;
  let failReload = false;
  const puts: Deferred[] = [];
  let holdPut = false;
  const request = vi.fn((url: string, init?: { method?: string }) => {
    const method = (init && init.method) || 'GET';
    if (method !== 'PUT') return Promise.resolve({});
    if (failPut) return Promise.reject(new Error('net'));
    const apply = () => { ring.light = url === URL_ON ? 'on' : 'off'; };
    if (holdPut) {
      const d = deferred();
      puts.push(d);
      return d.promise.then(apply);
    }
    apply();
    return Promise.resolve({});
  });
  const reloadDevices = vi.fn(() => {
    if (failReload) return Promise.reject(new Error('net'));
    latest = latest.map((c) => (c.id === 7 ? { ...c, light: ring.light } : c));
    setCams(latest);
    return Promise.resolve();
  });
  function Harness() {
    const [cams, set] = useState<Camera[]>(latest);
    setCams = set;
    const ctx = { client: { request }, cameras: cams, locations: [], reloadDevices } as unknown as AppContextValue;
    return (
      <AppContext.Provider value={ctx}>
        <ScreenStack
          initial={{ name: 'live', cameraId: 7 }}
          render={(route, active) => (route.name === 'live'
            ? <LiveView active={active} cameraId={route.cameraId} createSession={() => fakeSession()} />
            : <div class="elsewhere" />)}
        />
      </AppContext.Provider>
    );
  }
  const r = render(<Harness />);
  // A camera with a siren reloads the devices on entry (its siren state): count from here.
  reloadDevices.mockClear();
  return {
    r,
    request,
    reloadDevices,
    ring,
    /** The light requests sent, as URLs. */
    lightCalls: () => request.mock.calls.filter((c: any[]) => c[1] && c[1].method === 'PUT' && c[0].indexOf('/floodlight_light_') >= 0).map((c: any[]) => c[0]),
    failPut() { failPut = true; },
    failReload(on = true) { failReload = on; },
    holdPut() { holdPut = true; },
    async settlePut() { await act(async () => { puts.shift()!.resolve(); for (let i = 0; i < 10; i++) await Promise.resolve(); }); },
    /** Ring's devices change by a reload this screen did not ask for (another screen's, say). */
    async ringReports(next: Camera[]) { latest = next; await act(async () => { setCams(next); }); },
  };
}

const light = (r: ReturnType<typeof render>) => r.container.querySelector('#live-light') as HTMLElement | null;
const ids = (r: ReturnType<typeof render>) => Array.from(r.container.querySelectorAll('.cb .cb-btn')).map((b) => (b as HTMLElement).id);
const lightMsg = (r: ReturnType<typeof render>) => {
  const m = r.container.querySelector('.light-msg');
  return m ? m.textContent : null;
};
/** Moves the focus to Light (as the pointer would) so OK presses it. */
const focusLight = (r: ReturnType<typeof render>) => act(() => { fireEvent.mouseOver(light(r)!); });

describe('Light button: who sees it', () => {
  it('shows for an owned camera whose light Ring reports, labelled Light, just before Siren', () => {
    const { r } = mount(cam());
    const btn = light(r)!;
    expect(btn).toBeTruthy();
    expect(btn.textContent).toBe('Light');
    expect(btn.getAttribute('aria-label')).toBe('Light, on');
    expect(btn.classList.contains('is-on')).toBe(true);
    const order = ids(r);
    expect(order.indexOf('live-light')).toBe(order.indexOf('live-siren') - 1);
    expect(order.indexOf('live-light')).toBe(order.indexOf('live-info') + 1);
    expect(r.container.querySelector('.cb')!.classList.contains('cb-light-wide')).toBe(true);
  });

  it('reads Light, off when Ring says off; last in the bar when there is no siren', () => {
    const { r } = mount(cam({ light: 'off', hasSiren: false }));
    expect(light(r)!.getAttribute('aria-label')).toBe('Light, off');
    expect(light(r)!.classList.contains('is-on')).toBe(false);
    const order = ids(r);
    expect(order[order.length - 1]).toBe('live-light');
  });

  it('is not there when Ring reports no light', () => {
    const { r } = mount(cam({ light: null }));
    expect(light(r)).toBeNull();
    expect(r.container.querySelector('.cb')!.classList.contains('cb-light-wide')).toBe(false);
  });

  it('is not there for a shared camera, even one whose light Ring reports', () => {
    const { r } = mount(cam({ shared: true, light: 'on' }));
    expect(light(r)).toBeNull();
  });
});

describe('Light button: switching', () => {
  it('on → off: OK sends floodlight_light_off, reloads the devices and shows what they report', async () => {
    const h = mount(cam());
    h.holdPut();
    act(() => { fireEvent.click(light(h.r)!); });
    expect(h.lightCalls()).toEqual([URL_OFF]);
    // Saving: the old state stays until Ring answers.
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, on');
    expect(light(h.r)!.getAttribute('aria-disabled')).toBe('true');
    expect(h.reloadDevices).not.toHaveBeenCalled();
    await h.settlePut();
    expect(h.reloadDevices).toHaveBeenCalledTimes(1);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    expect(light(h.r)!.classList.contains('is-on')).toBe(false);
    expect(light(h.r)!.getAttribute('aria-disabled')).toBe('false');
  });

  it('off → on sends floodlight_light_on', async () => {
    const h = mount(cam({ light: 'off' }));
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(h.lightCalls()).toEqual([URL_ON]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, on');
  });

  it("the button shows Ring's read-back, not the state asked for", async () => {
    const h = mount(cam({ light: 'off' }));
    // Ring accepted the PUT but its devices still say off (say the light is on a timer or a schedule).
    h.request.mockImplementation(() => Promise.resolve({}));
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(h.lightCalls()).toEqual([URL_ON]);
    expect(h.reloadDevices).toHaveBeenCalledTimes(1);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
  });

  it("a refused request shows Couldn't switch the light for 5 s and keeps the old state", async () => {
    vi.useFakeTimers();
    const h = mount(cam());
    h.failPut();
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(MSG_LIGHT_FAILED).toBe("Couldn't switch the light");
    expect(lightMsg(h.r)).toBe("Couldn't switch the light");
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, on');
    expect(light(h.r)!.getAttribute('aria-disabled')).toBe('false');
    expect(h.reloadDevices).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(4900); });
    expect(lightMsg(h.r)).toBe("Couldn't switch the light");
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(lightMsg(h.r)).toBeNull();
  });

  it("accepted but the reload failed: shows the value Ring accepted with Couldn't refresh just now, until the next reload", async () => {
    const h = mount(cam());
    h.failReload();
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    expect(lightMsg(h.r)).toBe(MSG_REFRESH_FAILED);
    // Ring's next devices (the phone app turned it back on meanwhile) replace the accepted value.
    await h.ringReports([cam({ light: 'on' })]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, on');
  });

  it('ignores presses while saving', async () => {
    vi.useFakeTimers();
    const h = mount(cam());
    h.holdPut();
    act(() => { fireEvent.click(light(h.r)!); });
    act(() => { fireEvent.click(light(h.r)!); });
    up(OK);
    down(OK);
    up(OK);
    expect(h.lightCalls()).toEqual([URL_OFF]);
    await h.settlePut();
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    // Done, and the cool-down over: the next press switches it back.
    await advance(LIGHT_COOLDOWN_MS);
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF, URL_ON]);
  });

  it('a held OK switches it once, even when the save finishes before the repeats (marked or not)', async () => {
    vi.useFakeTimers();
    const h = mount(cam());
    focusLight(h.r);
    down(OK);
    await flush(); // the PUT and the reload are done while OK is still down
    expect(h.lightCalls()).toEqual([URL_OFF]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    // Past the cool-down too: only the held-OK guard stands between the repeats and a second switch.
    await advance(LIGHT_COOLDOWN_MS);
    for (let i = 0; i < 5; i++) down(OK, { repeat: true });
    down(OK);
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    // Let go and press again: one more switch.
    up(OK);
    down(OK);
    up(OK);
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF, URL_ON]);
  });

  it('ignores presses for about 1 s after a switch finishes (a Magic Remote click on release)', async () => {
    vi.useFakeTimers();
    expect(LIGHT_COOLDOWN_MS).toBe(1000);
    const h = mount(cam());
    h.holdPut();
    focusLight(h.r);
    down(OK);
    await advance(3000); // a long press: Ring takes its time
    await h.settlePut();
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    // Released: the pointer's click lands on the button just after the answer.
    up(OK);
    act(() => { fireEvent.click(light(h.r)!); });
    await advance(500);
    act(() => { fireEvent.click(light(h.r)!); });
    down(OK);
    up(OK);
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    // 1 s after the answer: a press works again.
    await advance(500);
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF, URL_ON]);
  });

  it('the cool-down follows a refusal too', async () => {
    vi.useFakeTimers();
    const h = mount(cam());
    h.failPut();
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF]);
    await advance(LIGHT_COOLDOWN_MS);
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(h.lightCalls()).toEqual([URL_OFF, URL_OFF]);
  });

  it('leaving mid-save: the devices are still reloaded, and the screen shows the result on return', async () => {
    vi.useFakeTimers();
    const h = mount(cam());
    h.holdPut();
    act(() => { fireEvent.click(light(h.r)!); });
    // Camera settings: Live View is no longer the screen in front.
    act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
    await advance(300);
    expect(h.r.container.querySelector('.elsewhere')).toBeTruthy();
    await h.settlePut();
    expect(h.lightCalls()).toEqual([URL_OFF]);
    expect(h.reloadDevices).toHaveBeenCalledTimes(1);
    act(() => { fireEvent.keyDown(document, { keyCode: BACK }); });
    await advance(300);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    expect(light(h.r)!.getAttribute('aria-disabled')).toBe('false');
    expect(lightMsg(h.r)).toBeNull();
  });

  it('leaving mid-save: a failed reload shows no note on return', async () => {
    vi.useFakeTimers();
    const h = mount(cam());
    h.holdPut();
    h.failReload();
    act(() => { fireEvent.click(light(h.r)!); });
    act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
    await advance(300);
    await h.settlePut();
    expect(h.reloadDevices).toHaveBeenCalledTimes(1);
    act(() => { fireEvent.keyDown(document, { keyCode: BACK }); });
    await advance(300);
    // Ring's devices were not refreshed: the button shows what they last said, with no note.
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, on');
    expect(lightMsg(h.r)).toBeNull();
  });
});

describe('Light button: other states', () => {
  const bar = (over: { inert?: boolean; locked?: boolean }, onLight: () => void) => render(
    <ControlBar visible paused={false} muted={false} onPause={() => {}} onStop={() => {}} onMute={() => {}}
      onZoom={() => {}} hasMove onMove={() => {}} hasLight lightOn onLight={onLight} {...over} />,
  );

  it('the Zoom box or Move mode has the keys (inert): Light stays put but a click does nothing', () => {
    const onLight = vi.fn();
    const r = bar({ inert: true }, onLight);
    expect(r.container.querySelector('.cb')!.classList.contains('cb-inert')).toBe(true);
    act(() => { fireEvent.click(r.container.querySelector('#live-light')!); });
    expect(onLight).not.toHaveBeenCalled();
  });

  it('the Replies panel is open (locked): Light is shown but is no focus target and does nothing', () => {
    const onLight = vi.fn();
    const r = bar({ locked: true }, onLight);
    const btn = r.container.querySelector('#live-light') as HTMLElement;
    expect(btn.textContent).toBe('Light');
    expect(btn.getAttribute('aria-label')).toBe('Light, on');
    expect(btn.tabIndex).toBe(-1);
    act(() => { fireEvent.mouseOver(btn); fireEvent.click(btn); });
    expect(onLight).not.toHaveBeenCalled();
  });

  it('in Live View, with the framing box open, neither OK nor a click on Light sends anything', async () => {
    vi.useFakeTimers();
    const h = mount(cam());
    act(() => { fireEvent.click(h.r.container.querySelector('#live-zoom')!); });
    await advance(100);
    expect(h.r.container.querySelector('.cb')!.classList.contains('cb-inert')).toBe(true);
    act(() => { fireEvent.click(light(h.r)!); });
    down(OK);
    up(OK);
    await flush();
    expect(h.lightCalls()).toEqual([]);
  });

  it('while the siren sounds Light stays usable and never takes the focus from Stop siren', async () => {
    vi.useFakeTimers();
    const h = mount(cam({ sirenSecondsRemaining: 30 }));
    const focusedId = () => { const f = h.r.container.querySelector('.focused'); return f ? f.id : null; };
    expect(focusedId()).toBe('siren-stop');
    expect(light(h.r)!.getAttribute('aria-disabled')).toBe('false');
    // Ring reports the light switched elsewhere: the button follows, the focus stays.
    await h.ringReports([cam({ sirenSecondsRemaining: 30, light: 'off' })]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    expect(focusedId()).toBe('siren-stop');
    // OK still stops the siren, not the light.
    down(OK);
    up(OK);
    await flush();
    expect(h.lightCalls()).toEqual([]);
    expect(h.request.mock.calls.map((c: any[]) => c[0])).toContain('https://api.ring.com/clients_api/doorbots/7/siren_off');
  });
});

describe('Light button: Ring decides (Review Focus 4)', () => {
  it('a devices reload changes the button with no press (the phone app switched it)', async () => {
    const h = mount(cam());
    await h.ringReports([cam({ light: 'off' })]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
    await h.ringReports([cam({ light: 'on' })]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, on');
    expect(h.lightCalls()).toEqual([]);
  });

  it('a reload after a switch never keeps a stale on', async () => {
    const h = mount(cam({ light: 'off' }));
    act(() => { fireEvent.click(light(h.r)!); });
    await flush();
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, on');
    await h.ringReports([cam({ light: 'off' })]);
    expect(light(h.r)!.getAttribute('aria-label')).toBe('Light, off');
  });

  it('the camera turning shared (or losing its light) on a reload takes the button away and sends nothing', async () => {
    const h = mount(cam());
    await h.ringReports([cam({ shared: true })]);
    expect(light(h.r)).toBeNull();
    const h2 = mount(cam());
    await h2.ringReports([cam({ light: null })]);
    expect(light(h2.r)).toBeNull();
    expect(h.lightCalls()).toEqual([]);
    expect(h2.lightCalls()).toEqual([]);
  });

  it('an answer that arrives after the camera turned shared changes nothing on screen', async () => {
    const h = mount(cam());
    h.holdPut();
    act(() => { fireEvent.click(light(h.r)!); });
    await h.ringReports([cam({ shared: true })]);
    await h.settlePut();
    expect(light(h.r)).toBeNull();
    expect(lightMsg(h.r)).toBeNull();
  });
});

/*
 * The bar must fit the screen with every button in it. jsdom has no layout, so the bar's width comes
 * from app.css (its slot variables, as the modifiers pick them) and each button's width is estimated
 * from its label: 0.62 em a character at its font size (Ring Sans bold measured about 0.56 em on the
 * TV: "SNAPSHOT · updates in 2:59" was 409 px at 28 px), plus its padding and border.
 */
describe('control bar fit at 1920 px', () => {
  const SCREEN_W = 1920;
  const EDGE = 48; // the bar's bottom inset; it keeps the same distance from the sides
  const EM = 0.62;
  const MIN_GAP = 16;

  let sheet: CSSStyleSheet;
  let styleEl: HTMLStyleElement;
  beforeEach(() => {
    styleEl = document.createElement('style');
    styleEl.textContent = readFileSync('src/ui/app.css', 'utf8');
    document.head.appendChild(styleEl);
    sheet = styleEl.sheet as CSSStyleSheet;
  });
  afterEach(() => { styleEl.remove(); });

  const rules = () => (Array.prototype.slice.call(sheet.cssRules) as CSSStyleRule[]).filter((r) => !!r.selectorText);
  /** The declarations of the last rule whose selector list contains exactly `sel`. */
  function rule(sel: string): CSSStyleDeclaration {
    let found: CSSStyleDeclaration | null = null;
    for (const r of rules()) if (r.selectorText.split(',').map((s) => s.trim()).indexOf(sel) >= 0) found = r.style;
    if (!found) throw new Error('no rule for ' + sel);
    return found;
  }
  const px = (v: string) => parseFloat(v) || 0;
  /**
   * A custom property's value on an element with these classes: from the most specific rule (most
   * classes) whose compound selector it matches, the later one on a tie.
   */
  function varOf(classes: string[], name: string): number {
    let best = -1;
    let value = 0;
    for (const r of rules()) {
      for (const sel of r.selectorText.split(',').map((s) => s.trim())) {
        if (!/^(\.[\w-]+)+$/.test(sel)) continue; // compound class selectors only
        const need = sel.slice(1).split('.');
        if (!need.every((c) => classes.indexOf(c) >= 0)) continue;
        const v = r.style.getPropertyValue(name).trim();
        if (v && need.length >= best) { best = need.length; value = px(v); }
      }
    }
    return value;
  }
  /** The bar's width: the sum of the slot variables in `.cb`'s width calc. */
  function barWidth(classes: string[]): { width: number; parts: string[] } {
    const calc = rule('.cb').getPropertyValue('width');
    const parts = (calc.match(/--cb-[\w-]+/g) || []) as string[];
    return { width: parts.reduce((sum, p) => sum + varOf(classes, p), 0), parts };
  }
  function buttonWidth(btn: Element): number {
    const base = rule('.cb-btn');
    const pill = ['cb-zoom', 'cb-move', 'cb-reply', 'cb-info', 'cb-light', 'cb-siren'].filter((c) => btn.classList.contains(c))[0];
    if (!pill) return px(base.getPropertyValue('width'));
    const s = rule('.cb-btn.' + pill);
    const font = px(s.getPropertyValue('font-size'));
    const pad = px(s.getPropertyValue('padding-left')) + px(s.getPropertyValue('padding-right'));
    const border = 2 * px((base.getPropertyValue('border').match(/\d+px/) || ['0'])[0]);
    return (btn.textContent || '').length * font * EM + pad + border;
  }

  it('fits with every button: Pause, Stop, Sound, Zoom, Move, Reply, Camera settings, Light, Siren', () => {
    const owned = cam();
    const label = pageTitle(owned);
    expect(label).toBe(PAGE_TITLE_EDIT);
    const r = render(
      <ControlBar
        visible paused={false} muted={false} onPause={() => {}} onStop={() => {}} onMute={() => {}}
        hasSiren onSiren={() => {}}
        hasReply onReply={() => {}}
        onZoom={() => {}}
        hasMove onMove={() => {}}
        onInfo={() => {}} infoLabel={label} infoLong={label === PAGE_TITLE_EDIT}
        hasLight lightOn lightBusy={false} onLight={() => {}}
      />,
    );
    const bar = r.container.querySelector('.cb')!;
    const btns = Array.from(bar.querySelectorAll('.cb-btn'));
    expect(btns.map((b) => b.getAttribute('aria-label')!.split('.')[0].split(',')[0])).toEqual(
      ['Pause', 'Stop', 'Sound on', 'Zoom', 'Move', 'Reply', 'Camera settings', 'Light', 'Siren'],
    );
    expect(btns[6].textContent).toBe('Camera settings');

    const classes = Array.prototype.slice.call(bar.classList) as string[];
    const { width, parts } = barWidth(classes);
    expect(parts).toContain('--cb-light');
    // margin-left repeats the same slots (minus half the width): a slot missing there would put the bar off-centre.
    const margin = rule('.cb').getPropertyValue('margin-left');
    expect((margin.match(/--cb-[\w-]+/g) || []).slice().sort()).toEqual(parts.slice().sort());
    expect(margin.replace(/\s+/g, '')).toMatch(/\/-2\)$/);
    expect(varOf(classes, '--cb-light')).toBeGreaterThan(0);
    // The bar stays on screen, clear of the edges.
    expect(width).toBeLessThanOrEqual(SCREEN_W - 2 * EDGE);
    // Every button fits inside it, with room between them.
    const used = btns.reduce((sum, b) => sum + buttonWidth(b), 0);
    expect(used + MIN_GAP * btns.length).toBeLessThanOrEqual(width);
  });

  it('a focused, lit Light has a dark ring inside the white focus border (white on yellow hardly shows)', () => {
    expect(rule('.cb-btn.cb-light.is-on.focused').getPropertyValue('box-shadow')).toMatch(/^inset 0 0 0 4px #121212$/);
    expect(rule('.cb.cb-inert .cb-btn.cb-light.is-on.focused').getPropertyValue('box-shadow')).toBe('none');
  });

  it("Light's slot fits its own pill", () => {
    const r = render(
      <ControlBar visible paused={false} muted={false} onPause={() => {}} onStop={() => {}} onMute={() => {}} hasLight lightOn={false} onLight={() => {}} />,
    );
    const bar = r.container.querySelector('.cb')!;
    const classes = Array.prototype.slice.call(bar.classList) as string[];
    expect(buttonWidth(bar.querySelector('#live-light')!) + MIN_GAP).toBeLessThanOrEqual(varOf(classes, '--cb-light'));
    // Pause, Stop, Sound and Light: the base set plus Light's slot holds all four.
    const used = Array.from(bar.querySelectorAll('.cb-btn')).reduce((sum, b) => sum + buttonWidth(b), 0);
    expect(used + MIN_GAP * 4).toBeLessThanOrEqual(barWidth(classes).width);
  });
});
