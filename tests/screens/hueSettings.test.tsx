// @vitest-environment jsdom
// Settings → Doorbell lights: connect (link button with a countdown), choose areas, on/off, Test, Disconnect.
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import {
  HueSettings, HUE_TITLE, HUE_SUBTITLE, HUE_TEXT, HUE_SAFE, HUE_OPEN, HUE_TRADEMARK,
  MSG_PRESS, MSG_TIMEOUT, MSG_FINDING, MSG_MANUAL, MSG_DISCONNECT, MSG_FAILED, MSG_BUSY, MSG_TEST_FAILED, MSG_UNREACHABLE, MSG_NONE_ON,
  MSG_WATCHING, MSG_WATCHING_HINT, MSG_OTHER_TV, MSG_RESTORING, msgStuck,
  MSG_RECONNECT, MSG_DING_FAILED, MSG_TICK_ONE, PAIR_TOLERATED_FAILS,
} from '../../src/screens/HueSettings';
import { HueMark } from '../../src/ui/HueMark';
import { DoorbellLights } from '../../src/hue/doorbellLights';
import { loadHue, saveHue, saveLastFail } from '../../src/hue/hueSettings';
import { ICONS } from '../../src/ui/icons';
import { ScreenStack } from '../../src/ui/router';
import { fakeApi } from '../hue/fakeHueClient';
import { afterPress } from '../motionHelpers';

const bridge = { ip: '192.168.99.20', id: 'ecb5fafffe0a1b2c', key: 'K', fingerprint: 'ab'.repeat(32) };
const AREAS = [
  { id: '81', name: 'Living room', type: 'Room', streamActive: false },
  { id: '12', name: 'Downstairs', type: 'Zone', streamActive: false },
  { id: '200', name: 'TV area', type: 'Entertainment', streamActive: false },
];

beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });
const tick = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); for (let i = 0; i < 5; i++) await Promise.resolve(); });

function mount(f = fakeApi(), logo: string | null = null) {
  const lights = new DoorbellLights(f.api);
  const r = render(<ScreenStack initial={{ name: 'hue' }} render={(_r, active) => <HueSettings active={active} lights={lights} logo={logo} />} />);
  /** OK on the remote with the focus on `id`. */
  const ok = async (id: string) => {
    const el = r.container.querySelector('#' + id)!;
    expect(el).toBeTruthy();
    act(() => { fireEvent.mouseOver(el); }); // moves the focus there
    act(() => { fireEvent.keyDown(document, { keyCode: 13 }); });
    await afterPress();
    await flush();
  };
  const text = () => r.container.textContent!;
  const ticked = () => Array.from(r.container.querySelectorAll('.set-opt[aria-pressed="true"]')).map((e) => e.textContent!.replace(ICONS.check, '').trim());
  return { r, f, lights, ok, text, ticked };
}

