// Whether the TV's screen is on (services/ringtv-alerts/power.js, final review I4): nothing is shown
// and no bar launched in standby; a TV that refuses the call counts as on, and status says so.
import { requireAlerts } from './fakes';

const { createPower, isOn, POWER_URI } = requireAlerts('power.js');

function power(answer: () => Promise<any>, timeoutMs?: number) {
  const calls: any[] = [];
  const lines: string[] = [];
  const p = createPower({
    call: (uri: string, params: any) => { calls.push({ uri, params }); return answer(); },
    log: (e: string, f: any) => lines.push(e + ' ' + JSON.stringify(f)),
    timeoutMs,
  });
  return { p, calls, lines };
}

describe('the TV power state', () => {
  it('on: Active (or Screen Saver, the panel lit) with nothing going off; anything else is off', () => {
    expect(isOn({ returnValue: true, state: 'Active' })).toBe(true);
    expect(isOn({ state: 'Screen Saver' })).toBe(true);
    expect(isOn({ state: 'Active', processing: 'Request Power Off' })).toBe(false);
    expect(isOn({ state: 'Active', processing: 'Prepare Suspend' })).toBe(false);
    expect(isOn({ state: 'Active Standby' })).toBe(false);
    expect(isOn({ state: 'Screen Off' })).toBe(false);
    expect(isOn({ state: 'Suspend' })).toBe(false);
    expect(isOn({ returnValue: true })).toBeNull();
  });

  it('asks getPowerState each time; standby answers false', async () => {
    let state = 'Active Standby';
    const t = power(async () => ({ returnValue: true, state }));
    expect(await t.p.screenOn()).toBe(false);
    expect(t.calls).toEqual([{ uri: POWER_URI, params: {} }]);
    expect(t.p.status()).toMatchObject({ readable: true, on: false, state: 'Active Standby', error: null });
    state = 'Active';
    expect(await t.p.screenOn()).toBe(true);
    expect(t.p.status()).toMatchObject({ readable: true, on: true, state: 'Active' });
  });

  it('refused (no ACG group, say): the screen counts as on, and status records it for the on-TV check', async () => {
    const t = power(() => Promise.reject({ errorCode: -1 }));
    expect(await t.p.screenOn()).toBe(true);
    expect(t.p.status()).toMatchObject({ readable: false, on: null, error: '-1' });
    expect(t.lines.some((l) => l.indexOf('power-state') === 0)).toBe(true);
  });

  it('no answer in time: counts as on (a press is never held up long)', async () => {
    vi.useFakeTimers();
    try {
      const t = power(() => new Promise(() => {}), 1500);
      let got: any = null;
      t.p.screenOn().then((v: boolean) => { got = v; });
      await vi.advanceTimersByTimeAsync(1500);
      expect(got).toBe(true);
      expect(t.p.status()).toMatchObject({ readable: null, error: 'TIMEOUT' });
    } finally {
      vi.useRealTimers();
    }
  });
});
