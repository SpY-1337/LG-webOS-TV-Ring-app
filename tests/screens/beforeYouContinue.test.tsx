// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { App } from '../../src/app/App';
import { accept, hasAccepted } from '../../src/legal/acceptance';
import { afterExit, afterPress } from '../motionHelpers';

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
// Task 19: a click (OK) squashes for 90 ms before its action; Back's screen exits for 150 ms.
const click = async (el: Element) => { act(() => { fireEvent.click(el); }); await afterPress(); };
const key = async (code: number) => { act(() => { fireEvent.keyDown(document, { keyCode: code }); }); if (code === 461) await afterExit(); };
const BACK = 461;

function fakeClient() {
  return {
    reset: vi.fn(),
    refreshAccess: vi.fn(async () => 'a'),
    registerSession: vi.fn(async () => {}),
    request: vi.fn(async (url: string) => {
      if (url.indexOf('ring_devices') >= 0) return { doorbots: [{ id: 1, description: 'Front door', kind: 'lpd_v2', location_id: 'L1' }], stickup_cams: [] };
      if (url.indexOf('dings') >= 0) return [];
      if (url.indexOf('snapshots') >= 0) return new Blob(['x']);
      return { user_locations: [{ location_id: 'L1', name: 'Home' }] };
    }),
    onLoggedOut: vi.fn(() => () => {}),
  } as any;
}
const tokens = (t: string | null) => ({ getRefreshToken: () => t }) as any;
const poller = { start: vi.fn(), stop: vi.fn(), onDoorbell: vi.fn(() => () => {}) } as any;

describe('Before You Continue gate', () => {
  it('shows before Login when not accepted, with the exact copy', () => {
    const r = render(<App client={fakeClient()} tokens={tokens(null)} dingPoller={poller} />);
    expect(r.getByText('Before You Continue')).toBeTruthy();
    expect(r.getByText('Unofficial Ring App for LG Smart TVs')).toBeTruthy();
    const t = r.container.textContent!;
    for (const s of [
      'This application is independently developed and is not affiliated with Ring, Amazon, or LG.',
      'Not a primary security system. Live feeds and alerts may be delayed, interrupted, or unavailable.',
      'Service availability is not guaranteed. Ring may change its services at any time, causing this app to stop working.',
      'Account security. Your TV may store a session token to keep you signed in. Sign out on shared devices.',
      'I have read and agree to the Terms of Service and understand the risks of using this unofficial application.',
      'Read Terms of Service', 'Read Privacy Notice', 'I Agree & Continue', 'Decline & Exit',
    ]) expect(t).toContain(s);
    expect(r.queryByText('Log in to Ring')).toBeNull();
  });

  it('the four points cascade in, each with its index (Task 19)', () => {
    const r = render(<App client={fakeClient()} tokens={tokens(null)} dingPoller={poller} />);
    const points = Array.from(r.container.querySelectorAll('.byc-point')) as HTMLElement[];
    expect(points.length).toBe(4);
    expect(points.map((p) => p.classList.contains('cascade'))).toEqual([true, true, true, true]);
    expect(points.map((p) => p.style.getPropertyValue('--i'))).toEqual(['0', '1', '2', '3']);
  });

  it('shows before a logged-in Dashboard too, without calling Ring', () => {
    const client = fakeClient();
    const r = render(<App client={client} tokens={tokens('rt')} dingPoller={poller} />);
    expect(r.getByText('Before You Continue')).toBeTruthy();
    expect(client.refreshAccess).not.toHaveBeenCalled();
  });

  it('is skipped when already accepted', () => {
    accept();
    const r = render(<App client={fakeClient()} tokens={tokens(null)} dingPoller={poller} />);
    expect(r.queryByText('Before You Continue')).toBeNull();
    expect(r.getByText('Log in to Ring')).toBeTruthy();
  });

  it('Continue is disabled until the box is ticked; ticking then agreeing stores acceptance and goes to Login', async () => {
    const r = render(<App client={fakeClient()} tokens={tokens(null)} dingPoller={poller} />);
    const cont = r.getByText('I Agree & Continue');
    expect(cont.getAttribute('aria-disabled')).toBe('true');
    await click(cont);
    expect(hasAccepted()).toBe(false);
    const box = r.getByRole('checkbox');
    expect(box.getAttribute('aria-checked')).toBe('false');
    await click(box);
    expect(box.getAttribute('aria-checked')).toBe('tr' + 'ue');
    expect(cont.getAttribute('aria-disabled')).toBeNull();
    await click(cont);
    expect(hasAccepted()).toBe(true);
    expect(r.getByText('Log in to Ring')).toBeTruthy();
  });

  it('with a saved login, agreeing continues straight to the Dashboard', async () => {
    const r = render(<App client={fakeClient()} tokens={tokens('rt')} dingPoller={poller} />);
    await click(r.getByRole('checkbox'));
    await click(r.getByText('I Agree & Continue'));
    await flush();
    expect(r.getByText('Front door')).toBeTruthy();
  });

  it('Decline & Exit closes the window', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    const r = render(<App client={fakeClient()} tokens={tokens(null)} dingPoller={poller} />);
    await click(r.getByText('Decline & Exit'));
    expect(close).toHaveBeenCalled();
    expect(hasAccepted()).toBe(false);
  });

  it('Read buttons open the reader; Back returns to the gate with the tick kept', async () => {
    const r = render(<App client={fakeClient()} tokens={tokens(null)} dingPoller={poller} />);
    await click(r.getByRole('checkbox'));
    await click(r.getByText('Read Terms of Service'));
    expect(r.getByText('TERMS OF SERVICE & LIABILITY DISCLAIMER')).toBeTruthy();
    await key(BACK);
    await click(r.getByText('Read Privacy Notice'));
    expect(r.getByText('PRIVACY NOTICE')).toBeTruthy();
    await key(BACK);
    expect(r.getByRole('checkbox').getAttribute('aria-checked')).toBe('tr' + 'ue');
  });
});