describe('Doorbell lights: what it is', () => {
  it('explains what it is and who it helps, in the exact words', () => {
    const { text } = mount();
    expect(HUE_TITLE).toBe('Doorbell lights');
    expect(HUE_SUBTITLE).toBe('Works with Philips Hue');
    expect(HUE_TEXT).toBe("When someone rings your doorbell, your Philips Hue lights gently breathe blue, so you can see someone is at the door even if you don't hear the chime. Helpful if you're hard of hearing, wearing headphones or have the TV turned up.");
    expect(HUE_SAFE).toBe("The effect is slow and smooth and never flashes, so it's suitable for people who are sensitive to flashing lights.");
    expect(HUE_OPEN).toBe('Works while the Ring app is open.');
    expect(HUE_TRADEMARK).toBe('Philips Hue is a trademark of Signify. This app is not made by or connected to Signify.');
    for (const s of [HUE_TITLE, HUE_SUBTITLE, HUE_TEXT, HUE_SAFE, HUE_OPEN, HUE_TRADEMARK]) expect(text()).toContain(s);
    // The order: title, subtitle, text, safety, open.
    const t = text();
    const at = [HUE_TITLE, HUE_SUBTITLE, HUE_TEXT, HUE_SAFE, HUE_OPEN].map((s) => t.indexOf(s));
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('the mark is the Philips Hue logo when the build has it', () => {
    const r = render(<HueMark logo="assets/hue/philips-hue-logo.png" />);
    const img = r.container.querySelector('img.hue-logo') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('assets/hue/philips-hue-logo.png');
    expect(img.getAttribute('alt')).toBe('Philips Hue');
    expect(img.closest('.hue-plate')).toBeTruthy(); // on a light plate so the blue reads on dark
    expect(r.container.textContent).not.toContain('Philips Hue'); // no words next to the logo
  });

  it('without the logo (or if it fails to load) it is a bulb and the words "Philips Hue"', () => {
    const r = render(<HueMark logo={null} />);
    expect(r.container.querySelector('img')).toBeNull();
    expect(r.container.textContent).toBe(ICONS.light + 'Philips Hue');
    cleanup();
    const r2 = render(<HueMark logo="assets/hue/philips-hue-logo.png" />);
    act(() => { fireEvent.error(r2.container.querySelector('img')!); });
    expect(r2.container.querySelector('img')).toBeNull();
    expect(r2.container.textContent).toBe(ICONS.light + 'Philips Hue');
  });
});

describe('Doorbell lights: connecting', () => {
  it('finds the bridge, asks for the button with a 30 s countdown, then saves the connection (off by default)', async () => {
    const f = fakeApi();
    f.api.discover.mockResolvedValue([{ id: bridge.id, ip: bridge.ip }]);
    let pressed = false;
    f.api.pair.mockImplementation(async () => (pressed ? { status: 'paired', bridge } : { status: 'waiting' }));
    f.api.groups.mockResolvedValue(AREAS);
    const m = mount(f);
    expect(m.r.container.querySelector('.focused')!.id).toBe('hue-connect');
    await m.ok('hue-connect');
    expect(f.api.discover).toHaveBeenCalledTimes(1);
    expect(m.text()).toContain(MSG_PRESS);
    expect(MSG_PRESS).toBe('Press the button on your Hue Bridge');
    expect(m.r.container.querySelector('.hue-count')!.textContent).toBe('30');
    expect(f.api.pair).toHaveBeenCalledWith(bridge.ip, bridge.id); // found by discovery: its id is checked too
    await tick(1000);
    expect(m.r.container.querySelector('.hue-count')!.textContent).toBe('29');
    expect(f.api.pair).toHaveBeenCalledTimes(2); // polls about once a second
    await tick(1000);
    expect(f.api.pair).toHaveBeenCalledTimes(3);
    pressed = true;
    await tick(1000);
    expect(loadHue()).toEqual({ bridge, enabled: false, groupIds: [], alsoWhenWatching: false });
    expect(m.text()).not.toContain(MSG_PRESS);
    expect(f.api.groups).toHaveBeenCalledWith(bridge);
    for (const a of AREAS) expect(m.text()).toContain(a.name);
    expect(m.ticked()).toEqual(['Off']); // the feature is off by default
    const calls = f.api.pair.mock.calls.length;
    await tick(5000);
    expect(f.api.pair.mock.calls.length).toBe(calls); // polling stopped
  });

  it('gives up after 30 s if the button is not pressed, and can try again', async () => {
    const f = fakeApi();
    f.api.discover.mockResolvedValue([{ id: bridge.id, ip: bridge.ip }]);
    const m = mount(f);
    await m.ok('hue-connect');
    await tick(29000);
    expect(m.r.container.querySelector('.hue-count')!.textContent).toBe('1');
    await tick(1000);
    expect(m.text()).toContain(MSG_TIMEOUT);
    expect(MSG_TIMEOUT).toBe('The button was not pressed in time.');
    const calls = f.api.pair.mock.calls.length;
    expect(calls).toBeLessThanOrEqual(31);
    await tick(5000);
    expect(f.api.pair.mock.calls.length).toBe(calls);
    expect(loadHue().bridge).toBeNull();
    await m.ok('hue-retry');
    expect(m.text()).toContain(MSG_PRESS);
  });

  it('a pairing that fails (not a Hue Bridge, unreachable) says so and can try again', async () => {
    const f = fakeApi();
    f.api.discover.mockResolvedValue([{ id: bridge.id, ip: bridge.ip }]);
    for (let i = 0; i <= PAIR_TOLERATED_FAILS; i++) f.api.pair.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'CN_MISMATCH' }));
    const m = mount(f);
    await m.ok('hue-connect');
    // M-6: up to PAIR_TOLERATED_FAILS failed polls in a row are tried again; the next one ends it.
    expect(PAIR_TOLERATED_FAILS).toBe(3);
    for (let i = 0; i < PAIR_TOLERATED_FAILS; i++) {
      expect(m.text()).toContain(MSG_PRESS);
      await tick(1000);
    }
    expect(f.api.pair).toHaveBeenCalledTimes(PAIR_TOLERATED_FAILS + 1);
    expect(m.text()).toContain(MSG_FAILED);
    expect(MSG_FAILED).toBe('Could not connect to the Hue Bridge.');
    expect(m.text()).not.toContain(MSG_PRESS);
    const calls = f.api.pair.mock.calls.length;
    await tick(5000);
    expect(f.api.pair.mock.calls.length).toBe(calls); // no more polling
    expect(loadHue().bridge).toBeNull();
    await m.ok('hue-retry');
    expect(f.api.discover).toHaveBeenCalledTimes(2);
    expect(m.text()).toContain(MSG_PRESS);
  });

  it('M-6: a few failed polls while the user walks to the bridge do not end pairing; a good answer resets the count', async () => {
    const f = fakeApi();
    f.api.discover.mockResolvedValue([{ id: bridge.id, ip: bridge.ip }]);
    const fail = () => Promise.reject(Object.assign(new Error('x'), { code: 'TIMEOUT' }));
    const answers = [fail, fail, fail, async () => ({ status: 'waiting' }), fail, fail, fail, async () => ({ status: 'paired', bridge })];
    f.api.pair.mockImplementation(() => (answers.shift() || fail)() as any);
    f.api.groups.mockResolvedValue(AREAS);
    const m = mount(f);
    await m.ok('hue-connect');
    for (let i = 0; i < 7; i++) {
      expect(m.text()).toContain(MSG_PRESS);
      await tick(1000);
    }
    expect(m.text()).not.toContain(MSG_FAILED);
    expect(loadHue().bridge).toEqual(bridge);
  });

  it('when no bridge is found, the IP address can be typed in', async () => {
    const f = fakeApi();
    f.api.discover.mockRejectedValue(Object.assign(new Error('x'), { code: 'DISCOVERY_FAILED' }));
    const m = mount(f);
    await m.ok('hue-connect');
    expect(MSG_FINDING).toBe('Looking for your Hue Bridge…');
    expect(m.text()).toContain(MSG_MANUAL);
    expect(MSG_MANUAL).toBe('Could not find a Hue Bridge. Enter its IP address.');
    const input = m.r.container.querySelector('.hue-ip input') as HTMLInputElement;
    act(() => { fireEvent.input(input, { target: { value: '192.168.99.20' } }); });
    await m.ok('hue-ip-ok');
    expect(f.api.pair).toHaveBeenCalledWith('192.168.99.20');
    expect(m.text()).toContain(MSG_PRESS);
  });
});

