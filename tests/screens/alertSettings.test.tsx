// @vitest-environment jsdom
// Settings → Doorbell alerts (spec "Settings"): the exact copy, the defaults, choices made with the
// remote's keys sent to the alerts service (setPrefs), and the status line following `status`.
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { AlertsError } from '../../src/alerts/alertsClient';
import type { AlertPrefs, AlertsStatus } from '../../src/alerts/alertsClient';
import { ICONS } from '../../src/ui/icons';
import { ScreenStack } from '../../src/ui/router';
import { Settings } from '../../src/screens/Settings';
import {
  ALERTS_HEAD, ALERTS_TEXT, ALERTS_TEXT_BUBBLE, DEFAULT_PREFS, HINT_BUBBLE, HINT_STAY, LABEL_STYLE, LABEL_STYLE_BAR, LABEL_SWITCH, LABEL_TRIGGER,
  MSG_BAR, MSG_LISTENING, MSG_NOT_LISTENING, MSG_NOT_LISTENING_REFUSED, MSG_PAIR, MSG_PAIR_DECLINED, MSG_PAIR_LEGACY, MSG_PREFS_UNREAD, MSG_SAVE_FAILED,
  OPT_BUBBLE, OPT_DINGS, OPT_MOTION, OPT_STAY, STATUS_EVERY_MS,
} from '../../src/screens/AlertSettings';
import { afterPress } from '../motionHelpers';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('__FLAVOR__', 'modern');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function status(over: Partial<AlertsStatus> = {}): AlertsStatus {
  return {
    listening: true, paused: null, lastPollAt: 1, lastError: null, lastEvent: null, lastNotice: null,
    pairingNeeded: false, prefs: { ...DEFAULT_PREFS }, prefsUnread: false, barState: null, ...over,
  };
}

