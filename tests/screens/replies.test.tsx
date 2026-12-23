// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LiveView } from '../../src/screens/LiveView';
import { MSG_REPLY_FAILED, MSG_REPLIES_LOADING } from '../../src/ui/RepliesPanel';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import { MultiView } from '../../src/screens/MultiView';
import { ScreenStack } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import { resetRepliesCache } from '../../src/ring/replies';
import { resetSirenState } from '../../src/ring/sirenState';
import { afterPress } from '../motionHelpers';
import { CAM_CAPS } from '../fakes/camera';

const LIST = 'https://api.ring.com/ars/v2/replies?doorbot_id=7&feature=autoreply&country=GB';
const PLAY = 'https://api.ring.com/bot/v1/autoreply/play';

const RAW = {
  feature: 'autoreply', replies: [],
  categories: [
    { type: 'seasonal', category_name: 'Halloween', replies: [{ reply_id: 'h1', reply_type: 'x', message: 'Trick or treat!', audio_url: '' }] },
    { type: 'preset', category_name: 'UK English', replies: [
      { reply_id: 'u1', reply_type: 'x', message: 'Hi! Can I help you?\t', audio_url: '' },
      { reply_id: 'u2', reply_type: 'x', message: 'Please leave the parcel.', audio_url: '' },
    ] },
    { type: 'seasonal', category_name: 'Messages for cameras', replies: [{ reply_id: 'm1', reply_type: 'x', message: 'Please wait a moment.', audio_url: '' }] },
  ],
};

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
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false,
  iconName: 'camera', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...over,
});

const fakeSession = () => ({ start: vi.fn(), stop: vi.fn(async () => {}), setAudio: vi.fn(), onChange: () => () => {}, stream: null }) as any;

type Handler = (url: string, init: any) => Promise<unknown>;
function setup(opts: { camera?: Camera; popup?: boolean; handler?: Handler } = {}) {
  const handler: Handler = opts.handler || (async (url) => (url === LIST ? RAW : { duration: 4000 }));
  const request = vi.fn(handler);
  const createSession = vi.fn(fakeSession);
  const ctx = { client: { request }, cameras: [opts.camera || cam()], locations: [], reloadDevices: vi.fn(async () => {}) } as unknown as AppContextValue;
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack
        initial={{ name: 'live', cameraId: 7 }}
        render={(_route, active) => opts.popup
          ? <DoorbellPopup active={active} cameraId={7} createSession={createSession} />
          : <LiveView active={active} cameraId={7} createSession={createSession} />}
      />
    </AppContext.Provider>,
  );
  return { r, request };
}

const q = (r: ReturnType<typeof render>, sel: string) => r.container.querySelector(sel) as HTMLElement | null;
const qa = (r: ReturnType<typeof render>, sel: string) => Array.prototype.slice.call(r.container.querySelectorAll(sel)) as HTMLElement[];
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
const tick = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const key = (k: string) => act(() => { fireEvent.keyDown(document, { key: k }); });
const back = () => act(() => { fireEvent.keyDown(document, { key: 'Escape', keyCode: 27 }); });

/** Opens the panel and waits until OK works in it (REPLIES_OK_GUARD_MS). */
async function openPanel(h: ReturnType<typeof setup>) {
  fireEvent.click(q(h.r, '#live-reply')!);
  await afterPress();
  await flush();
  await tick(300); // the guard starts when the list appears
}
const rowTexts = (h: ReturnType<typeof setup>) => qa(h.r, '.replies .reply-heading, .replies .reply-item, .replies .reply-more').map((e) => (e.textContent || '').trim());
const playCalls = (h: ReturnType<typeof setup>) => h.request.mock.calls.filter((c) => c[0] === PLAY).length;