describe('Doorbell lights: connected', () => {
  function connected(over: Partial<ReturnType<typeof loadHue>> = {}) {
    saveHue({ bridge, enabled: false, groupIds: [], ...over });
    const f = fakeApi();
    f.api.groups.mockResolvedValue(AREAS);
    return f;
  }

  it('ticks as many areas as you like; they are saved', async () => {
    const m = mount(connected());
    await flush();
    await m.ok('hue-area-200');
    await m.ok('hue-area-81');
    expect(loadHue().groupIds).toEqual(['200', '81']);
    expect(m.ticked()).toEqual(['Off', 'Living room', 'TV area']);
    await m.ok('hue-area-200');
    expect(loadHue().groupIds).toEqual(['81']);
  });

  it('"Also when I\'m watching that doorbell": off by default, with its hint; ticking it saves it', async () => {
    const m = mount(connected());
    await flush();
    expect(MSG_WATCHING).toBe("Also when I'm watching that doorbell");
    expect(MSG_WATCHING_HINT).toBe('Pulse the lights even if that doorbell is already on screen.');
    expect(m.text()).toContain(MSG_WATCHING_HINT);
    const opt = m.r.container.querySelector('#hue-watching')!;
    expect(opt.textContent!.replace(ICONS.check, '').trim()).toBe(MSG_WATCHING);
    expect(opt.getAttribute('aria-pressed')).toBe('false');
    await m.ok('hue-watching');
    expect(loadHue().alsoWhenWatching).toBe(true);
    expect(opt.getAttribute('aria-pressed')).toBe('true');
    await m.ok('hue-on'); // other choices keep it
    expect(loadHue()).toMatchObject({ enabled: true, alsoWhenWatching: true });
    await m.ok('hue-watching');
    expect(loadHue().alsoWhenWatching).toBe(false);
  });

  it('set up on another TV: says so, Test is unavailable, and "Use this TV instead" takes over', async () => {
    const f = connected({ enabled: true, groupIds: ['81'] });
    f.api.claim.mockResolvedValue({ status: 'other', ageS: 30 });
    const m = mount(f);
    act(() => { (m.lights as any).setVisible(true); });
    await flush();
    expect(MSG_OTHER_TV).toBe('Doorbell lights are set up on another TV.');
    expect(m.text()).toContain(MSG_OTHER_TV);
    expect(m.r.container.querySelector('#hue-takeover')!.textContent).toBe('Use this TV instead');
    await m.ok('hue-test');
    expect(f.api.breathe).not.toHaveBeenCalled();
    f.api.claim.mockResolvedValue({ status: 'mine' });
    await m.ok('hue-takeover');
    await flush();
    expect(f.api.claim).toHaveBeenLastCalledWith(bridge, expect.any(String), true);
    expect(m.text()).not.toContain(MSG_OTHER_TV);
    expect(m.r.container.querySelector('#hue-takeover')).toBeNull();
    (m.lights as any).dispose();
  });

  it('On and Off switch the feature', async () => {
    const m = mount(connected());
    await flush();
    await m.ok('hue-on');
    expect(loadHue().enabled).toBe(true);
    expect(m.ticked()).toContain('On');
    await m.ok('hue-off');
    expect(loadHue().enabled).toBe(false);
  });

  it('Test runs the effect once on the ticked areas', async () => {
    const f = connected({ groupIds: ['200', '81'] });
    const m = mount(f);
    await flush();
    await m.ok('hue-test');
    expect(f.api.breathe).toHaveBeenCalledWith(bridge, ['200', '81'], expect.objectContaining({ tvId: expect.any(String) }));
    expect(m.r.container.querySelector('#hue-test')!.textContent).toBe('Testing…');
    await m.ok('hue-test'); // pressing again while it runs does nothing
    expect(f.api.breathe).toHaveBeenCalledTimes(1);
    act(() => f.runs[0]({ ran: true, lights: 5 }));
    await flush();
    expect(m.r.container.querySelector('#hue-test')!.textContent).toBe('Test');
  });

  it('Test is unavailable with nothing ticked', async () => {
    const f = connected();
    const m = mount(f);
    await flush();
    await m.ok('hue-test');
    expect(f.api.breathe).not.toHaveBeenCalled();
  });

  it('Disconnect asks first, removes our records from the bridge, then forgets the bridge (ring.hue is cleared)', async () => {
    const f = connected({ enabled: true, groupIds: ['81'] });
    const m = mount(f);
    await flush();
    await m.ok('hue-disconnect');
    expect(m.text()).toContain(MSG_DISCONNECT);
    expect(MSG_DISCONNECT).toBe('Disconnect from your Hue Bridge?');
    expect(f.api.forget).not.toHaveBeenCalled();
    let storedWhenForgot: string | null = null;
    f.api.forget.mockImplementationOnce(async () => { storedWhenForgot = localStorage.getItem('ring.hue'); return { deleted: 1 }; });
    const yes = Array.from(m.r.container.querySelectorAll('button')).find((b) => b.textContent === 'Yes')!;
    await m.ok(yes.id);
    expect(f.api.forget).toHaveBeenCalledWith(bridge);
    expect(storedWhenForgot).not.toBeNull(); // asked before ring.hue was cleared
    expect(localStorage.getItem('ring.hue')).toBeNull();
    expect(m.r.container.querySelector('#hue-connect')).toBeTruthy();
  });

  it('Disconnect still disconnects when the bridge cannot be reached', async () => {
    const f = connected({ enabled: true, groupIds: ['81'] });
    f.api.forget.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'UNREACHABLE' }));
    const m = mount(f);
    await flush();
    await m.ok('hue-disconnect');
    const yes = Array.from(m.r.container.querySelectorAll('button')).find((b) => b.textContent === 'Yes')!;
    await m.ok(yes.id);
    await flush();
    expect(localStorage.getItem('ring.hue')).toBeNull();
    expect(m.r.container.querySelector('#hue-connect')).toBeTruthy();
  });

  it('a bulb the lights gave up restoring is named: "<light name> isn\'t responding. Doorbell lights will skip it."', async () => {
    expect(msgStuck('Hall lamp')).toBe("Hall lamp isn't responding. Doorbell lights will skip it.");
    const f = connected({ groupIds: ['81'] });
    const m = mount(f);
    await flush();
    expect(m.text()).not.toContain("isn't responding");
    await m.ok('hue-test');
    act(() => f.runs[0]({ ignored: true, reason: 'restored', stuck: [{ id: '7', name: 'Hall lamp' }] }));
    await flush();
    expect(m.text()).toContain("Hall lamp isn't responding. Doorbell lights will skip it.");
    // It stays (Settings opened again later).
    cleanup();
    const m2 = mount(connected({ groupIds: ['81'] }));
    await flush();
    expect(m2.text()).toContain("Hall lamp isn't responding. Doorbell lights will skip it.");
  });

  it('Test says why when it did not run', async () => {
    const cases: Array<[any, string]> = [
      [{ ignored: true }, MSG_BUSY],
      [{ ran: false, ignored: true, reason: 'busy' }, MSG_BUSY],
      [{ ran: false, lights: 3, error: 'CREATE_FAILED' }, MSG_TEST_FAILED],
      [{ ran: false, lights: 0 }, MSG_NONE_ON],
      [{ ignored: true, reason: 'restoring' }, MSG_RESTORING],
      [{ ignored: true, reason: 'restored' }, MSG_RESTORING],
    ];
    expect(MSG_RESTORING).toBe('Lights are being restored.');
    expect(MSG_BUSY).toBe('The lights are busy with another doorbell. Try again in a minute.');
    expect(MSG_TEST_FAILED).toBe('The test did not run. Check your Hue Bridge and try again.');
    expect(MSG_NONE_ON).toBe('None of the ticked lights are on.');
    for (const [result, msg] of cases) {
      const f = connected({ groupIds: ['81'] });
      const m = mount(f);
      await flush();
      await m.ok('hue-test');
      act(() => f.runs[0](result));
      await flush();
      expect(m.text()).toContain(msg);
      cleanup();
    }
    const f = connected({ groupIds: ['81'] });
    f.api.breathe.mockImplementationOnce(() => Promise.reject(Object.assign(new Error('x'), { code: 'TIMEOUT' })));
    const m = mount(f);
    await flush();
    await m.ok('hue-test');
    await flush();
    expect(m.text()).toContain(MSG_UNREACHABLE);
  });

  it('says so when the bridge cannot be reached, and can try again', async () => {
    const f = connected();
    f.api.groups.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'UNREACHABLE' }));
    const m = mount(f);
    await flush();
    expect(m.text()).toContain('Could not reach your Hue Bridge.');
    await m.ok('hue-reload');
    expect(m.text()).toContain('Living room');
  });
});

