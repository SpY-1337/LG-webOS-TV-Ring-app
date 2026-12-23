// Task 8: the bar app's line to the alerts service: plain GETs to the service's loopback port (the TV
// refuses the bar's Luna calls to the service). Only the nonce, a state and a reason; never a token.
import { createXhrChannel } from '../../src/bar/channel';

const N = 'c3'.repeat(16);

function fakeXhr() {
  const made: any[] = [];
  class X {
    method = '';
    url = '';
    responseText = '';
    timeout = 0;
    aborted = false;
    sent = false;
    onloadend: (() => void) | null = null;
    onprogress: (() => void) | null = null;
    onload: (() => void) | null = null;
    constructor() { made.push(this); }
    open(m: string, u: string) { this.method = m; this.url = u; }
    send() { this.sent = true; }
    abort() { this.aborted = true; }
  }
  return { X, made };
}

describe('the bar channel', () => {
  it('a report is one GET naming the nonce, state and reason; it resolves when it ends', async () => {
    const { X, made } = fakeXhr();
    const ch = createXhrChannel(X as any);
    let done = false;
    const p = ch.report({ port: 41234, nonce: N }, { state: 'ready', reason: 'shown' }).then(() => { done = true; });
    expect(made[0]).toMatchObject({ method: 'GET', url: `http://127.0.0.1:41234/bar/${N}/ready/shown`, sent: true });
    expect(made[0].timeout).toBeGreaterThan(0);
    await Promise.resolve();
    expect(done).toBe(false);
    made[0].onloadend();
    await p;
    expect(done).toBe(true);
  });

  it('the live line passes on each whole command line ("close"), once, and cancel aborts it', () => {
    const { X, made } = fakeXhr();
    const ch = createXhrChannel(X as any);
    const cmds: string[] = [];
    const cancel = ch.live({ port: 41234, nonce: N }, (c) => cmds.push(c));
    const x = made[0];
    expect(x).toMatchObject({ method: 'GET', url: `http://127.0.0.1:41234/bar/${N}/live`, sent: true });
    x.responseText = 'ok\n';
    x.onprogress();
    expect(cmds).toEqual([]);
    x.responseText = 'ok\ncl';
    x.onprogress();
    expect(cmds).toEqual([]); // not a whole line yet
    x.responseText = 'ok\nclose\n';
    x.onprogress();
    x.onload();
    expect(cmds).toEqual(['close']);
    cancel();
    expect(x.aborted).toBe(true);
  });

  it('an XHR that throws (the guard refusing it) never breaks the bar', async () => {
    class Throws { open() { throw new Error('refused'); } }
    const ch = createXhrChannel(Throws as any);
    await ch.report({ port: 1, nonce: N }, { state: 'ready', reason: 'shown' });
    const cancel = ch.live({ port: 1, nonce: N }, () => {});
    expect(() => cancel()).not.toThrow();
  });
});