describe('Reply button', () => {
  it('sits after Sound (and Zoom) and before Settings and Siren', () => {
    const h = setup({ camera: cam({ hasSiren: true }) });
    expect(qa(h.r, '.cb .cb-btn').map((b) => b.id)).toEqual(['live-pause', 'live-stop', 'live-mute', 'live-zoom', 'live-reply', 'live-info', 'live-siren']);
    expect(q(h.r, '#live-reply')!.textContent).toBe('Reply');
  });

  it('is in the doorbell pop-up', () => {
    expect(q(setup({ popup: true, camera: cam({ isDoorbell: true }) }).r, '#live-reply')).toBeTruthy();
  });

  it('is absent for an end-to-end encrypted camera, and nothing is requested', () => {
    const h = setup({ camera: cam({ encrypted: true }) });
    expect(q(h.r, '#live-reply')).toBeNull();
    expect(h.request).not.toHaveBeenCalled();
  });

  it('makes no network call until the panel is opened', () => {
    expect(setup().request).not.toHaveBeenCalled();
  });

  it('goes away when the list is empty, with no empty panel', async () => {
    const h = setup({ handler: async () => ({ feature: 'autoreply', replies: [], categories: [] }) });
    await openPanel(h);
    expect(q(h.r, '#live-reply')).toBeNull();
    expect(q(h.r, '.replies')).toBeNull();
  });

  it('goes away when the list call fails, with no empty panel', async () => {
    const h = setup({ handler: async () => { throw new Error('boom'); } });
    await openPanel(h);
    expect(q(h.r, '#live-reply')).toBeNull();
    expect(q(h.r, '.replies')).toBeNull();
  });

  it('is not in multi-view', () => {
    localStorage.setItem('ring.multiview.cameraIds', JSON.stringify([7, 8]));
    const ctx = { client: { request: vi.fn() }, cameras: [cam(), cam({ id: 8, name: 'Hall' })], locations: [], reloadDevices: vi.fn(async () => {}) } as unknown as AppContextValue;
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'multiview' }} render={(_route, active) => <MultiView active={active} createSession={fakeSession} />} />
      </AppContext.Provider>,
    );
    expect(q(r, '.mv-tile')).toBeTruthy();
    expect(q(r, '#live-reply')).toBeNull();
    expect(r.container.textContent).not.toContain('Reply');
  });
});

describe('Replies panel', () => {
  it('shows Loading replies… while loading, then UK English, Messages for cameras, More…', async () => {
    let release: (v: unknown) => void = () => {};
    const h = setup({ handler: (url) => (url === LIST ? new Promise((res) => { release = res; }) : Promise.resolve({})) });
    fireEvent.click(q(h.r, '#live-reply')!);
    await afterPress();
    expect(MSG_REPLIES_LOADING).toBe('Loading replies…');
    expect(q(h.r, '.replies')!.textContent).toContain('Loading replies…');
    release(RAW);
    await flush();
    expect(q(h.r, '.replies')!.textContent).not.toContain('Loading replies…');
    expect(h.request).toHaveBeenCalledWith(LIST);
    expect(rowTexts(h)).toEqual([
      'UK English', 'Hi! Can I help you?', 'Please leave the parcel.',
      'Messages for cameras', 'Please wait a moment.',
      'More…',
    ]);
  });

  it('More… expands the remaining categories, and Fewer… folds them', async () => {
    const h = setup();
    await openPanel(h);
    expect(h.r.container.textContent).not.toContain('Trick or treat!');
    fireEvent.click(q(h.r, '#reply-more')!);
    await afterPress();
    expect(rowTexts(h).slice(-3)).toEqual(['Fewer…', 'Halloween', 'Trick or treat!']);
    fireEvent.click(q(h.r, '#reply-more')!);
    await afterPress();
    expect(h.r.container.textContent).not.toContain('Trick or treat!');
  });

  it('puts focus in the panel and keeps the controls shown while it is open', async () => {
    const h = setup();
    await openPanel(h);
    expect(q(h.r, '.replies .reply-item')!.classList.contains('focused')).toBe(true);
    await tick(20000);
    expect(q(h.r, '.live')!.getAttribute('data-controls')).toBe('visible');
    expect(q(h.r, '.cb')!.className).not.toContain('is-hidden');
  });

  it('Back closes the panel, not the screen, and Reply gets focus again', async () => {
    const h = setup();
    await openPanel(h);
    back();
    await tick(300);
    expect(q(h.r, '.replies')).toBeNull();
    expect(q(h.r, '.live')).toBeTruthy();
    expect(q(h.r, '#live-reply')!.classList.contains('focused')).toBe(true);
  });

  it('Back with the panel closed is not swallowed (the screen handles it)', async () => {
    const h = setup();
    back();
    await tick(400);
    expect(q(h.r, '.dialog-scrim')).toBeTruthy();
  });

  it('uses the cached list the second time', async () => {
    const h = setup();
    await openPanel(h);
    back();
    await tick(300);
    await openPanel(h);
    expect(h.request.mock.calls.filter((c) => c[0] === LIST).length).toBe(1);
  });
});

