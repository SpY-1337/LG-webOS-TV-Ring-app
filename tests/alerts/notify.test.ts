// The TV notification for a press with Ring closed (services/ringtv-alerts/notify.js): the exact
// copy, the launch params View hands the app, and the mechanism spike A proved for each style:
// "stay" = SSAP createAlert (View / Dismiss) with a once-paired client key; "bubble" = a direct Luna
// createToast, text only (owner ruling: it can't be pressed, so no onclick).
import { testCredential } from '../fakes/credentials.mjs';
import { requireAlerts } from './fakes';

const { createNotifier, messageFor, launchParams } = requireAlerts('notify.js');

const KEY = testCredential();
const ev = (over: any = {}) => ({ dingId: 'd1', cameraId: 7, cameraName: 'Front Door', kind: 'ding', at: 1792930000000, ...over });

/**
 * A fake TV SSAP endpoint as ssap.js connect(). `tv.mode`:
 * - 'known': a register with the saved key is answered 'registered' at once;
 * - 'prompt': the TV shows its pairing prompt (a 'response' with pairingType PROMPT), then
 *   `tv.press('accept' | 'decline')` answers it;
 * - 'down': the connection is refused.
 */
function fakeTv() {
  const tv: any = {
    mode: 'known',
    knownKey: KEY,
    connects: 0,
    sent: [] as any[],
    closed: 0,
    promptUp: false,
    newKey: testCredential(),
    alertReply: { returnValue: true, alertId: 'alert-1' },
    onMsg: null as any,
    press(what: 'accept' | 'decline') {
      tv.promptUp = false;
      if (what === 'accept') tv.onMsg({ id: 'register', type: 'registered', payload: { 'client-key': tv.newKey } });
      else tv.onMsg({ id: 'register', type: 'error', error: '403 User rejected pairing' });
    },
  };
  tv.connect = (_host: string, _port: number, onMessage: (m: any) => void, onClose: () => void) => {
    tv.connects++;
    tv.onMsg = onMessage;
    if (tv.mode === 'down') return Promise.reject(Object.assign(new Error('refused'), { code: 'SSAP_UNAVAILABLE' }));
    return Promise.resolve({
      send(obj: any) {
        tv.sent.push(JSON.parse(JSON.stringify(obj)));
        setTimeout(() => {
          if (obj.type === 'register') {
            const key = obj.payload['client-key'];
            if (key && key === tv.knownKey) onMessage({ id: 'register', type: 'registered', payload: { 'client-key': key } });
            else {
              tv.promptUp = true;
              onMessage({ id: 'register', type: 'response', payload: { pairingType: 'PROMPT', returnValue: true } });
            }
          } else if (obj.type === 'request') {
            onMessage({ id: obj.id, type: 'response', payload: tv.alertReply });
          }
        }, 0);
      },
      close() {
        tv.closed++;
        tv.promptUp = false; // closing the session takes the TV's prompt away
        onClose();
      },
    });
  };
  return tv;
}

function memStore(init: any = null) {
  let v = init;
  return {
    read: async () => (v ? JSON.parse(JSON.stringify(v)) : null),
    write: async (o: any) => { v = JSON.parse(JSON.stringify(o)); },
    remove: async () => { v = null; },
    get value() { return v; },
  };
}

