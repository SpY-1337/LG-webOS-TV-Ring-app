// @vitest-environment jsdom
import { RingHttpError } from '../../src/ring/types';
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { History, eventLabel, eventIcon, formatEventTime } from '../../src/screens/History';
import { ICONS } from '../../src/ui/icons';
import { afterPress } from '../motionHelpers';
import { ScreenStack } from '../../src/ui/router';
import { useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import type { Camera, RingEvent } from '../../src/ring/types';
import { CAM_CAPS } from '../fakes/camera';
import { AI_LABEL } from '../../src/screens/eventInfo';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';

const origRect = HTMLElement.prototype.getBoundingClientRect;
beforeEach(() => {
  // jsdom has no layout: chips sit in one row on top, list rows stack below.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const rows = Array.from(document.querySelectorAll('.hist-row'));
    const i = rows.indexOf(this);
    const top = i >= 0 ? 200 + i * 150 : 0;
    const chips = Array.from(document.querySelectorAll('.hist-chip'));
    const left = chips.indexOf(this) * 300;
    return { left, top, width: 280, height: 100, right: left + 280, bottom: top + 100, x: left, y: top } as DOMRect;
  };
});
afterEach(() => { cleanup(); vi.useRealTimers(); HTMLElement.prototype.getBoundingClientRect = origRect; });

const ev = (over: Partial<RingEvent> = {}): RingEvent => ({
  id: 'e1', cameraId: 1, cameraName: 'Front door', kind: 'motion', person: false, createdAt: new Date(2026, 9, 23, 14, 5), hasRecording: true, ...over,
});

describe('label and icon mapping', () => {
  const table: Array<[Partial<RingEvent>, string, keyof typeof ICONS]> = [
    [{ kind: 'ding' }, 'Doorbell', 'alerts'],
    [{ kind: 'motion', person: true }, 'Person', 'person'],
    [{ kind: 'motion' }, 'Motion', 'motion'],
    [{ kind: 'on_demand' }, 'Live view', 'liveView'],
    [{ kind: 'other_thing' }, 'Other_thing', 'event'],
  ];
  for (const [over, label, icon] of table) {
    it(label, () => {
      expect(eventLabel(ev(over))).toBe(label);
      expect(eventIcon(ev(over))).toBe(icon);
    });
  }
});

describe('formatEventTime', () => {
  const now = new Date(2026, 9, 23, 16, 0); // Fri 23 Oct 2026
  it('today', () => expect(formatEventTime(new Date(2026, 9, 23, 14, 5), now)).toBe('Today 14:05'));
  it('yesterday', () => expect(formatEventTime(new Date(2026, 9, 22, 9, 12), now)).toBe('Yesterday 09:12'));
  it('older', () => expect(formatEventTime(new Date(2026, 9, 21, 18, 30), now)).toBe('Wed 21 Oct, 18:30'));
  it('just after midnight is 00:xx', () => expect(formatEventTime(new Date(2026, 9, 23, 0, 7), now)).toBe('Today 00:07'));
});

const cam = (id: number, name: string): Camera => ({
  id, name, kind: 'stickup_cam', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'cameraFilled', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS,
});

function mkEvents(n: number, camId = 1, prefix = 'e'): RingEvent[] {
  const out: RingEvent[] = [];
  for (let i = 0; i < n; i++) out.push(ev({ id: prefix + i, cameraId: camId, createdAt: new Date(2026, 9, 23, 12, 0, 0, 0 - i * 1000 * 60) }));
  return out;
}

/** The item's `cv`: `description: undefined` leaves `short_description` out, as old cached pages do. */
function cvOf(e: RingEvent): { [k: string]: unknown } {
  const cv: { [k: string]: unknown } = {};
  if (e.person) cv.detection_type = 'human';
  if (e.description !== undefined) cv.short_description = e.description;
  return cv;
}