/** A fake alerts service: status answers from `st`, setPrefs merges and saves. */
function fakeApi(st: AlertsStatus = status()) {
  const api = {
    st,
    status: vi.fn(async () => JSON.parse(JSON.stringify(api.st)) as AlertsStatus),
    setPrefs: vi.fn(async (p: Partial<AlertPrefs>): Promise<AlertPrefs> => {
      const prefs: AlertPrefs = { ...(api.st.prefs || DEFAULT_PREFS), ...p };
      api.st = { ...api.st, prefs };
      return { ...prefs };
    }),
    pair: vi.fn(async () => ({ paired: true, already: false })),
  };
  return api;
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

function mount(api: ReturnType<typeof fakeApi>) {
  const ctx = { client: { logout: vi.fn() }, locations: [], cameras: [] } as unknown as AppContextValue;
  return render(
    <AppContext.Provider value={ctx}>
      <ScreenStack initial={{ name: 'settings' }} render={(_r, active) => <Settings active={active} alerts={api} />} />
    </AppContext.Provider>,
  );
}

const ticked = (root: Element) =>
  Array.from(root.querySelectorAll('.alerts .set-opt'))
    .filter((e) => e.textContent!.indexOf(ICONS.check) >= 0)
    .map((e) => e.textContent!.replace(ICONS.check, '').trim());

// jsdom has no layout: each row of buttons (the elements sharing a parent) gets its own line, in
// page order, so the real spatial navigation runs.
function layout(root: Element) {
  const rows: Element[] = [];
  root.querySelectorAll('button').forEach((b) => { if (rows.indexOf(b.parentElement!) < 0) rows.push(b.parentElement!); });
  rows.forEach((row, ri) => Array.from(row.querySelectorAll(':scope > button')).forEach((el, i) => {
    const left = 100 + i * 300;
    const top = 100 + ri * 100;
    (el as HTMLElement).getBoundingClientRect = () =>
      ({ left, top, width: 200, height: 60, right: left + 200, bottom: top + 60, x: left, y: top, toJSON() { return {}; } }) as DOMRect;
  }));
}
const key = async (keyCode: number) => { act(() => { fireEvent.keyDown(document, { keyCode }); }); await afterPress(); await flush(); };
const DOWN = 40, RIGHT = 39, LEFT = 37, OK = 13;
const focusedId = () => (document.querySelector('.focused') as HTMLElement | null)?.id;

describe('Settings → Doorbell alerts: copy and place', () => {
  it('the exact copy, between Theme and Doorbell lights', async () => {
    const r = mount(fakeApi());
    await flush();
    expect(ALERTS_HEAD).toBe('Doorbell alerts');
    expect(ALERTS_TEXT).toBe("When Ring is closed, the TV shows a message when someone presses your doorbell, even while you're watching something else. Press the message to see them.");
    expect([OPT_DINGS, OPT_MOTION]).toEqual(['Doorbell presses', 'Doorbell presses and motion']);
    expect([OPT_STAY, OPT_BUBBLE]).toEqual(['Stays until I press a button', 'Quick bubble']);
    expect([MSG_LISTENING, MSG_NOT_LISTENING]).toEqual(['Listening', 'Not listening. Open Ring once to start it.']);
    const heads = Array.from(r.container.querySelectorAll('.set-head')).map((e) => e.textContent);
    expect(heads.slice(0, 3)).toEqual(['Theme', 'Doorbell alerts', 'Doorbell lights']);
    const text = r.container.querySelector('.alerts')!.textContent!;
    for (const s of [ALERTS_TEXT, LABEL_SWITCH, 'On', 'Off', LABEL_TRIGGER, OPT_DINGS, OPT_MOTION, LABEL_STYLE, OPT_STAY, OPT_BUBBLE, MSG_LISTENING]) expect(text).toContain(s);
  });

  it('"Quick bubble" is text-only: its explanation and hint never promise it can be pressed, and say nothing twice', async () => {
    expect(ALERTS_TEXT_BUBBLE).toBe("When Ring is closed, the TV shows a message when someone presses your doorbell, even while you're watching something else. Open Ring within 2 minutes to see them.");
    expect(HINT_BUBBLE).toBe("Goes away by itself and can't be pressed.");
    expect(HINT_STAY).toBe('Shows View and Dismiss, and stays on screen until you press one.');
    for (const t of [ALERTS_TEXT_BUBBLE, HINT_BUBBLE]) expect(t).not.toMatch(/\bpress (it|the message|one)\b/i);
    const r = mount(fakeApi(status({ prefs: { enabled: true, motion: false, style: 'bubble' } })));
    await flush();
    const text = r.container.querySelector('.alerts')!.textContent!;
    expect(text).toContain(ALERTS_TEXT_BUBBLE);
    expect(text).not.toContain(ALERTS_TEXT);
    expect(text).toContain(HINT_BUBBLE);
    expect(text.split('within 2 minutes').length).toBe(2); // said once
  });

  it('the explanation follows the style: Stays (and unknown) the spec text, Quick bubble its own', async () => {
    const api = fakeApi();
    let answer: (s: AlertsStatus) => void = () => {};
    api.status.mockImplementationOnce(() => new Promise((res) => { answer = res; }));
    const r = mount(api);
    await flush();
    const expl = () => r.container.querySelector('.alerts-text')!.textContent;
    expect(expl()).toBe(ALERTS_TEXT); // not known yet
    await act(async () => { answer(status()); });
    expect(expl()).toBe(ALERTS_TEXT);
    act(() => { fireEvent.click(r.container.querySelector('#alerts-bubble')!); });
    await afterPress();
    await flush();
    expect(expl()).toBe(ALERTS_TEXT_BUBBLE);
    act(() => { fireEvent.click(r.container.querySelector('#alerts-stay')!); });
    await afterPress();
    await flush();
    expect(expl()).toBe(ALERTS_TEXT);
  });

  it('the defaults: On, Doorbell presses, Stays until I press a button', async () => {
    expect(DEFAULT_PREFS).toEqual({ enabled: true, motion: false, style: 'stay' });
    const r = mount(fakeApi());
    await flush();
    expect(ticked(r.container)).toEqual(['On', 'Doorbell presses', 'Stays until I press a button']);
    expect(r.container.textContent).toContain(HINT_STAY);
    expect(r.container.textContent).not.toContain(HINT_BUBBLE);
  });

  it('nothing is ticked until the service answers', async () => {
    let answer: (s: AlertsStatus) => void = () => {};
    const api = fakeApi();
    api.status.mockImplementation(() => new Promise((res) => { answer = res; }));
    const r = mount(api);
    await flush();
    expect(ticked(r.container)).toEqual([]);
    await act(async () => { answer(status({ prefs: { enabled: false, motion: true, style: 'bubble' } })); });
    expect(ticked(r.container)).toEqual(['Off', 'Doorbell presses and motion', 'Quick bubble']);
    expect(r.container.textContent).toContain(HINT_BUBBLE);
  });
});

describe('Settings → Doorbell alerts: choices with the remote', () => {
  it('Down, Right, OK and so on send each choice to the service and tick what it saved', async () => {
    const api = fakeApi();
    const r = mount(api);
    await flush();
    layout(r.container);
    expect(focusedId()).toBe('set-dark');
    await key(DOWN);
    expect(focusedId()).toBe('alerts-on');
    await key(RIGHT);
    await key(OK);
    expect(api.setPrefs.mock.calls).toEqual([[{ enabled: false }]]);
    expect(ticked(r.container)).toEqual(['Off', 'Doorbell presses', 'Stays until I press a button']);
    await key(DOWN);
    expect(focusedId()).toBe('alerts-motion');
    await key(OK);
    await key(DOWN);
    expect(focusedId()).toBe('alerts-bubble');
    await key(OK);
    expect(r.container.textContent).toContain(HINT_BUBBLE);
    await key(LEFT);
    expect(focusedId()).toBe('alerts-stay');
    await key(OK);
    await key(38); // Up: Doorbell presses
    expect(focusedId()).toBe('alerts-dings');
    await key(OK);
    expect(api.setPrefs.mock.calls).toEqual([[{ enabled: false }], [{ motion: true }], [{ style: 'bubble' }], [{ style: 'stay' }], [{ motion: false }]]);
    expect(ticked(r.container)).toEqual(['Off', 'Doorbell presses', 'Stays until I press a button']);
  });

  it('On, Doorbell presses and the style each send their own value', async () => {
    const api = fakeApi(status({ prefs: { enabled: false, motion: true, style: 'bubble' } }));
    const r = mount(api);
    await flush();
    for (const id of ['alerts-on', 'alerts-dings', 'alerts-stay']) {
      act(() => { fireEvent.click(r.container.querySelector('#' + id)!); });
      await afterPress();
      await flush();
    }
    expect(api.setPrefs.mock.calls).toEqual([[{ enabled: true }], [{ motion: false }], [{ style: 'stay' }]]);
    expect(ticked(r.container)).toEqual(['On', 'Doorbell presses', 'Stays until I press a button']);
  });

  it('a choice the service could not save keeps the old tick and says so', async () => {
    const api = fakeApi();
    api.setPrefs.mockRejectedValueOnce(new AlertsError('STORE_FAILED'));
    const r = mount(api);
    await flush();
    act(() => { fireEvent.click(r.container.querySelector('#alerts-off')!); });
    await afterPress();
    await flush();
    expect(ticked(r.container)).toEqual(['On', 'Doorbell presses', 'Stays until I press a button']);
    expect(r.container.textContent).toContain(MSG_SAVE_FAILED);
  });
});

describe('Settings → Doorbell alerts: the status line follows status', () => {
  const line = (root: Element) => root.querySelector('.alerts-status')?.textContent || null;

  it('Listening, Not listening, and Not listening when the service can\'t be reached; asked again every 10 s', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    const r = mount(api);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(line(r.container)).toBe(MSG_LISTENING);
    api.st = status({ listening: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(STATUS_EVERY_MS); });
    expect(line(r.container)).toBe(MSG_NOT_LISTENING);
    api.status.mockRejectedValue(new AlertsError('TIMEOUT'));
    await act(async () => { await vi.advanceTimersByTimeAsync(STATUS_EVERY_MS); });
    expect(line(r.container)).toBe(MSG_NOT_LISTENING);
  });

  it('alerts Off: no status line', async () => {
    const r = mount(fakeApi(status({ listening: false, prefs: { enabled: false, motion: false, style: 'stay' } })));
    await flush();
    expect(line(r.container)).toBeNull();
  });

  it('settings the service can\'t read: nothing ticked, a line says so, and a choice says so too', async () => {
    const api = fakeApi(status({ prefsUnread: true, prefs: null }));
    api.setPrefs.mockRejectedValue(new AlertsError('PREFS_UNREAD'));
    const r = mount(api);
    await flush();
    expect(ticked(r.container)).toEqual([]);
    expect(r.container.textContent).toContain(MSG_PREFS_UNREAD);
    expect(line(r.container)).toBeNull();
    act(() => { fireEvent.click(r.container.querySelector('#alerts-off')!); });
    await afterPress();
    await flush();
    expect(r.container.querySelectorAll('.alerts-warn')).toHaveLength(1);
    expect(r.container.textContent).toContain(MSG_PREFS_UNREAD);
  });
});

