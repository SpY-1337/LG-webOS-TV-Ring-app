import type { ComponentChildren } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { RingClient } from '../ring/client';
import { fetchLocations } from '../ring/devices';
import { cancelLogin, startLogin, submitCode } from '../ring/oauth';
import type { LoginResult } from '../ring/oauth';
import { SnapshotCache } from '../ring/snapshots';
import { LoginNotKeptError, loginHolderReady } from '../ring/loginHolder';
import type { LoginHolder } from '../ring/loginHolder';
import type { TokenStore } from '../ring/tokenStore';
import { LoggedOutError, RateLimitedError, RingHttpError } from '../ring/types';
import type { Camera, Location } from '../ring/types';
import { DingPoller } from '../ring/dings';
import { createAlertsClient } from '../alerts/alertsClient';
import type { AlertsFeedApi } from '../alerts/alertsClient';
import { DoorbellFeed } from '../alerts/doorbellFeed';
import { DoorbellPopup } from '../screens/DoorbellPopup';
import { DoorbellWatcher } from './DoorbellWatcher';
import { AlertLauncher } from './AlertLauncher';
import { LiveView } from '../screens/LiveView';
import { CameraInfo } from '../screens/CameraInfo';
import { Loading } from '../screens/Loading';
import { Login } from '../screens/Login';
import { MultiView } from '../screens/MultiView';
import { MultiViewChoice } from '../screens/MultiViewChoice';
import { Shuffle } from '../screens/Shuffle';
import { ShuffleSetup } from '../screens/ShuffleSetup';
import { MultiViewPicker } from '../screens/MultiViewPicker';
import { BeforeYouContinue } from '../screens/BeforeYouContinue';
import { LegalReader } from '../screens/LegalReader';
import { hasAccepted } from '../legal/acceptance';
import { Dashboard } from '../screens/Dashboard';
import { History } from '../screens/History';
import { Player } from '../screens/Player';
import { Placeholder } from '../screens/Placeholder';
import { Settings } from '../screens/Settings';
import { HueSettings } from '../screens/HueSettings';
import { TwoFactor } from '../screens/TwoFactor';
import { glowBehind } from '../ui/CornerGlow';
import { ScreenStack } from '../ui/router';
import { forgetEvents } from '../screens/eventInfo';
import type { Route } from '../ui/router';
import { AppContext } from './AppContext';
import type { AppContextValue } from './AppContext';

export const MSG_OFFLINE = "Could not reach Ring. Check the TV's internet connection and try again.";
export const MSG_BUSY = 'Ring is busy right now. Wait a minute and try again.';

export interface AuthApi {
  startLogin: (email: string, password: string) => Promise<LoginResult>;
  submitCode: (code: string) => Promise<LoginResult>;
  cancelLogin: () => void;
}

export interface AppProps {
  /** Injected in tests; the app creates its own otherwise. */
  client?: RingClient;
  /**
   * Tests: a synchronous "is there a saved login" check, used instead of the login holder (so the
   * first screen is known at once).
   */
  tokens?: Pick<TokenStore, 'getRefreshToken'>;
  /** The TV's login holder; defaults to loginHolderReady() (the alerts service on the TV). */
  loginHolder?: Promise<LoginHolder>;
  auth?: Partial<AuthApi>;
  /** Doorbell watcher; tests inject a fake. */
  dingPoller?: Pick<DingPoller, 'start' | 'stop' | 'onDoorbell'> & { close?: () => void };
  /** The alerts service's Doorbell alerts part (Settings, the notification's 2-minute fallback); tests inject a fake. */
  alerts?: AlertsFeedApi;
  /** Rendered inside the app context, after the screens (tests, overlays). */
  children?: ComponentChildren;
}

type Mode = { kind: 'loading' } | { kind: 'failed'; message: string } | { kind: 'stack'; initial: Route; gen: number };

let gen = 0;
const stackOf = (initial: Route): Mode => ({ kind: 'stack', initial, gen: ++gen });

function describeStartupError(e: unknown): string {
  if (e instanceof RateLimitedError) return MSG_BUSY;
  if (e instanceof RingHttpError) return 'Ring could not load your cameras (error ' + e.status + '). Try again.';
  return MSG_OFFLINE;
}

function flatten(locations: Location[]): Camera[] {
  return locations.reduce<Camera[]>((all, l) => all.concat(l.cameras), []);
}

/**
 * Startup: the login holder is asked whether this TV has a login (on the TV, the alerts service,
 * which also migrates an old ring.auth first). None → Login. Otherwise Loading → an access token,
 * register the session, fetch the cameras → Dashboard. A LoggedOutError anywhere (the client
 * reports it via onLoggedOut) returns to Login with a fresh screen stack.
 */