function setup(pages: Array<RingEvent[] | Error>, opts: { cameras?: Camera[]; cameraId?: number } = {}) {
  const cameras = opts.cameras || [cam(1, 'Front door')];
  let call = 0;
  const request = vi.fn(async (u: string) => {
    const p = pages[Math.min(call++, pages.length - 1)];
    if (p instanceof Error) throw p;
    const camId = Number((/devices\/(\d+)\?/.exec(u) || [])[1]);
    return {
      items: p.filter((e) => e.cameraId === camId).map((e) => ({
        event_id: e.id, event_type: e.kind, start_time: e.createdAt.toISOString(),
        recording_status: e.hasRecording ? 'ready' : 'none', cv: cvOf(e),
      })),
      pagination_key: 'k' + call,
    };
  });
  const snapshots = { get: vi.fn(() => null), hasFailed: () => false, refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
  const ctx = { client: { request }, locations: [], cameras, snapshots } as unknown as AppContextValue;
  const pushed: Route[] = [];
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack
        initial={{ name: 'history', cameraId: opts.cameraId }}
        render={(route, active) => {
          if (route.name === 'history') return <History active={active} cameraId={route.cameraId} />;
          pushed.push(route);
          return null;
        }}
      />
    </AppContext.Provider>,
  );
  return { r, request, pushed };
}
const flush = async () => { await act(async () => { await new Promise((res) => setTimeout(res, 0)); }); };
// Task 19: OK squashes the row for 90 ms before its action runs.
const key = async (code: number) => { await act(async () => { fireEvent.keyDown(document, { keyCode: code }); }); if (code === 13) await afterPress(); };
const click = async (el: Element) => { await act(async () => { fireEvent.click(el); }); await afterPress(); };

describe('History', () => {
  it('lists events; No recording rows ignore OK, others push the player', async () => {
    const events = [ev({ id: 'a', hasRecording: false }), ev({ id: 'b', createdAt: new Date(2026, 9, 23, 11, 0) })];
    const { r, pushed } = setup([events]);
    await flush();
    expect(r.container.querySelectorAll('.hist-row').length).toBe(2);
    expect(r.container.textContent).toContain('No recording');
    await key(40); // from the filter row to the first list row (a)
    await key(13);
    expect(pushed).toEqual([]);
    await key(40);
    await key(13);
    expect(pushed).toEqual([{ name: 'player', eventId: 'b' }]);
  });

  it('calls loadMore when focus gets within the last 3 rows', async () => {
    const { r, request } = setup([mkEvents(8), mkEvents(3, 1, 'f')]);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    await key(40); // row 1
    for (let i = 0; i < 4; i++) await key(40); // row 5 of 8: not yet near the end
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    await key(40); // row 6 of 8 = within the last 3
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    expect(r.container.querySelectorAll('.hist-row').length).toBe(11);
  });

  it('shows a retryable message when every camera fails', async () => {
    const { r, request } = setup([new Error('offline'), mkEvents(7)]);
    await flush();
    expect(r.container.textContent).toContain('Could not load history.');
    await click(r.getByText('Try again'));
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    expect(r.container.querySelectorAll('.hist-row').length).toBe(7);
  });

  // Task 19: a re-render during a load (say, as the screen closes) must not mount a half page.
  it('rows appear only when a load has finished, sorted, never mid-load', async () => {
    const cams = [cam(1, 'Front door'), cam(2, 'Garden')];
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => { release = res; });
    const page = (id: string, camId: number, min: number) => ({ event_id: id, event_type: 'motion', start_time: new Date(2026, 9, 23, 12, min).toISOString(), recording_status: 'ready', cv: {} });
    const request = vi.fn(async (u: string) => {
      if (u.indexOf('devices/2?') >= 0) {
        await gate;
        return { items: [page('g1', 2, 30)], pagination_key: null };
      }
      return { items: [page('f1', 1, 10)], pagination_key: null };
    });
    const snapshots = { get: vi.fn(() => null), hasFailed: () => false, refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    const ctx = { client: { request }, locations: [], cameras: cams, snapshots } as unknown as AppContextValue;
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'history' }} render={(route, active) => <History active={active} />} />
      </AppContext.Provider>,
    );
    await flush(); // camera 1 has answered; camera 2 has not
    await click(r.container.querySelector('#hist-cam-1')!); // a re-render mid-load
    await click(r.container.querySelector('#hist-all')!);
    expect(r.container.querySelectorAll('.hist-row').length).toBe(0);
    release();
    await flush();
    await flush();
    const labels = Array.from(r.container.querySelectorAll('.hist-meta')).map((e) => e.textContent);
    expect(labels.length).toBe(2);
    expect(labels[0]).toContain('Garden'); // 12:30 before 12:10
  });

  it('a page that finishes while the list is inactive (under the player, or closing) shows on return', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((res) => { release = res; });
    const request = vi.fn(async () => {
      await gate;
      return { items: [{ event_id: 'a1', event_type: 'motion', start_time: new Date(2026, 9, 23, 12).toISOString(), recording_status: 'ready', cv: {} }], pagination_key: 'more' };
    });
    const snapshots = { get: vi.fn(() => null), hasFailed: () => false, refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    const ctx = { client: { request }, locations: [], cameras: [cam(1, 'Front door')], snapshots } as unknown as AppContextValue;
    let router: Router | null = null;
    function Grab() { router = useRouter(); return null; }
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'history' }} render={(route, active) => (route.name === 'history' ? <><Grab /><History active={active} /></> : null)} />
      </AppContext.Provider>,
    );
    act(() => router!.push({ name: 'player', eventId: 'x' }));
    release();
    await flush();
    await flush();
    expect(r.container.querySelectorAll('.hist-row').length).toBe(0); // parked while inactive
    expect(request).toHaveBeenCalledTimes(1); // and no "keep loading" while inactive
    act(() => router!.pop());
    await flush();
    expect(r.container.querySelectorAll('.hist-row').length).toBe(1);
  });

  it('stops asking for more once every camera has ended', async () => {
    const request = vi.fn(async () => ({ items: [{ event_id: 'a1', event_type: 'motion', start_time: new Date(2026, 9, 23, 12).toISOString(), recording_status: 'ready', cv: {} }], pagination_key: null }));
    const snapshots = { get: vi.fn(() => null), hasFailed: () => false, refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    const ctx = { client: { request }, locations: [], cameras: [cam(1, 'Front door')], snapshots } as unknown as AppContextValue;
    render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'history' }} render={(route, active) => (route.name === 'history' ? <History active={active} /> : null)} />
      </AppContext.Provider>,
    );
    await flush();
    await flush();
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('a camera that failed once is tried again even when the others had nothing new (not the end)', async () => {
    let bCalls = 0;
    const request = vi.fn(async (u: string) => {
      if (u.indexOf('/devices/2?') > 0) {
        bCalls++;
        if (bCalls === 1) throw new RingHttpError(500, null);
        return { items: [{ event_id: 'b1', event_type: 'motion', start_time: new Date(2026, 9, 23, 11).toISOString(), recording_status: 'ready', cv: {} }], pagination_key: null };
      }
      return { items: [], pagination_key: null };
    });
    const snapshots = { get: vi.fn(() => null), hasFailed: () => false, refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    const ctx = { client: { request }, locations: [], cameras: [cam(1, 'Front door'), cam(2, 'Garden')], snapshots } as unknown as AppContextValue;
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'history' }} render={(route, active) => (route.name === 'history' ? <History active={active} /> : null)} />
      </AppContext.Provider>,
    );
    for (let i = 0; i < 6; i++) await flush();
    expect(bCalls).toBe(2);
    expect(r.container.querySelectorAll('.hist-row').length).toBe(1);
  });

  it('filters by camera', async () => {
    const cams = [cam(1, 'Front door'), cam(2, 'Garden')];
    const { r } = setup([[ev({ id: 'x', cameraId: 1 }), ev({ id: 'y', cameraId: 2, cameraName: 'Garden' })]], { cameras: cams });
    await flush();
    expect(r.container.querySelectorAll('.hist-row').length).toBe(2);
    await click(r.container.querySelector('#hist-cam-2')!);
    await flush();
    expect(r.container.querySelectorAll('.hist-row').length).toBe(1);
    await click(r.container.querySelector('#hist-all')!);
    await flush();
    expect(r.container.querySelectorAll('.hist-row').length).toBe(2);
  });
});