describe('final review I2: on a TV that shows the doorbell bar', () => {
  it('an info line, and the style relabelled "If the bar can\'t be shown:" with the same two options', async () => {
    expect(MSG_BAR).toBe('This TV shows the doorbell bar over other apps.');
    expect(LABEL_STYLE_BAR).toBe("If the bar can't be shown:");
    const r = mount(fakeApi(status({ barState: 'available' })));
    await flush();
    const labels = Array.from(r.container.querySelectorAll('.alerts-label')).map((e) => e.textContent);
    expect(labels).toEqual([LABEL_SWITCH, LABEL_TRIGGER, LABEL_STYLE_BAR]);
    expect(r.container.querySelector('.alerts-bar')!.textContent).toBe(MSG_BAR);
    const opts = Array.from(r.container.querySelectorAll('#alerts-stay, #alerts-bubble')).map((e) => e.textContent!.replace(ICONS.check, '').trim());
    expect(opts).toEqual([OPT_STAY, OPT_BUBBLE]);
    expect(ticked(r.container)).toContain(OPT_STAY);
  });

  it('a TV without the bar (or not known yet) keeps "Message" and no info line', async () => {
    for (const barState of [null, 'unknown', 'checking', 'unavailable'] as const) {
      const r = mount(fakeApi(status({ barState })));
      await flush();
      expect(Array.from(r.container.querySelectorAll('.alerts-label')).map((e) => e.textContent)[2], String(barState)).toBe(LABEL_STYLE);
      expect(r.container.querySelector('.alerts-bar')).toBeNull();
      cleanup();
    }
  });
});

