// @vitest-environment jsdom
// Task 7: the bar app's guards. Pictures only for the camera it was launched with, never for
// invalid camera (fail-closed); never a <video>; and it forces itself visible over other apps.
import { vi } from 'vitest';
import { forceVisible } from '../../src/bar/forceVisible';
import { createStillGuard, forbidMedia, guardFetch, guardXhr } from '../../src/bar/guards';

const BLOCKED_CAMERA_ID = 90000; // synthetic, test-only blocked camera
import { createStillSource, pictureSignature } from '../../src/bar/stillSource';
import { snapshotUrl } from '../../src/ring/snapshots';

describe('forceVisible', () => {
  it('makes document.hidden false (and visible, focused) on a page the TV reports hidden', () => {
    const doc = document.implementation.createHTMLDocument('overlay');
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => 'hidden' });
    doc.hasFocus = () => false;
    expect(forceVisible(doc)).toBe(true);
    expect(doc.hidden).toBe(false);
    expect(doc.visibilityState).toBe('visible');
    expect(doc.hasFocus()).toBe(true);
  });
});

describe('the camera guard', () => {
  it('allows only the camera it was set to, never invalid camera, and nothing before it is set', () => {
    const g = createStillGuard([BLOCKED_CAMERA_ID]);
    expect(g.allows(11)).toBe(false);
    g.set(11);
    expect(g.allows(11)).toBe(true);
    expect(g.allows(22)).toBe(false);
    expect(g.allows('11')).toBe(false);
    expect(g.allows(BLOCKED_CAMERA_ID)).toBe(false);
    g.set(BLOCKED_CAMERA_ID);
    expect(g.current()).toBeNull();
    expect(g.allows(BLOCKED_CAMERA_ID)).toBe(false);
    expect(g.allows(11)).toBe(false);
    for (const bad of [0, -1, 1.5, NaN, Infinity, null]) {
      g.set(bad as any);
      expect(g.current()).toBeNull();
    }
  });

  it('URLs: only the two snapshot URLs of that camera', () => {
    const g = createStillGuard([BLOCKED_CAMERA_ID]);
    g.set(11);
    expect(g.allowsUrl(snapshotUrl(11))).toBe(true);
    expect(g.allowsUrl(snapshotUrl(11, true))).toBe(true);
    expect(g.allowsUrl(snapshotUrl(22, true))).toBe(false);
    expect(g.allowsUrl(snapshotUrl(BLOCKED_CAMERA_ID))).toBe(false);
    expect(g.allowsUrl('https://api.ring.com/integrations/v1/liveview/start')).toBe(false);
    expect(g.allowsUrl(snapshotUrl(11) + '&x=' + BLOCKED_CAMERA_ID)).toBe(false);
  });

  it('guardFetch refuses every request the guard does not allow, before it leaves the page', async () => {
    const real = vi.fn(async () => new Response('x'));
    const win = { fetch: real } as any;
    const g = createStillGuard([BLOCKED_CAMERA_ID]);
    guardFetch(win, g);
    await expect(win.fetch(snapshotUrl(11))).rejects.toThrow(/refused/);
    g.set(11);
    await win.fetch(snapshotUrl(11, true));
    await expect(win.fetch(snapshotUrl(BLOCKED_CAMERA_ID))).rejects.toThrow(/refused/);
    await expect(win.fetch({ url: 'https://api.ring.com/integrations/v1/liveview/start' })).rejects.toThrow(/refused/);
    expect(real).toHaveBeenCalledTimes(1);
  });

  it('forbidMedia: creating a <video> or <audio> throws (createElement and createElementNS); anything else is made as usual', () => {
    const doc = document.implementation.createHTMLDocument('bar');
    forbidMedia(doc);
    expect(() => doc.createElement('video')).toThrow(/never plays video/);
    expect(() => doc.createElement('VIDEO')).toThrow(/never plays video/);
    expect(() => doc.createElement('audio')).toThrow();
    // Preact 11 makes every element with createElementNS.
    expect(() => doc.createElementNS('http://www.w3.org/1999/xhtml', 'video')).toThrow(/never plays video/);
    expect(() => doc.createElementNS(null, 'x:audio')).toThrow();
    expect(doc.createElement('img').tagName).toBe('IMG');
    expect(doc.createElementNS('http://www.w3.org/1999/xhtml', 'img').tagName).toBe('IMG');
  });
});

