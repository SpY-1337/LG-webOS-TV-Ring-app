// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { accept } from '../../src/legal/acceptance';
import { App } from '../../src/app/App';
import { useApp } from '../../src/app/AppContext';
import { LoggedOutError } from '../../src/ring/types';
import { createLoginHolder, LOGIN_IN_SERVICE_KEY, LoginNotKeptError } from '../../src/ring/loginHolder';
import { afterPress } from '../motionHelpers';
import { rememberEvents, findEvent } from '../../src/screens/eventInfo';

beforeEach(() => accept());
afterEach(cleanup);

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const DEVICES = {
  doorbots: [{ id: 1, description: 'Front door', kind: 'lpd_v2', location_id: 'L1' }],
  stickup_cams: [{ id: 2, description: 'Garden', kind: 'stickup_cam_mini', location_id: 'L1' }],
};

function fakeClient(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let loggedOut: (() => void) | null = null;
  const client: any = {
    calls,
    reset: vi.fn(),
    refreshAccess: vi.fn(async () => { calls.push('refresh'); return 'access'; }),
    registerSession: vi.fn(async () => { calls.push('session'); }),
    request: vi.fn(async (url: string) => {
      if (url.indexOf('snapshots') >= 0) return new Blob(['x']); // the dashboard's snapshot fetches
      if (url.indexOf('dings') >= 0) return []; // the doorbell poller
      calls.push(url.indexOf('ring_devices') >= 0 ? 'devices' : 'locations');
      return url.indexOf('ring_devices') >= 0 ? DEVICES : { user_locations: [{ location_id: 'L1', name: 'Home' }] };
    }),
    onLoggedOut: vi.fn((cb: () => void) => { loggedOut = cb; return () => { loggedOut = null; }; }),
    fireLoggedOut: () => act(() => { if (loggedOut) loggedOut(); }),
    ...over,
  };
  return client;
}

const tokens = (t: string | null) => ({ getRefreshToken: () => t }) as any;