describe('playing a reply', () => {
  const pick = async (h: ReturnType<typeof setup>, text: string) => {
    const el = qa(h.r, '.reply-item').filter((e) => (e.textContent || '').trim() === text)[0];
    fireEvent.click(el);
    await afterPress();
    await flush();
  };

  it('posts the exact body, shows Playing: …, and disables the list for the duration', async () => {
    const h = setup();
    await openPanel(h);
    await pick(h, 'Hi! Can I help you?');
    expect(h.request).toHaveBeenCalledWith(PLAY, { method: 'POST', json: { reply_id: 'u1', device_id: 7 } });
    expect(q(h.r, '.replies-status')!.textContent).toBe('Playing: Hi! Can I help you?');
    expect(qa(h.r, '.reply-item').every((e) => e.getAttribute('aria-disabled') === 'true')).toBe(true);
    await pick(h, 'Please leave the parcel.');
    expect(playCalls(h)).toBe(1);
    await tick(3800);
    expect(q(h.r, '.replies-status')!.textContent).toContain('Playing');
    await tick(300);
    expect(q(h.r, '.replies-status')).toBeNull();
    expect(qa(h.r, '.reply-item').some((e) => e.getAttribute('aria-disabled') === 'true')).toBe(false);
  });

  it('plays for 5 s when Ring gives no duration', async () => {
    const h = setup({ handler: async (url) => (url === LIST ? RAW : {}) });
    await openPanel(h);
    await pick(h, 'Please wait a moment.');
    await tick(4800);
    expect(q(h.r, '.replies-status')).toBeTruthy();
    await tick(300);
    expect(q(h.r, '.replies-status')).toBeNull();
  });

  it("shows Ring's wording when playing fails, and the list stays usable", async () => {
    expect(MSG_REPLY_FAILED).toBe("Your message didn't play. Please try again.");
    const h = setup({ handler: async (url) => { if (url === LIST) return RAW; throw new Error('nope'); } });
    await openPanel(h);
    await pick(h, 'Hi! Can I help you?');
    expect(q(h.r, '.replies-error')!.textContent).toBe("Your message didn't play. Please try again.");
    expect(q(h.r, '.replies-status')).toBeNull();
    expect(qa(h.r, '.reply-item').some((e) => e.getAttribute('aria-disabled') === 'true')).toBe(false);
  });

  // Final review 2, item 6: a quick double OK (or key auto-repeat) on Reply must not play the first reply.
  it('OK is ignored in the panel for 300 ms after it opens', async () => {
    const h = setup();
    await openPanel(h); // loads (and caches) the list
    back();
    await tick(300);
    expect(q(h.r, '#live-reply')!.classList.contains('focused')).toBe(true);
    key('Enter'); // OK on Reply: the panel opens at once from the cache...
    await flush();
    expect(q(h.r, '.replies .reply-item')!.classList.contains('focused')).toBe(true);
    key('Enter'); // ...and the second OK lands on the first reply
    await flush();
    await tick(250);
    key('Enter');
    await flush();
    expect(playCalls(h)).toBe(0);
    await tick(60); // 310 ms after opening
    key('Enter');
    await flush();
    expect(playCalls(h)).toBe(1);
  });

  it('nothing plays just from opening the panel or moving focus', async () => {
    const h = setup();
    await openPanel(h);
    key('ArrowDown');
    key('ArrowUp');
    expect(playCalls(h)).toBe(0);
  });
});