// Ring's AI description: a second line under the meta, `Ring AI` then the text. Synthetic text only.
describe('History: Ring AI descriptions', () => {
  it('a row with a description shows the label and the text on one line', async () => {
    const { r } = setup([[ev({ id: 'a', description: 'A synthetic courier leaves a parcel.' })]]);
    await flush();
    const row = r.container.querySelector('.hist-row')!;
    expect(row.classList.contains('hist-row-ai')).toBe(true);
    const lines = row.querySelectorAll('.hist-desc');
    expect(lines.length).toBe(1);
    expect(lines[0].querySelector('.hist-ai')!.textContent).toBe(AI_LABEL);
    expect(lines[0].textContent).toBe('Ring AI A synthetic courier leaves a parcel.');
    // The meta line is untouched.
    expect(row.querySelector('.hist-meta')!.textContent).toBe('Front door, ' + formatEventTime(new Date(2026, 9, 23, 14, 5)));
  });

  it('no description (absent, null, empty or whitespace) adds no line and no label', async () => {
    const events = [
      ev({ id: 'a' }),
      ev({ id: 'b', description: null }),
      ev({ id: 'c', description: '' }),
      ev({ id: 'd', description: '  \n\t ' }),
    ];
    const { r } = setup([events]);
    await flush();
    const rows = r.container.querySelectorAll('.hist-row');
    expect(rows.length).toBe(4);
    for (const row of Array.from(rows)) {
      expect(row.className).toBe('hist-row');
      expect(row.querySelector('.hist-desc')).toBeNull();
      expect(row.textContent).not.toContain(AI_LABEL);
      expect(row.textContent).not.toMatch(/null|undefined/);
    }
  });

  it('markup in a description shows as the literal characters', async () => {
    const { r } = setup([[ev({ id: 'a', description: '<b>x</b> & <img src=y>' })]]);
    await flush();
    const line = r.container.querySelector('.hist-desc')!;
    expect(line.textContent).toBe('Ring AI <b>x</b> & <img src=y>');
    expect(line.querySelector('b')).toBeNull();
    expect(line.querySelector('img')).toBeNull();
  });

  it('focus and paging are unchanged when rows carry descriptions', async () => {
    const withText = (list: RingEvent[]) => list.map((e) => ({ ...e, description: 'Synthetic description ' + e.id }));
    const { r, request, pushed } = setup([withText(mkEvents(8)), withText(mkEvents(3, 1, 'f'))]);
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    await key(40); // row 1
    for (let i = 0; i < 4; i++) await key(40); // row 5 of 8
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    await key(40); // row 6 of 8 = within the last 3
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    expect(r.container.querySelectorAll('.hist-row').length).toBe(11);
    expect(r.container.querySelectorAll('.hist-desc').length).toBe(11);
    await key(13);
    expect(pushed).toEqual([{ name: 'player', eventId: 'e5' }]);
  });
});