describe('App startup', () => {
  it('with no saved login shows the login screen without calling Ring', () => {
    const client = fakeClient();
    const r = render(<App client={client} tokens={tokens(null)} />);
    expect(r.getByText('Log in')).toBeTruthy();
    expect(client.refreshAccess).not.toHaveBeenCalled();
  });

  it('with a saved login: loading, then refresh, session, devices, then the dashboard', async () => {
    const client = fakeClient();
    const r = render(<App client={client} tokens={tokens('rt')} />);
    expect(r.getByText('Connecting to Ring…')).toBeTruthy();
    await flush();
    expect(client.calls).toEqual(['refresh', 'session', 'devices', 'locations']);
    expect(r.getByText('Front door')).toBeTruthy();
    expect(r.getByText('Garden')).toBeTruthy();
  });

  it('LoggedOutError during startup goes to login', async () => {
    const client = fakeClient({ refreshAccess: vi.fn(async () => { throw new LoggedOutError(); }) });
    const r = render(<App client={client} tokens={tokens('rt')} />);
    await flush();
    expect(r.getByText('Log in')).toBeTruthy();
  });

  it('a network failure shows a message and Try again retries', async () => {
    let fail = true;
    const client = fakeClient({
      refreshAccess: vi.fn(async () => { if (fail) throw new TypeError('Failed to fetch'); return 'access'; }),
    });
    const r = render(<App client={client} tokens={tokens('rt')} />);
    await flush();
    expect(r.getByRole('alert').textContent).toBe("Could not reach Ring. Check the TV's internet connection and try again.");
    fail = false;
    fireEvent.click(r.getByText('Try again'));
    await afterPress(); // Task 19: the press squash comes first
    await flush();
    expect(r.getByText('Front door')).toBeTruthy();
  });

  it('being logged out later (anywhere) returns to login', async () => {
    const client = fakeClient();
    const r = render(<App client={client} tokens={tokens('rt')} />);
    await flush();
    client.fireLoggedOut();
    expect(r.getByText('Log in')).toBeTruthy();
    expect(r.queryByText('Front door')).toBeNull();
  });

  it('logging out forgets the remembered event descriptions', async () => {
    const client = fakeClient();
    render(<App client={client} tokens={tokens('rt')} />);
    await flush();
    rememberEvents([{ id: 'ev1', cameraId: 1, cameraName: 'Front door', kind: 'motion', person: false, createdAt: new Date(), hasRecording: true, description: 'A person' }]);
    client.fireLoggedOut();
    expect(findEvent('ev1')).toBeNull();
  });

  it('a successful login loads the devices and opens the dashboard', async () => {
    const client = fakeClient();
    const startLogin = vi.fn(async () => ({ kind: 'ok' as const }));
    const r = render(<App client={client} tokens={tokens(null)} auth={{ startLogin }} />);
    const [email, password] = Array.prototype.slice.call(r.container.querySelectorAll('input')) as HTMLInputElement[];
    email.value = 'mum@example.co.uk';
    fireEvent.input(email);
    password.value = 'secret';
    fireEvent.input(password);
    fireEvent.click(r.getByText('Log in'));
    await afterPress(); // Task 19: the press squash comes first
    await flush();
    expect(client.calls).toEqual(['refresh', 'session', 'devices', 'locations']);
    expect(r.getByText('Front door')).toBeTruthy();
  });

  it('final review I3: a new login the service did not take is kept: the "could not keep" screen, and Try again hands it over (no second login)', async () => {
    let answer: 'none' | 'not-kept' | 'held' = 'none';
    const holder = {
      kind: 'service',
      hasLogin: vi.fn(async () => {
        if (answer === 'not-kept') throw new LoginNotKeptError('STORE_FAILED');
        return answer === 'held';
      }),
    } as any;
    const client = fakeClient();
    // oauth reports ok when the login is safe on the TV (loginHolder kept it in ring.auth).
    const startLogin = vi.fn(async () => { answer = 'not-kept'; return { kind: 'ok' as const }; });
    const r = render(<App client={client} loginHolder={Promise.resolve(holder)} auth={{ startLogin }} />);
    await flush();
    const [email, password] = Array.prototype.slice.call(r.container.querySelectorAll('input')) as HTMLInputElement[];
    email.value = 'mum@example.co.uk';
    fireEvent.input(email);
    password.value = 'secret';
    fireEvent.input(password);
    fireEvent.click(r.getByText('Log in'));
    await afterPress();
    await flush();
    expect(r.getByRole('alert').textContent).toBe('This TV could not keep your Ring login (STORE_FAILED). Nothing was lost. Try again.');
    expect(r.queryByText('Log in')).toBeNull();
    expect(client.refreshAccess).not.toHaveBeenCalled();
    answer = 'held';
    fireEvent.click(r.getByText('Try again'));
    await afterPress();
    await flush();
    expect(r.getByText('Front door')).toBeTruthy();
    expect(startLogin).toHaveBeenCalledTimes(1);
  });

  it('AppContext exposes cameras and reloadDevices', async () => {
    const client = fakeClient();
    let seen: ReturnType<typeof useApp> | null = null;
    function Spy() { seen = useApp(); return null; }
    render(<App client={client} tokens={tokens('rt')}><Spy /></App>);
    await flush();
    expect(seen!.cameras.map((c) => c.name)).toEqual(['Front door', 'Garden']);
    expect(seen!.locations.length).toBe(1);
    expect(seen!.client).toBe(client);
    await act(() => seen!.reloadDevices());
    expect(client.calls.filter((c: string) => c === 'devices').length).toBe(2);
  });

  it('reloadDevices: an older answer never replaces a newer one', async () => {
    const answers: Array<(v: unknown) => void> = [];
    let hold = false;
    const client = fakeClient();
    const plain = client.request;
    client.request = vi.fn((url: string) => {
      if (hold && url.indexOf('ring_devices') >= 0) return new Promise((resolve) => answers.push(resolve));
      return plain(url);
    });
    let seen: ReturnType<typeof useApp> | null = null;
    function Spy() { seen = useApp(); return null; }
    render(<App client={client} tokens={tokens('rt')}><Spy /></App>);
    await flush();
    hold = true;
    const older = seen!.reloadDevices();
    const newer = seen!.reloadDevices();
    const renamed = (name: string) => ({ ...DEVICES, stickup_cams: [{ ...DEVICES.stickup_cams[0], description: name }] });
    // The newer reload answers first, then the older one, with what Ring said before the change.
    await act(async () => { answers[1](renamed('Garden (new)')); await newer; });
    expect(seen!.cameras.map((c) => c.name)).toEqual(['Front door', 'Garden (new)']);
    await act(async () => { answers[0](renamed('Garden (old)')); await older; });
    expect(seen!.cameras.map((c) => c.name)).toEqual(['Front door', 'Garden (new)']);
    // A later reload still shows.
    hold = false;
    await act(() => seen!.reloadDevices());
    expect(seen!.cameras.map((c) => c.name)).toEqual(['Front door', 'Garden']);
  });

  it('without the test override: Loading until the login holder answers, then Login or the session', async () => {
    const none = { kind: 'service', hasLogin: vi.fn(async () => false) } as any;
    const client = fakeClient();
    const r = render(<App client={client} loginHolder={Promise.resolve(none)} />);
    expect(r.getByText('Connecting to Ring…')).toBeTruthy();
    await flush();
    expect(r.getByText('Log in')).toBeTruthy();
    expect(client.refreshAccess).not.toHaveBeenCalled();
    cleanup();

    const held = { kind: 'service', hasLogin: vi.fn(async () => true) } as any;
    const client2 = fakeClient();
    const r2 = render(<App client={client2} loginHolder={Promise.resolve(held)} />);
    await flush();
    expect(client2.calls).toEqual(['refresh', 'session', 'devices', 'locations']);
    expect(r2.getByText('Front door')).toBeTruthy();
  });

  it('the login holder failing to answer shows a message, and Try again asks it again', async () => {
    let fail = true;
    const holder = { kind: 'service', hasLogin: vi.fn(async () => { if (fail) throw new Error('TIMEOUT'); return true; }) } as any;
    const client = fakeClient();
    const r = render(<App client={client} loginHolder={Promise.resolve(holder)} />);
    await flush();
    expect(r.getByRole('alert').textContent).toBe("Could not reach Ring. Check the TV's internet connection and try again.");
    fail = false;
    fireEvent.click(r.getByText('Try again'));
    await afterPress();
    await flush();
    expect(holder.hasLogin).toHaveBeenCalledTimes(2);
    expect(r.getByText('Front door')).toBeTruthy();
  });

  it('the login is in the service and the service is down: Loading (never Login), no refresh, retries until it answers', async () => {
    localStorage.setItem(LOGIN_IN_SERVICE_KEY, 'true');
    let up = false;
    const api: any = {
      ping: vi.fn(async () => up),
      hasLogin: vi.fn(async () => ({ hasLogin: true, hardwareId: 'hw-1', releasing: false })),
      adoptLogin: vi.fn(), access: vi.fn(), releaseLogin: vi.fn(), confirmRelease: vi.fn(), cancelRelease: vi.fn(), logout: vi.fn(),
    };
    const client = fakeClient();
    const holder = createLoginHolder({ api, sleep: () => new Promise<void>((r) => setTimeout(r, 1)) });
    const r = render(<App client={client} loginHolder={holder} />);
    for (let i = 0; i < 5; i++) await flush();
    expect(r.getByText('Connecting to Ring…')).toBeTruthy();
    expect(r.queryByText('Log in')).toBeNull();
    expect(client.refreshAccess).not.toHaveBeenCalled();
    expect(api.ping.mock.calls.length).toBeGreaterThan(3);
    up = true;
    for (let i = 0; i < 5; i++) await flush();
    expect(client.calls).toEqual(['refresh', 'session', 'devices', 'locations']);
    expect(r.getByText('Front door')).toBeTruthy();
    localStorage.removeItem(LOGIN_IN_SERVICE_KEY);
  });
});