export function App(props: AppProps) {
  const deps = useMemo(() => {
    const client = props.client || new RingClient();
    const service = createAlertsClient();
    const alerts: AlertsFeedApi = props.alerts || service;
    return {
      client,
      holder: props.tokens ? null : props.loginHolder || loginHolderReady(),
      snapshots: new SnapshotCache(client),
      // The alerts service's feed; the page polls itself only while the service can't be reached.
      poller: props.dingPoller || new DoorbellFeed(service, new DingPoller(client)),
      alerts,
      auth: { startLogin, submitCode, cancelLogin, ...props.auth } as AuthApi,
    };
  }, []);
  const { client } = deps;

  /** Tests (props.tokens): the first screen, known at once. Otherwise Loading until the holder answers. */
  const startMode = (): Mode =>
    props.tokens && !props.tokens.getRefreshToken() ? stackOf({ name: 'login' }) : { kind: 'loading' };
  // The agreement comes before everything, including a logged-in Dashboard.
  const [mode, setMode] = useState<Mode>(() => (hasAccepted() ? startMode() : stackOf({ name: 'agree' })));
  const [locations, setLocations] = useState<Location[]>([]);
  /** Bumped by each startup attempt and by logging out; stale attempts drop their result. */
  const run = useRef(0);
  /**
   * Numbers each devices reload, and the newest one shown: reloads can overlap (a screen's reload on
   * entry, then one after a change), and an older answer landing last must never replace a newer one.
   */
  const reloadSeq = useRef(0);
  const shownSeq = useRef(0);

  const toLogin = () => {
    run.current++;
    forgetEvents();
    setLocations([]);
    setMode(stackOf({ name: 'login' }));
  };

  const startSession = async () => {
    const mine = ++run.current;
    setMode({ kind: 'loading' });
    try {
      // Through the client so it keeps the token (from the login holder: one refresh, not two).
      await client.refreshAccess();
      await client.registerSession();
      const locs = await fetchLocations(client);
      if (mine !== run.current) return;
      setLocations(locs);
      setMode(stackOf({ name: 'dashboard' }));
    } catch (e) {
      if (mine !== run.current) return;
      if (e instanceof LoggedOutError) toLogin();
      else setMode({ kind: 'failed', message: describeStartupError(e) });
    }
  };

  /** Asks the login holder whether there is a login: Login if not, else the session. */
  const begin = async () => {
    if (!deps.holder) {
      if (props.tokens && props.tokens.getRefreshToken()) startSession();
      else setMode(stackOf({ name: 'login' }));
      return;
    }
    const mine = ++run.current;
    setMode({ kind: 'loading' });
    let has = false;
    try {
      has = await (await deps.holder).hasLogin();
    } catch (e) {
      // The service would not take the login handed to it: say so (Try again asks again), never Login.
      if (mine === run.current) setMode({ kind: 'failed', message: e instanceof LoginNotKeptError ? e.message : MSG_OFFLINE });
      return;
    }
    if (mine !== run.current) return;
    if (has) startSession();
    else setMode(stackOf({ name: 'login' }));
  };

  /** The Terms were accepted: carry on with the normal startup. */
  const agreed = () => {
    begin();
  };

  /**
   * A fresh login: drop anything the client still holds or has in flight from the old one. With the
   * login holder, through `begin` (hasLogin): a new login its service didn't take yet is kept in
   * ring.auth and handed over again there, or the "could not keep" screen says so (Try again).
   */
  const loggedIn = () => {
    client.reset();
    if (deps.holder) begin();
    else startSession();
  };

  useEffect(() => {
    const off = client.onLoggedOut(toLogin);
    if (mode.kind === 'loading') begin();
    return off;
  }, []);

  const ctx = useMemo<AppContextValue>(
    () => ({
      client,
      locations,
      cameras: flatten(locations),
      snapshots: deps.snapshots,
      reloadDevices: async () => {
        const mine = run.current;
        const seq = ++reloadSeq.current;
        const locs = await fetchLocations(client);
        if (mine !== run.current || seq < shownSeq.current) return;
        shownSeq.current = seq;
        setLocations(locs);
      },
    }),
    [locations],
  );

  const renderRoute = (route: Route, active: boolean): ComponentChildren => {
    switch (route.name) {
      case 'agree':
        return <BeforeYouContinue active={active} onAgreed={agreed} />;
      case 'legal':
        return <LegalReader active={active} doc={route.doc} />;
      case 'login':
        return <Login active={active} onLoggedIn={loggedIn} startLogin={deps.auth.startLogin} />;
      case 'twoFactor':
        return (
          <TwoFactor
            active={active}
            prompt={route.prompt}
            onLoggedIn={loggedIn}
            submitCode={deps.auth.submitCode}
            cancelLogin={deps.auth.cancelLogin}
          />
        );
      case 'dashboard':
        return <Dashboard active={active} />;
      case 'live':
        return <LiveView active={active} cameraId={route.cameraId} />;
      case 'cameraInfo':
        return <CameraInfo active={active} cameraId={route.cameraId} />;
      case 'doorbell':
        return <DoorbellPopup active={active} cameraId={route.cameraId} cameraName={route.cameraName} />;
      case 'multiview':
        return <MultiView active={active} />;
      case 'multiviewPicker':
        return <MultiViewPicker active={active} />;
      case 'multiviewChoice':
        return <MultiViewChoice active={active} />;
      case 'shuffleSetup':
        return <ShuffleSetup active={active} />;
      case 'shuffle':
        return <Shuffle active={active} />;
      case 'history':
        return <History active={active} cameraId={route.cameraId} />;
      case 'player':
        return <Player active={active} eventId={route.eventId} />;
      case 'settings':
        return <Settings active={active} alerts={deps.alerts} />;
      case 'hue':
        return <HueSettings active={active} />;
      default:
        return <Placeholder route={route} active={active} />;
    }
  };

  return (
    <AppContext.Provider value={ctx}>
      {mode.kind === 'stack' ? (
        <ScreenStack
          key={mode.gen}
          initial={mode.initial}
          render={renderRoute}
          behind={glowBehind}
        >
          {mode.initial.name !== 'login' && mode.initial.name !== 'agree' && <DoorbellWatcher poller={deps.poller} />}
          {/* A notification's View (launch params), or a bubble in the last 2 minutes: that camera on top. */}
          {mode.initial.name !== 'login' && mode.initial.name !== 'agree' && <AlertLauncher status={deps.alerts.status} />}
        </ScreenStack>
      ) : (
        <Loading error={mode.kind === 'failed' ? mode.message : null} onRetry={begin} />
      )}
      {props.children}
    </AppContext.Provider>
  );
}