/** Task 22 (Task 23 review): the siren must always be stoppable, whatever the Replies panel is doing. */
describe('siren and the Replies panel', () => {
  function setupSiren(opts: { sirenSecs?: number; handler?: Handler } = {}) {
    const handler: Handler = opts.handler || (async (url) => (url === LIST ? RAW : { duration: 4000 }));
    const request = vi.fn(handler);
    const ui = (camera: Camera) => {
      const ctx = { client: { request }, cameras: [camera], locations: [], reloadDevices: vi.fn(async () => {}) } as unknown as AppContextValue;
      return (
        <AppContext.Provider value={ctx}>
          <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={(_route, active) => <LiveView active={active} cameraId={7} createSession={vi.fn(fakeSession)} />} />
        </AppContext.Provider>
      );
    };
    const r = render(ui(cam({ hasSiren: true, sirenSecondsRemaining: opts.sirenSecs || 0 })));
    /** A device reload saying the siren is now sounding (e.g. started from the Ring app). */
    const ringSounds = (secs: number) => act(() => { r.rerender(ui(cam({ hasSiren: true, sirenSecondsRemaining: secs }))); });
    return { r, request, ringSounds };
  }
  const focusedId = (r: ReturnType<typeof render>) => { const el = q(r, '.focused'); return el ? el.id : null; };

  it('the siren starting while the panel is open closes the panel and Stop siren takes focus', async () => {
    const h = setupSiren();
    await openPanel(h);
    expect(q(h.r, '.replies')).toBeTruthy();
    h.ringSounds(25);
    await tick(100);
    expect(q(h.r, '.replies')).toBeNull();
    expect(q(h.r, '#siren-stop')!.textContent).toBe('Stop siren');
    expect(focusedId(h.r)).toBe('siren-stop');
  });

  it('while the siren sounds the Reply button is disabled: OK opens nothing and asks Ring nothing', async () => {
    const h = setupSiren({ sirenSecs: 20 });
    const reply = q(h.r, '#live-reply')!;
    expect(reply.getAttribute('aria-disabled')).toBe('true');
    expect(reply.classList.contains('is-disabled')).toBe(true);
    await openPanel(h);
    expect(q(h.r, '.replies')).toBeNull();
    expect(h.request.mock.calls.filter((c) => c[0] === LIST)).toHaveLength(0);
    expect(focusedId(h.r)).toBe('live-reply'); // it can still be reached, it just does nothing
    await tick(21000);
    expect(q(h.r, '#live-reply')!.getAttribute('aria-disabled')).toBe('false');
  });

  it('closing the panel while the siren is on puts focus on Stop siren, not Reply', async () => {
    const h = setupSiren();
    // A first Back from the panel hands focus back to Reply (Reply is then keyed to take focus)...
    await openPanel(h);
    back();
    await tick(300);
    expect(focusedId(h.r)).toBe('live-reply');
    // ...but when the panel closes with the siren on, Stop siren gets it.
    await openPanel(h);
    expect(q(h.r, '.replies')).toBeTruthy();
    h.ringSounds(25);
    await tick(300);
    expect(q(h.r, '.replies')).toBeNull();
    expect(focusedId(h.r)).toBe('siren-stop');
    expect(q(h.r, '#live-reply')!.classList.contains('focused')).toBe(false);
    // one OK silences it
    fireEvent.click(q(h.r, '#siren-stop')!);
    await flush();
    expect(h.request).toHaveBeenLastCalledWith('https://api.ring.com/clients_api/doorbots/7/siren_off', { method: 'PUT' });
  });
});

// Final review 2, item 4.
describe('focus after Stop siren and the Replies panel', () => {
  it('Stop siren, then open and close the Replies panel: Reply gets the focus back, not Siren', async () => {
    const handler: Handler = async (url) => (url === LIST ? RAW : {});
    const request = vi.fn(handler);
    const ui = (secs: number) => {
      const ctx = { client: { request }, cameras: [cam({ hasSiren: true, sirenSecondsRemaining: secs })], locations: [], reloadDevices: vi.fn(async () => {}) } as unknown as AppContextValue;
      return (
        <AppContext.Provider value={ctx}>
          <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={(_route, active) => <LiveView active={active} cameraId={7} createSession={vi.fn(fakeSession)} />} />
        </AppContext.Provider>
      );
    };
    const r = render(ui(20));
    const focusedId = () => { const el = q(r, '.focused'); return el ? el.id : null; };
    expect(focusedId()).toBe('siren-stop');
    key('Enter'); // Stop siren
    await flush();
    await tick(50);
    expect(q(r, '#siren-stop')).toBeNull();
    expect(focusedId()).toBe('live-siren');
    await openPanel({ r, request } as unknown as ReturnType<typeof setup>);
    expect(q(r, '.replies')).toBeTruthy();
    back();
    await tick(300);
    expect(q(r, '.replies')).toBeNull();
    expect(focusedId()).toBe('live-reply');
  });
});