function setup(opts: { key?: string | null; more?: any } = {}) {
  const tv = fakeTv();
  const keyStore = memStore(opts.key === null ? null : { key: opts.key || KEY });
  const luna: Array<{ uri: string; params: any }> = [];
  const lines: string[] = [];
  const n = createNotifier({
    call: async (uri: string, params: any) => { luna.push({ uri, params }); return { returnValue: true, toastId: 'toast-1' }; },
    connect: tv.connect,
    keyStore,
    log: (e: string, f: any) => lines.push(e + ' ' + JSON.stringify(f)),
    sessionMs: 2000,
    pairMs: 5000,
    closeAfterMs: 0,
    ...(opts.more || {}),
  });
  return { n, tv, keyStore, luna, lines };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('the message copy and the launch params', () => {
  it("Someone's at the {cameraName} / Motion at the {cameraName}; the name falls back to door", () => {
    expect(messageFor(ev())).toBe("Someone's at the Front Door");
    expect(messageFor(ev({ kind: 'motion', cameraName: 'Kitchen' }))).toBe('Motion at the Kitchen');
    expect(messageFor(ev({ cameraName: '' }))).toBe("Someone's at the door");
    expect(messageFor(ev({ cameraName: '   ' }))).toBe("Someone's at the door");
    expect(messageFor(ev({ kind: 'motion', cameraName: '' }))).toBe('Motion at the door');
  });

  it('View hands com.family.ringtv exactly { alert: { cameraId, cameraName, kind, at } }', () => {
    expect(launchParams(ev())).toEqual({ alert: { cameraId: 7, cameraName: 'Front Door', kind: 'ding', at: 1792930000000 } });
    expect(launchParams(ev({ kind: 'motion', cameraId: 9, cameraName: 'Kitchen', at: 5 }))).toEqual({ alert: { cameraId: 9, cameraName: 'Kitchen', kind: 'motion', at: 5 } });
  });
});

describe('"stay": an SSAP alert with View and Dismiss', () => {
  it('registers with the saved key (WRITE_NOTIFICATION_TOAST only, no prompt) and sends the exact alert', async () => {
    const t = setup();
    expect(await t.n.show(ev(), 'stay')).toEqual({ via: 'alert', id: 'alert-1' });
    const [reg, req] = t.tv.sent;
    expect(reg).toMatchObject({ id: 'register', type: 'register', payload: { pairingType: 'PROMPT', 'client-key': KEY } });
    expect(reg.payload.manifest.permissions).toEqual(['WRITE_NOTIFICATION_TOAST']);
    expect(req).toEqual({
      id: req.id,
      type: 'request',
      uri: 'ssap://system.notifications/createAlert',
      payload: {
        message: "Someone's at the Front Door",
        buttons: [
          {
            label: 'View',
            focus: true,
            onClick: 'luna://com.webos.applicationManager/launch',
            params: { id: 'com.family.ringtv', params: { alert: { cameraId: 7, cameraName: 'Front Door', kind: 'ding', at: 1792930000000 } } },
          },
          { label: 'Dismiss' },
        ],
      },
    });
    expect(t.luna).toEqual([]); // no toast as well
    expect(t.tv.promptUp).toBe(false);
  });

  it('motion: Motion at the {name}, kind motion in the params', async () => {
    const t = setup();
    await t.n.show(ev({ kind: 'motion', cameraId: 9, cameraName: 'Kitchen' }), 'stay');
    const req = t.tv.sent[1];
    expect(req.payload.message).toBe('Motion at the Kitchen');
    expect(req.payload.buttons[0].params.params).toEqual({ alert: { cameraId: 9, cameraName: 'Kitchen', kind: 'motion', at: 1792930000000 } });
  });

  it('not paired: no SSAP session (no prompt over what is playing); the press falls back to the bubble', async () => {
    const t = setup({ key: null });
    expect(await t.n.pairingNeeded()).toBe(true);
    expect(await t.n.show(ev(), 'stay')).toEqual({ via: 'toast', id: 'toast-1', fellBack: 'PAIRING_NEEDED' });
    expect(t.tv.connects).toBe(0);
    expect(t.luna).toHaveLength(1);
  });

  it('a key the TV no longer knows: the session closes at once (its prompt goes away), the key is dropped, the bubble shows', async () => {
    const t = setup();
    t.tv.knownKey = 'SOMETHING-ELSE-0000';
    expect(await t.n.show(ev(), 'stay')).toMatchObject({ via: 'toast', fellBack: 'PAIRING_NEEDED' });
    expect(t.tv.promptUp).toBe(false);
    expect(t.tv.closed).toBeGreaterThan(0);
    expect(t.keyStore.value).toBeNull();
    expect(await t.n.pairingNeeded()).toBe(true);
  });

  it('SSAP down or the alert refused: the bubble shows instead (a press is never dropped)', async () => {
    const t = setup();
    t.tv.mode = 'down';
    expect(await t.n.show(ev(), 'stay')).toMatchObject({ via: 'toast', fellBack: 'SSAP_UNAVAILABLE' });
    const u = setup();
    u.tv.alertReply = { returnValue: false, errorText: 'nope' };
    expect(await u.n.show(ev(), 'stay')).toMatchObject({ via: 'toast', fellBack: 'ALERT_REFUSED' });
    expect(u.keyStore.value).toEqual({ key: KEY }); // a refused alert keeps the pairing
  });
});

describe('"bubble": a direct Luna toast, text only', () => {
  it('createToast { sourceId: com.family.ringtv, message, noaction: true }, with no onclick and no SSAP', async () => {
    const t = setup();
    expect(await t.n.show(ev(), 'bubble')).toEqual({ via: 'toast', id: 'toast-1' });
    expect(t.luna).toEqual([
      { uri: 'luna://com.webos.notification/createToast', params: { sourceId: 'com.family.ringtv', message: "Someone's at the Front Door", noaction: true } },
    ]);
    expect(t.tv.connects).toBe(0);
    const t2 = setup();
    await t2.n.show(ev({ kind: 'motion', cameraName: 'Kitchen' }), 'bubble');
    expect(t2.luna[0].params).toEqual({ sourceId: 'com.family.ringtv', message: 'Motion at the Kitchen', noaction: true });
    expect(JSON.stringify(t2.luna)).not.toMatch(/onclick/i);
  });

  it('a refused toast is reported (TOAST_REFUSED)', async () => {
    const t = setup();
    const n = createNotifier({ call: async () => { throw { errorCode: -1 }; }, connect: t.tv.connect, keyStore: t.keyStore });
    await expect(n.show(ev(), 'bubble')).rejects.toMatchObject({ code: 'TOAST_REFUSED' });
  });
});

describe('pairing (setup, once per TV)', () => {
  it('pair(): the TV prompts; accepted, the client key is saved (never logged) and later alerts need no prompt', async () => {
    const t = setup({ key: null });
    const p = t.n.pair();
    await tick();
    expect(t.tv.promptUp).toBe(true);
    expect(t.tv.sent[0].payload['client-key']).toBeUndefined();
    expect(t.tv.sent[0].payload.manifest.permissions).toEqual(['WRITE_NOTIFICATION_TOAST']);
    t.tv.press('accept');
    expect(await p).toEqual({ paired: true, already: false });
    expect(t.keyStore.value).toMatchObject({ key: t.tv.newKey });
    expect(await t.n.pairingNeeded()).toBe(false);
    t.tv.knownKey = t.tv.newKey;
    expect(await t.n.show(ev(), 'stay')).toMatchObject({ via: 'alert' });
    expect(t.lines.join('\n')).not.toContain(t.tv.newKey);
    expect(t.lines.join('\n')).not.toContain(KEY);
  });

  it('declined (the default button on webOS 5): PAIRING_REJECTED, nothing saved', async () => {
    const t = setup({ key: null });
    const p = t.n.pair();
    await tick();
    t.tv.press('decline');
    await expect(p).rejects.toMatchObject({ code: 'PAIRING_REJECTED' });
    expect(t.keyStore.value).toBeNull();
    expect(await t.n.pairingNeeded()).toBe(true);
  });

  it('nobody answers: PAIRING_TIMEOUT and the session is closed (the prompt goes away)', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ key: null });
      const p = t.n.pair();
      const out = expect(p).rejects.toMatchObject({ code: 'PAIRING_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(5001);
      await out;
      expect(t.tv.promptUp).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('already paired: pair() answers at once without a prompt', async () => {
    const t = setup();
    expect(await t.n.pair()).toEqual({ paired: true, already: true });
    expect(t.tv.promptUp).toBe(false);
  });

  it('forget() (Log out) removes the key', async () => {
    const t = setup();
    await t.n.forget();
    expect(t.keyStore.value).toBeNull();
    expect(await t.n.pairingNeeded()).toBe(true);
  });
});

/** A doorbell bar route stand-in: every press is taken; `end(how)` is how its bar went later. */
function fakeBar(take = true) {
  const b: any = {
    shows: [] as any[],
    wanted: () => true,
    show: (event: any, opts: any) => {
      b.shows.push({ event, opts });
      return take ? Promise.resolve({ via: 'bar' }) : Promise.reject(Object.assign(new Error('x'), { code: 'BAR_NO_READY' }));
    },
    end: (how: string, i = 0) => b.shows[i].opts.onEnd(how),
  };
  return b;
}

describe('final review I2: the style on a TV that shows the doorbell bar', () => {
  it('"stays": a bar that ran out its 30 s with nobody pressing Watch or Back leaves a stays alert for that press', async () => {
    const bar = fakeBar();
    const t = setup({ more: { bar } });
    const later: any[] = [];
    expect(await t.n.show(ev(), 'stay', (r: any) => later.push(r))).toEqual({ via: 'bar', id: null });
    expect(t.tv.connects).toBe(0); // nothing but the bar so far
    bar.end('closed/timeout');
    for (let i = 0; i < 5; i++) await tick();
    const alert = t.tv.sent.filter((m: any) => m.type === 'request');
    expect(alert).toHaveLength(1);
    expect(alert[0].payload.message).toBe("Someone's at the Front Door");
    expect(later).toEqual([{ via: 'alert', id: 'alert-1', afterBar: 'timeout' }]);
  });

  it('"stays": Back, Watch, the service closing it or a newer press: no extra alert', async () => {
    for (const how of ['closed/back', 'watch/ok', 'closed/service', 'replaced', 'window-gone']) {
      const bar = fakeBar();
      const t = setup({ more: { bar } });
      const later: any[] = [];
      await t.n.show(ev(), 'stay', (r: any) => later.push(r));
      bar.end(how);
      for (let i = 0; i < 3; i++) await tick();
      expect(t.tv.connects, how).toBe(0);
      expect(t.luna, how).toEqual([]);
      expect(later, how).toEqual([]);
    }
  });

  it('"Quick bubble": nothing more after the bar; an unanswered one is reported (it counts like a bubble for opening Ring)', async () => {
    const bar = fakeBar();
    const t = setup({ more: { bar } });
    const later: any[] = [];
    expect(await t.n.show(ev(), 'bubble', (r: any) => later.push(r))).toEqual({ via: 'bar', id: null });
    bar.end('closed/timeout');
    for (let i = 0; i < 3; i++) await tick();
    expect(t.tv.connects).toBe(0);
    expect(t.luna).toEqual([]);
    expect(later).toEqual([{ via: 'bar', id: null, unanswered: true }]);
    // Back is an answer: nothing at all.
    const bar2 = fakeBar();
    const u = setup({ more: { bar: bar2 } });
    const later2: any[] = [];
    await u.n.show(ev(), 'bubble', (r: any) => later2.push(r));
    bar2.end('closed/back');
    await tick();
    expect(later2).toEqual([]);
  });

  it('"stays" after an unanswered bar, not paired: the bubble, as for any stays alert', async () => {
    const bar = fakeBar();
    const t = setup({ key: null, more: { bar } });
    const later: any[] = [];
    await t.n.show(ev(), 'stay', (r: any) => later.push(r));
    bar.end('closed/timeout');
    for (let i = 0; i < 3; i++) await tick();
    expect(later).toEqual([{ via: 'toast', id: 'toast-1', fellBack: 'PAIRING_NEEDED', afterBar: 'timeout' }]);
  });
});

describe('final review I4: nothing on a screen that is off', () => {
  it('standby: show() rejects SCREEN_OFF with nothing shown and no bar launched', async () => {
    const bar = fakeBar();
    const t = setup({ more: { bar, screenOn: async () => false } });
    await expect(t.n.show(ev(), 'stay')).rejects.toMatchObject({ code: 'SCREEN_OFF' });
    await expect(t.n.show(ev(), 'bubble')).rejects.toMatchObject({ code: 'SCREEN_OFF' });
    expect(bar.shows).toEqual([]);
    expect(t.tv.connects).toBe(0);
    expect(t.luna).toEqual([]);
  });

  it('switched off while the bar was up: an unanswered bar leaves no stays alert waiting on a dark screen', async () => {
    const bar = fakeBar();
    let on = true;
    const t = setup({ more: { bar, screenOn: async () => on } });
    const later: any[] = [];
    await t.n.show(ev(), 'stay', (r: any) => later.push(r));
    on = false;
    bar.end('closed/timeout');
    for (let i = 0; i < 3; i++) await tick();
    expect(t.tv.connects).toBe(0);
    expect(later).toEqual([]);
  });

  it('a screen state that cannot be read counts as on (as before the check)', async () => {
    const t = setup({ more: { screenOn: () => Promise.reject(new Error('x')) } });
    expect(await t.n.show(ev(), 'bubble')).toMatchObject({ via: 'toast' });
  });
});

describe('final review M9: a hung SSAP port', () => {
  it('with the real limits, a "stays" press whose port never answers reaches the bubble within about 5 s, after the bar\'s 2 s', async () => {
    vi.useFakeTimers();
    try {
      const keyStore = memStore({ key: KEY });
      const luna: any[] = [];
      const n = createNotifier({
        call: async (uri: string, params: any) => { luna.push({ uri, params }); return { returnValue: true, toastId: 't' }; },
        // Connects, then never answers the register.
        connect: () => Promise.resolve({ send() {}, close() {} }),
        keyStore,
        closeAfterMs: 0,
        // The bar's own wait: no ready within 2 s.
        bar: { wanted: () => true, show: () => new Promise((_r, rej) => setTimeout(() => rej(Object.assign(new Error('x'), { code: 'BAR_NO_READY' })), 2000)) },
      });
      let out: any = null;
      n.show(ev(), 'stay').then((r: any) => { out = r; });
      await vi.advanceTimersByTimeAsync(4600);
      expect(out).toMatchObject({ via: 'toast', fellBack: 'BAR_NO_READY,SSAP_TIMEOUT' });
      expect(luna).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