describe("the picture source (the launch's access token; no refresh token, no call to anyone)", () => {
  const jpeg = (s: string) => new Response(new Blob([s], { type: 'image/jpeg' }), { status: 200 });

  function setup(statuses: number[] = [200]) {
    const sent: Array<{ url: string; headers: any }> = [];
    const fetchFn = vi.fn(async (url: string, init: any) => {
      sent.push({ url, headers: init.headers });
      const st = statuses.length ? statuses.shift()! : 200;
      return st === 200 ? jpeg('pic-' + sent.length) : new Response('', { status: st });
    });
    const guard = createStillGuard([BLOCKED_CAMERA_ID]);
    guard.set(11);
    const src = createStillSource({ guard, fetchFn: fetchFn as any });
    src.setAccess({ token: 'T1', hardwareId: 'hw-1' });
    return { sent, fetchFn, guard, src };
  }

  it("fetches the newest picture, or a fresh one with extras=force, with the launch's access token and hardware id", async () => {
    const { src, sent } = setup();
    const a = await src.fetch(11, false);
    await src.fetch(11, true);
    expect(sent.map((x) => x.url)).toEqual([snapshotUrl(11), snapshotUrl(11, true)]);
    expect(sent[1].url).toBe('https://app-snaps.ring.com/snapshots/next/11?after-ms=0&extras=force');
    expect(sent[0].headers).toMatchObject({ Authorization: 'Bearer T1', hardware_id: 'hw-1' });
    expect(a.sig).toBe(pictureSignature(await new Response(new Blob(['pic-1'])).arrayBuffer()));
    expect(a.blob.type).toBe('image/jpeg');
  });

  it('a 401 drops the token (unauthorized: the thumbnail goes dark) and nothing is sent again until a relaunch brings a fresh one', async () => {
    const { src, sent } = setup([401, 200]);
    await expect(src.fetch(11, true)).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(src.fetch(11, true)).rejects.toMatchObject({ code: 'no-access' });
    expect(sent).toHaveLength(1);
    src.setAccess({ token: 'T2', hardwareId: 'hw-1' });
    await src.fetch(11, true);
    expect(sent[1].headers.Authorization).toBe('Bearer T2');
  });

  it('a 401 for an old token does not drop the fresher one a relaunch brought meanwhile', async () => {
    let answer: (r: Response) => void = () => {};
    const guard = createStillGuard([BLOCKED_CAMERA_ID]);
    guard.set(11);
    const sent: string[] = [];
    const src = createStillSource({ guard, fetchFn: ((_u: string, init: any) => { sent.push(init.headers.Authorization); return new Promise<Response>((r) => { answer = r; }); }) as any });
    src.setAccess({ token: 'OLD', hardwareId: 'hw' });
    const p = src.fetch(11, false);
    src.setAccess({ token: 'NEW', hardwareId: 'hw' });
    answer(new Response('', { status: 401 }));
    await expect(p).rejects.toMatchObject({ code: 'unauthorized' });
    const q = src.fetch(11, false);
    answer(jpeg('x'));
    await q;
    expect(sent).toEqual(['Bearer OLD', 'Bearer NEW']);
  });

  it("refuses any other camera and invalid camera without sending anything", async () => {
    const { src, fetchFn } = setup();
    await expect(src.fetch(22, false)).rejects.toThrow(/camera guard/);
    await expect(src.fetch(BLOCKED_CAMERA_ID, true)).rejects.toThrow(/camera guard/);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(src.allows(11)).toBe(true);
    expect(src.allows(BLOCKED_CAMERA_ID)).toBe(false);
  });

  it('the camera switched while the picture came: it is not handed over', async () => {
    let answer: (r: Response) => void = () => {};
    const guard = createStillGuard([BLOCKED_CAMERA_ID]);
    guard.set(11);
    const src = createStillSource({ guard, fetchFn: (() => new Promise<Response>((r) => { answer = r; })) as any });
    src.setAccess({ token: 'T', hardwareId: 'hw' });
    const p = src.fetch(11, false);
    guard.set(22);
    answer(jpeg('x'));
    await expect(p).rejects.toThrow(/camera guard/);
  });

  it('no access in the launch (or after a close): fails without sending (the thumbnail stays dark)', async () => {
    const { src, fetchFn } = setup();
    src.setAccess(null);
    await expect(src.fetch(11, false)).rejects.toMatchObject({ code: 'no-access' });
    src.setAccess({ token: '', hardwareId: 'hw' } as any);
    await expect(src.fetch(11, false)).rejects.toMatchObject({ code: 'no-access' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('pictureSignature tells different pictures apart and the same bytes alike', () => {
    const b = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
    expect(pictureSignature(b('abc'))).toBe(pictureSignature(b('abc')));
    expect(pictureSignature(b('abc'))).not.toBe(pictureSignature(b('abd')));
    expect(pictureSignature(b('abc'))).not.toBe(pictureSignature(b('abcd')));
  });
});

describe("guardXhr (Task 8: the bar's reports go to the alerts service's loopback port; nothing else)", () => {
  it("lets only GETs of the bar's report and live URLs through", () => {
    const opened: string[] = [];
    class FakeXhr { open(method: string, url: string) { opened.push(method + ' ' + url); } }
    const win: any = { XMLHttpRequest: FakeXhr };
    guardXhr(win);
    const x: any = new win.XMLHttpRequest();
    const n = 'ab'.repeat(16);
    x.open('GET', 'http://127.0.0.1:41234/bar/' + n + '/ready/shown');
    x.open('GET', 'http://127.0.0.1:41234/bar/' + n + '/live');
    for (const [m, u] of [
      ['POST', 'http://127.0.0.1:41234/bar/' + n + '/ready/shown'],
      ['GET', 'http://127.0.0.1:41234/bar/' + n + '/ready/shown?token=x'],
      ['GET', 'http://192.168.99.191:41234/bar/' + n + '/live'],
      ['GET', 'https://api.ring.com/clients_api/dings/active'],
      ['GET', 'https://app-snaps.ring.com/snapshots/next/11'],
      ['GET', 'http://127.0.0.1:41234/bar/XYZ/live'],
    ]) {
      expect(() => x.open(m, u)).toThrow(/refused/);
    }
    expect(opened).toEqual(['GET http://127.0.0.1:41234/bar/' + n + '/ready/shown', 'GET http://127.0.0.1:41234/bar/' + n + '/live']);
  });
});