describe('OK guard when the list arrives late', () => {
  it('held OK across a slow first load plays nothing; a single OK 300 ms after the list appears plays', async () => {
    const handler: Handler = (url) => url === LIST
      ? new Promise((res) => { setTimeout(() => res(RAW), 1000); })
      : Promise.resolve({ duration: 4000 });
    const h = setup({ handler });
    fireEvent.click(q(h.r, '#live-reply')!);
    await afterPress();
    await flush();
    expect(q(h.r, '.replies-loading')).toBeTruthy();
    await tick(900);
    key('Enter'); // auto-repeat while loading
    await tick(100); // the list arrives
    await flush();
    expect(q(h.r, '.replies .reply-item')).toBeTruthy();
    key('Enter'); // auto-repeat lands on reply 0 right after it appears
    await flush();
    await tick(200);
    key('Enter');
    await flush();
    expect(playCalls(h)).toBe(0);
    await tick(150); // 300 ms after the list appeared
    key('Enter');
    await flush();
    expect(playCalls(h)).toBe(1);
  });
});

describe('reply play timer guard', () => {
  it('a play answered after the camera changed does not clear the new camera\'s Playing state', async () => {
    const answers: Array<(v: unknown) => void> = [];
    const handler: Handler = (url) => (url.indexOf('/ars/v2/replies') >= 0 ? Promise.resolve(RAW) : new Promise((res) => { answers.push(res); }));
    const request = vi.fn(handler);
    const ui = (id: number) => {
      const ctx = { client: { request }, cameras: [cam(), cam({ id: 8, name: 'Hall' })], locations: [], reloadDevices: vi.fn(async () => {}) } as unknown as AppContextValue;
      return (
        <AppContext.Provider value={ctx}>
          <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={(_route, active) => <LiveView active={active} cameraId={id} createSession={vi.fn(fakeSession)} />} />
        </AppContext.Provider>
      );
    };
    const r = render(ui(7));
    const h = { r, request } as unknown as ReturnType<typeof setup>;
    await openPanel(h);
    fireEvent.click(qa(r, '.reply-item')[0]); // camera 7: 'Hi! Can I help you?' (Ring has not answered)
    await afterPress();
    await flush();
    act(() => { r.rerender(ui(8)); }); // another camera
    await openPanel(h);
    fireEvent.click(qa(r, '.reply-item')[1]); // camera 8: 'Please leave the parcel.'
    await afterPress();
    await flush();
    expect(q(r, '.replies-status')!.textContent).toBe('Playing: Please leave the parcel.');
    answers[0]({ duration: 1000 }); // camera 7's late answer
    await flush();
    await tick(1500);
    expect(q(r, '.replies-status')!.textContent).toBe('Playing: Please leave the parcel.');
    answers[1]({ duration: 4000 });
    await flush();
    await tick(4100);
    expect(q(r, '.replies-status')).toBeNull();
  });

  it('a play answered after leaving the screen sets no timer', async () => {
    let answer: (v: unknown) => void = () => {};
    const h = setup({ handler: (url) => (url === LIST ? Promise.resolve(RAW) : new Promise((res) => { answer = res; })) });
    await openPanel(h);
    fireEvent.click(qa(h.r, '.reply-item')[0]);
    await afterPress();
    await flush();
    const before = vi.getTimerCount();
    act(() => { h.r.unmount(); });
    const afterLeave = vi.getTimerCount();
    answer({ duration: 60000 });
    await flush();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(afterLeave);
    expect(afterLeave).toBeLessThanOrEqual(before);
  });
});