describe('Doorbell lights: final review fixes', () => {
  const failure = (code: string) => Object.assign(new Error('x'), { code });
  function connected(over: Partial<ReturnType<typeof loadHue>> = {}) {
    saveHue({ bridge, enabled: false, groupIds: [], ...over });
    const f = fakeApi();
    f.api.groups.mockResolvedValue(AREAS);
    return f;
  }

  it('M-1: Test on a TV that is not the controller says so, with "Use this TV instead" (never "try again in a minute")', async () => {
    const f = connected({ enabled: false, groupIds: ['81'] });
    const m = mount(f);
    await flush();
    expect(m.text()).not.toContain(MSG_OTHER_TV);
    await m.ok('hue-test');
    act(() => f.runs[0]({ ignored: true, reason: 'not-controller' }));
    await flush();
    expect(m.text()).toContain(MSG_OTHER_TV);
    expect(m.text()).not.toContain(MSG_BUSY);
    expect(m.r.container.querySelector('#hue-takeover')).toBeTruthy();
    await m.ok('hue-takeover');
    await flush();
    expect(f.api.claim).toHaveBeenLastCalledWith(bridge, expect.any(String), true);
    expect(m.text()).not.toContain(MSG_OTHER_TV);
    expect(m.r.container.querySelector('#hue-takeover')).toBeNull();
    (m.lights as any).dispose();
  });

  it('M-1: a Test that finds the bridge disconnected says nothing', async () => {
    const f = connected({ groupIds: ['81'] });
    const m = mount(f);
    await flush();
    await m.ok('hue-test');
    act(() => f.runs[0]({ ignored: true, reason: 'disconnected' }));
    await flush();
    for (const msg of [MSG_BUSY, MSG_OTHER_TV, MSG_TEST_FAILED, MSG_UNREACHABLE, MSG_RESTORING]) expect(m.text()).not.toContain(msg);
  });

  it('M-2: "Testing…" follows a doorbell\'s run too: it starts and ends with it', async () => {
    const f = connected({ enabled: true, groupIds: ['81'] });
    const m = mount(f);
    await flush();
    const label = () => m.r.container.querySelector('#hue-test')!.textContent;
    expect(label()).toBe('Test');
    act(() => { m.lights.onDoorbell(); });
    expect(label()).toBe('Testing…');
    act(() => f.runs[0]({ ran: true, lights: 2 }));
    await flush();
    expect(label()).toBe('Test');
  });

  it('M-2: the screen opened mid-run shows "Testing…" until that run ends', async () => {
    const f = connected({ enabled: true, groupIds: ['81'] });
    const lights = new DoorbellLights(f.api);
    lights.onDoorbell();
    const r = render(<ScreenStack initial={{ name: 'hue' }} render={(_r, active) => <HueSettings active={active} lights={lights} />} />);
    await flush();
    expect(r.container.querySelector('#hue-test')!.textContent).toBe('Testing…');
    act(() => f.runs[0]({ ran: true }));
    await flush();
    expect(r.container.querySelector('#hue-test')!.textContent).toBe('Test');
  });

  it('M-2: Test that cannot start (a ding\'s run began a moment ago) says the lights are busy', async () => {
    const f = connected({ enabled: true, groupIds: ['81'] });
    const m = mount(f);
    await flush();
    const spy = vi.spyOn(m.lights, 'test').mockReturnValueOnce(null);
    await m.ok('hue-test');
    expect(spy).toHaveBeenCalled();
    expect(m.text()).toContain(MSG_BUSY);
  });

  it('M-3: the last doorbell the lights did not respond to is shown, in the exact words; a run that reaches the bridge clears it', async () => {
    expect(MSG_DING_FAILED).toBe("The lights didn't respond to the last doorbell.");
    const f = connected({ enabled: true, groupIds: ['81'] });
    const m = mount(f);
    await flush();
    expect(m.text()).not.toContain(MSG_DING_FAILED);
    act(() => { m.lights.onDoorbell(); });
    act(() => f.runs[0]({ ran: false, error: 'UNREACHABLE' }));
    await flush();
    await flush();
    expect(m.text()).toContain(MSG_DING_FAILED);
    expect(m.text()).not.toContain(MSG_RECONNECT);
    await m.ok('hue-test');
    act(() => f.runs[1]({ ran: true, lights: 2 }));
    await flush();
    expect(m.text()).not.toContain(MSG_DING_FAILED);
  });

  it('M-3: a key the bridge no longer accepts, or a new certificate: "Connect to your Hue Bridge again." (Disconnect, then Connect)', async () => {
    expect(MSG_RECONNECT).toBe('Connect to your Hue Bridge again.');
    // From the last doorbell.
    saveLastFail('UNAUTHORISED');
    const f = connected({ enabled: true, groupIds: ['81'] });
    const m = mount(f);
    await flush();
    expect(m.text()).toContain(MSG_DING_FAILED);
    expect(m.text().split(MSG_RECONNECT)).toHaveLength(2); // once
    expect(m.r.container.querySelector('#hue-disconnect')).toBeTruthy();
    cleanup();
    // From Test.
    for (const [answer, reject] of [[{ ran: false, error: 'PIN_MISMATCH' }, false], [failure('UNAUTHORISED'), true]] as const) {
      saveLastFail(null);
      const f2 = connected({ groupIds: ['81'] });
      if (reject) f2.api.breathe.mockImplementationOnce(() => Promise.reject(answer));
      const m2 = mount(f2);
      await flush();
      await m2.ok('hue-test');
      if (!reject) act(() => f2.runs[0](answer));
      await flush();
      await flush();
      expect(m2.text()).toContain(MSG_RECONNECT);
      expect(m2.text()).not.toContain(MSG_TEST_FAILED);
      cleanup();
    }
    // From loading the rooms.
    const f3 = connected();
    f3.api.groups.mockRejectedValueOnce(failure('UNAUTHORISED'));
    const m3 = mount(f3);
    await flush();
    expect(m3.text()).toContain(MSG_RECONNECT);
    expect(m3.text()).not.toContain(MSG_UNREACHABLE);
    expect(f3.api.relocate).not.toHaveBeenCalled();
  });

  it('M-3: rooms that cannot be loaded at the stored address: the bridge is looked for once, its new address saved, and the rooms load from there', async () => {
    const f = connected({ enabled: true, groupIds: ['81'] });
    f.api.groups.mockRejectedValueOnce(failure('UNREACHABLE'));
    f.api.relocate.mockResolvedValue('192.168.99.44');
    const m = mount(f);
    await flush();
    await flush();
    const moved = { ...bridge, ip: '192.168.99.44' };
    expect(f.api.relocate).toHaveBeenCalledWith(bridge);
    expect(loadHue().bridge).toEqual(moved);
    expect(f.api.groups).toHaveBeenLastCalledWith(moved);
    expect(m.text()).toContain('Living room');
    // A choice made now keeps the new address.
    await m.ok('hue-area-200');
    expect(loadHue().bridge).toEqual(moved);
  });

  it('M-3: not found elsewhere: "Could not reach your Hue Bridge." as before, looked for only once', async () => {
    const f = connected();
    f.api.groups.mockRejectedValue(failure('UNREACHABLE'));
    const m = mount(f);
    await flush();
    await flush();
    expect(f.api.relocate).toHaveBeenCalledTimes(1);
    expect(m.text()).toContain(MSG_UNREACHABLE);
  });

  it('M-8: On with no room ticked says "Tick at least one room below."', async () => {
    expect(MSG_TICK_ONE).toBe('Tick at least one room below.');
    const m = mount(connected());
    await flush();
    expect(m.text()).not.toContain(MSG_TICK_ONE); // off
    await m.ok('hue-on');
    expect(m.text()).toContain(MSG_TICK_ONE);
    const hint = Array.from(m.r.container.querySelectorAll('p')).find((p) => p.textContent === MSG_TICK_ONE)!;
    expect(hint.classList.contains('set-note')).toBe(true); // 28 px, a theme colour
    await m.ok('hue-area-81');
    expect(m.text()).not.toContain(MSG_TICK_ONE);
  });
});