describe('final review M6: Ring refusing this TV', () => {
  it('Not listening, with the reason, while the service waits 15 minutes between tries', async () => {
    const r = mount(fakeApi(status({ listening: false, paused: 'RING_REFUSED' })));
    await flush();
    expect(r.container.querySelector('.alerts-status')!.textContent).toBe(MSG_NOT_LISTENING_REFUSED);
    expect(MSG_NOT_LISTENING_REFUSED).toBe('Not listening. Ring is refusing this TV for now; it tries again every 15 minutes.');
  });
});

describe('Settings → Doorbell alerts: the TV\'s one-time request (pairing)', () => {
  it('pairing needed: one line with Allow; Allow asks the TV, and once accepted the line goes', async () => {
    const api = fakeApi(status({ pairingNeeded: true }));
    api.pair.mockImplementation(async () => { api.st = { ...api.st, pairingNeeded: false }; return { paired: true, already: false }; });
    const r = mount(api);
    await flush();
    expect(MSG_PAIR).toBe("Select Allow, then accept the TV's request, so messages can stay on screen.");
    expect(r.container.querySelector('.alerts-pair')!.textContent).toContain(MSG_PAIR);
    act(() => { fireEvent.click(r.container.querySelector('#alerts-allow')!); });
    await afterPress();
    await flush();
    expect(api.pair).toHaveBeenCalledTimes(1);
    expect(r.container.querySelector('.alerts-pair')).toBeNull();
  });

  it('after pairing succeeds the focus stays in Doorbell alerts (on Stays), not back at Theme', async () => {
    const api = fakeApi(status({ pairingNeeded: true }));
    api.pair.mockImplementation(async () => { api.st = { ...api.st, pairingNeeded: false }; return { paired: true, already: false }; });
    const r = mount(api);
    await flush();
    layout(r.container);
    await key(DOWN); // On
    await key(DOWN); // Doorbell presses
    await key(DOWN); // Stays
    await key(DOWN); // Allow
    expect(focusedId()).toBe('alerts-allow');
    await key(OK);
    expect(api.pair).toHaveBeenCalledTimes(1);
    expect(r.container.querySelector('.alerts-pair')).toBeNull();
    expect(focusedId()).toBe('alerts-stay');
  });

  it('webOS 5 (legacy build) says which button: Right, then OK', async () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const r = mount(fakeApi(status({ pairingNeeded: true })));
    await flush();
    expect(MSG_PAIR_LEGACY).toBe("Select Allow, then on the TV's request press Right, then OK, so messages can stay on screen.");
    expect(r.container.querySelector('.alerts-pair')!.textContent).toContain(MSG_PAIR_LEGACY);
  });

  it('declined: says so, and Allow asks again', async () => {
    const api = fakeApi(status({ pairingNeeded: true }));
    api.pair.mockRejectedValueOnce(new AlertsError('PAIRING_REJECTED'));
    const r = mount(api);
    await flush();
    act(() => { fireEvent.click(r.container.querySelector('#alerts-allow')!); });
    await afterPress();
    await flush();
    expect(r.container.textContent).toContain(MSG_PAIR_DECLINED);
    act(() => { fireEvent.click(r.container.querySelector('#alerts-allow')!); });
    await afterPress();
    await flush();
    expect(api.pair).toHaveBeenCalledTimes(2);
  });

  it('no request line for Quick bubble, or with alerts Off', async () => {
    const a = mount(fakeApi(status({ pairingNeeded: true, prefs: { enabled: true, motion: false, style: 'bubble' } })));
    await flush();
    expect(a.container.querySelector('.alerts-pair')).toBeNull();
    cleanup();
    const b = mount(fakeApi(status({ pairingNeeded: true, prefs: { enabled: false, motion: false, style: 'stay' } })));
    await flush();
    expect(b.container.querySelector('.alerts-pair')).toBeNull();
  });
});