describe('History row layout (from app.css; jsdom has no layout)', () => {
  let sheet: CSSStyleSheet;
  let el: HTMLStyleElement;
  beforeAll(() => {
    el = document.createElement('style');
    el.textContent = readFileSync('src/ui/app.css', 'utf8');
    document.head.appendChild(el);
    sheet = el.sheet as CSSStyleSheet;
  });
  afterAll(() => el.remove());
  const rules = (sel: string): CSSStyleDeclaration[] =>
    (Array.prototype.slice.call(sheet.cssRules) as CSSStyleRule[])
      .filter((r) => r.selectorText && r.selectorText.split(',').map((s) => s.trim()).indexOf(sel) >= 0)
      .map((r) => r.style);
  const rule = (sel: string): CSSStyleDeclaration => {
    const all = rules(sel);
    if (!all.length) throw new Error('no rule for ' + sel);
    return all[all.length - 1];
  };
  const px = (v: string) => {
    expect(v).toMatch(/^-?\d+(\.\d+)?px$|^0$/);
    return parseFloat(v);
  };

  it('every row keeps the fixed 132px height, with or without a description', () => {
    expect(rule('.hist-row').getPropertyValue('height')).toBe('132px');
    for (const r of rules('.hist-row-ai')) expect(r.getPropertyValue('height')).toBe('');
  });

  it("a row's three lines fit its content box, so the visible row count is unchanged", () => {
    const row = rule('.hist-row');
    const border = px((/(\d+px)/.exec(row.getPropertyValue('border')) || [])[1] || '');
    const content = px(row.getPropertyValue('height')) - px(row.getPropertyValue('padding-top')) - px(row.getPropertyValue('padding-bottom')) - 2 * border;
    const label = rule('.hist-row-ai .hist-label');
    const meta = rule('.hist-row-ai .hist-meta');
    const desc = rule('.hist-desc');
    const used = px(label.getPropertyValue('line-height'))
      + px(meta.getPropertyValue('margin-top')) + px(meta.getPropertyValue('line-height'))
      + px(desc.getPropertyValue('margin-top')) + px(desc.getPropertyValue('line-height'));
    expect(used).toBeLessThanOrEqual(content);
  });

  it('the description is one line with an ellipsis, in the meta colour, at the meta size', () => {
    const desc = rule('.hist-desc');
    expect(desc.getPropertyValue('white-space')).toBe('nowrap');
    expect(desc.getPropertyValue('overflow')).toBe('hidden');
    expect(desc.getPropertyValue('text-overflow')).toBe('ellipsis');
    expect(desc.getPropertyValue('color')).toBe('var(--text-2)');
    expect(px(desc.getPropertyValue('font-size'))).toBeGreaterThanOrEqual(28);
    expect(rule('.hist-ai').getPropertyValue('color')).toBe('var(--accent)');
  });
});
