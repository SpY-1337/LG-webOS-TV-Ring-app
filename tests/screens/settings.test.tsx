// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { App } from '../../src/app/App';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { RingClient } from '../../src/ring/client';
import { TokenStore } from '../../src/ring/tokenStore';
import { accept } from '../../src/legal/acceptance';
import { ICONS } from '../../src/ui/icons';
import { ScreenStack } from '../../src/ui/router';
import { Settings, COPYRIGHT_LINE, ABOUT_NOTE, MULTIVIEW_NOTE, MSG_LOGOUT } from '../../src/screens/Settings';
import { afterPress } from '../motionHelpers';

beforeEach(() => {
  localStorage.clear();
  accept();
  delete document.documentElement.dataset.theme;
  vi.stubGlobal('__FLAVOR__', 'legacy');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
// Task 19: a click (OK) squashes for 90 ms before its action runs.
const click = async (el: Element) => { act(() => { fireEvent.click(el); }); await afterPress(); };

function mount(client: Pick<RingClient, 'logout'>) {
  const ctx = { client, locations: [], cameras: [] } as unknown as AppContextValue;
  return render(
    <AppContext.Provider value={ctx}>
      <ScreenStack initial={{ name: 'settings' }} render={(_r, active) => <Settings active={active} />} />
    </AppContext.Provider>,
  );
}
const checked = (r: { container: Element }) =>
  Array.from(r.container.querySelectorAll<Element>('.set-opt')).filter((e: Element) => e.textContent!.indexOf(ICONS.check) >= 0).map((e: Element) => e.textContent!.replace(ICONS.check, '').trim());

describe('Settings', () => {
  it('shows Dark checked by default; choosing Light applies it and moves the check', async () => {
    const r = mount({ logout: vi.fn() });
    expect(checked(r)).toEqual(['Dark']);
    await click(r.getByText('Light'));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(checked(r)).toEqual(['Light']);
    await click(r.getByText('Dark'));
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(checked(r)).toEqual(['Dark']);
  });

  it('reopening Settings shows Light checked', async () => {
    const a = mount({ logout: vi.fn() });
    await click(a.getByText('Light'));
    cleanup();
    const b = mount({ logout: vi.fn() });
    expect(checked(b)).toEqual(['Light']);
  });

  it('shows the about section with the exact notes and the flavor version', () => {
    const r = mount({ logout: vi.fn() });
    expect(ABOUT_NOTE).toBe('This is an unofficial app. It is not made by, endorsed by or connected to Ring LLC or Amazon. It uses Ring\'s private API, which may change or stop working at any time.');
    expect(MULTIVIEW_NOTE).toBe("Multi-view depends on your TV's hardware. Some cameras may update slowly. Newer TVs may play them more smoothly.");
    const text = r.container.textContent!;
    expect(text).toContain(ABOUT_NOTE);
    expect(text).toContain(MULTIVIEW_NOTE);
    expect(text).toContain('Ring for LG TV');
    expect(text).toContain('1.0.0 (legacy)');
    expect(text).toContain(COPYRIGHT_LINE);
    expect(COPYRIGHT_LINE).toBe('© 2026 SpY. All rights reserved. Unauthorised copying, modification, redistribution or rebranding is prohibited except as permitted by law.');
    expect(text).toContain(ICONS.ringLogo);
  });

  it('Log out asks first; No does nothing, Yes logs out', async () => {
    const logout = vi.fn();
    const r = mount({ logout });
    await click(r.getByText('Log out'));
    expect(r.getByText(MSG_LOGOUT).textContent).toBe('Log out of Ring on this TV?');
    await click(r.getByText('No'));
    expect(logout).not.toHaveBeenCalled();
    await click(r.getByText('Log out'));
    await click(r.getByText('Yes'));
    await flush();
    expect(logout).toHaveBeenCalledTimes(1);
  });
});

describe('Settings inside the app', () => {
  it('Log out clears the saved login, drops the access token and lands on Login with every screen gone', async () => {
    const tokens = new TokenStore();
    tokens.saveRefreshToken('rt');
    const refresh = vi.fn(async () => 'access');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      status: 200, ok: true,
      text: async () => (String(url).indexOf('ring_devices') >= 0 ? JSON.stringify({ doorbots: [{ id: 1, description: 'Front door', kind: 'lpd_v2', location_id: 'L1' }] }) : String(url).indexOf('locations') >= 0 ? JSON.stringify({ user_locations: [{ location_id: 'L1', name: 'Home' }] }) : '[]'),
      blob: async () => new Blob(['x']),
    })));
    const client = new RingClient({ tokens, refresh });
    const poller = { start: vi.fn(), stop: vi.fn(), onDoorbell: vi.fn(() => () => {}) };
    const r = render(<App client={client} tokens={tokens} dingPoller={poller as any} />);
    await flush();
    await click(r.getByText('Settings'));
    await click(r.getByText('Log out'));
    await click(r.getByText('Yes'));
    await flush();
    expect(tokens.getRefreshToken()).toBeNull();
    expect(r.getByText('Log in')).toBeTruthy();
    expect(r.queryByText('Front door')).toBeNull();
    expect(r.container.querySelectorAll('.screen').length).toBe(1);
    // the client no longer works from its in-memory access token
    const before = refresh.mock.calls.length;
    await client.request('https://api.ring.com/clients_api/ring_devices').catch(() => {});
    expect(refresh.mock.calls.length).toBe(before + 1);
  });
});

describe('Settings → Doorbell lights', () => {
  it('has a Doorbell lights entry that says it works with Philips Hue and opens its page', async () => {
    let top = '';
    const ctx = { client: { logout: vi.fn() }, locations: [], cameras: [] } as unknown as AppContextValue;
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack
          initial={{ name: 'settings' }}
          render={(route, active) => {
            if (active) top = route.name;
            return route.name === 'settings' ? <Settings active={active} /> : <div>{route.name}</div>;
          }}
        />
      </AppContext.Provider>,
    );
    const text = r.container.textContent!;
    expect(text).toContain('Doorbell lights');
    expect(text).toContain('Works with Philips Hue');
    await click(r.container.querySelector('#set-hue')!);
    expect(top).toBe('hue');
  });
});
