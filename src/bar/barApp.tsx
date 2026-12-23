/**
 * The doorbell bar app (com.family.ringtv.bar): a see-through overlay window above whatever app is
 * playing, launched by the alerts service (spec "The doorbell bar over other apps"). It shows the
 * real in-app DoorbellBar (same component, copy, styles and motion) with a still-picture thumbnail.
 * It never plays video.
 *
 * Launch params (services/ringtv-alerts/barRoute.js):
 *   { mode: 'show', cameraId, cameraName, kind: 'ding' | 'motion', at,
 *     access: { token, hardwareId }, report: { port, nonce } }
 *   { mode: 'check', report }   holds an invisible window for about a second, then closes
 *   { mode: 'close' }           closes a bar that is up
 * `access` is a short-lived Ring ACCESS token (never the refresh token) for this camera's pictures:
 * it goes to the still source only, in memory, and never into a report, the DOM or storage.
 *
 * The TV refuses this app's Luna calls to the alerts service, so it reports over the service's
 * loopback port instead (BarLink, main.tsx), naming only the launch's nonce, a state and a reason:
 *   check             -> ready (check) at once; the window closes after CHECK_HOLD_MS
 *   show              -> ready (shown) once the bar is drawn (again on each show relaunch)
 *   OK (Watch)        -> Ring opens at that doorbell's view (this app launches it), then
 *                        watch (ok | launch-failed | launch-unknown: the TV didn't answer in time),
 *                        and the window closes
 *   Back / 30 s       -> closed (back | timeout), then it closes
 *   the service asks  -> closed (service), then it closes ("close" on the live line, or a close relaunch)
 *   a failure         -> error (render | bad-params), then it closes
 * While a launch is in play, a "live" request to the service stays open: the window going away
 * ends it, which is how the service sees an early close.
 */
import { render } from 'preact';
import { useEffect } from 'preact/hooks';
import { AppContext } from '../app/AppContext';
import type { AppContextValue } from '../app/AppContext';
import { toRemoteKey } from '../platform/keys';
import { DOORBELL_BAR_MS, DoorbellBar } from '../ui/DoorbellBar';
import { ScreenStack, useRouter } from '../ui/router';
import type { StillGuard } from './guards';
import type { BarAccess, StillSource } from './stillSource';
import { StillThumb } from './stillThumb';

export type BarMode = 'show' | 'check' | 'close';

export interface BarParams {
  mode: BarMode;
  cameraId: number;
  cameraName: string;
  kind: 'ding' | 'motion';
  /** When it was pressed (ms, the TV's clock); 0 if not given. */
  at: number;
}

/** Where this launch reports: the alerts service's loopback port and the launch's own nonce. */
export interface BarLink {
  port: number;
  nonce: string;
}

export type BarState = 'ready' | 'watch' | 'closed' | 'error';
export type BarReason = 'check' | 'shown' | 'ok' | 'launch-failed' | 'launch-unknown' | 'back' | 'timeout' | 'service' | 'early' | 'bad-params' | 'render';

export interface BarEvent {
  state: BarState;
  reason: BarReason;
}

/** The reports and the live line (main.tsx: XHR to 127.0.0.1). */
export interface BarChannel {
  /** Sends one report; resolves when answered (or failed). */
  report(link: BarLink, e: BarEvent): Promise<unknown>;
  /** Holds the live request open; `onCommand('close')` when the service asks. Returns cancel. */
  live(link: BarLink, onCommand: (cmd: string) => void): () => void;
}

/** A report not answered by then is not waited for (the window closes anyway). */
export const REPORT_WAIT_MS = 500;
/** A close never waits longer than this, whatever it reports (M1: all stopped well within 2 s). */
export const CLOSE_LIMIT_MS = 2000;
/** Last resort: never leave the window up. */
export const BACKSTOP_MS = DOORBELL_BAR_MS + 15000;
/** The check's invisible window lives this long, so the TV has it as a real window. */
export const CHECK_HOLD_MS = 1000;
/** A bar not in the DOM by then failed to draw. */
export const DRAW_LIMIT_MS = 1000;
/** After the bar is in the DOM: a frame, or this at most (a hidden page may get no frames). */
const PAINT_WAIT_MS = 100;
/** Back counts as the reason a bar closed if it was pressed this recently. */
const BACK_WINDOW_MS = 1000;

const toObject = (raw: unknown): any => {
  let v: any = raw;
  if (typeof v === 'string') {
    if (!v) return null;
    try {
      v = JSON.parse(v);
    } catch (e) {
      return null;
    }
  }
  return v && typeof v === 'object' ? v : null;
};

/** The launch's params (an object, or the JSON string webOS hands the page), or null if unusable. */
export function parseBarParams(raw: unknown): BarParams | null {
  const v = toObject(raw);
  if (!v) return null;
  if (v.mode === 'check' || v.mode === 'close') return { mode: v.mode, cameraId: 0, cameraName: '', kind: 'ding', at: 0 };
  if (v.mode !== 'show') return null;
  const cameraId = typeof v.cameraId === 'number' ? v.cameraId : typeof v.cameraId === 'string' && /^\d{1,15}$/.test(v.cameraId) ? Number(v.cameraId) : NaN;
  if (!isFinite(cameraId) || cameraId <= 0 || Math.floor(cameraId) !== cameraId) return null;
  if (v.kind !== 'ding' && v.kind !== 'motion') return null;
  return {
    mode: 'show',
    cameraId,
    cameraName: typeof v.cameraName === 'string' ? v.cameraName.slice(0, 120) : '',
    kind: v.kind,
    at: typeof v.at === 'number' && isFinite(v.at) ? v.at : 0,
  };
}

/** The launch's report link, or null. */
export function parseBarLink(raw: unknown): BarLink | null {
  const v = toObject(raw);
  const r = v && v.report;
  if (!r || typeof r !== 'object') return null;
  const port = r.port;
  if (typeof port !== 'number' || Math.floor(port) !== port || port < 1 || port > 65535) return null;
  if (typeof r.nonce !== 'string' || !/^[0-9a-f]{16,64}$/.test(r.nonce)) return null;
  return { port, nonce: r.nonce };
}

/** The launch's access token for the pictures, or null. Never kept anywhere but the still source. */
export function parseBarAccess(raw: unknown): BarAccess | null {
  const v = toObject(raw);
  const a = v && v.access;
  if (!a || typeof a !== 'object') return null;
  if (typeof a.token !== 'string' || !a.token || a.token.length > 8192) return null;
  if (typeof a.hardwareId !== 'string' || !a.hardwareId || a.hardwareId.length > 200) return null;
  return { token: a.token, hardwareId: a.hardwareId };
}

/** The params of this launch or the latest relaunch (webOS 22+, then webOS 5). */
export function readLaunchParams(): unknown {
  const w = window as any;
  for (const sys of [w.webOSSystem, w.PalmSystem]) {
    try {
      const p = sys ? sys.launchParams : undefined;
      if (p) return p;
    } catch (e) {
      // not on a TV
    }
  }
  return null;
}

export interface BarAppDeps {
  /** The page's #app. */
  root: HTMLElement;
  /** This launch's params (read again on each relaunch). */
  readParams(): unknown;
  channel: BarChannel;
  /** Opens Ring with these launch params (Watch); resolves whether the TV took it. */
  /** Opens Ring (Watch): true, false (the TV refused), or null (no answer in time: unknown). */
  launchRing(params: object): Promise<boolean | null>;
  /** Closes the window. */
  close(): void;
  source: StillSource;
  guard: StillGuard;
  doc?: Document;
  win?: Window;
}

export interface BarApp {
  /** A relaunch (webOSRelaunch): `raw` is the event's params, if it carried any. */
  relaunch(raw?: unknown): void;
  /** Removes the listeners and timers (tests). */
  stop(): void;
}

/** No Ring client, cameras or snapshot cache here: the bar draws its own still (DoorbellBar `still`). */
const NO_APP = {
  client: null,
  locations: [],
  cameras: [],
  snapshots: null,
  reloadDevices: () => Promise.resolve(),
} as unknown as AppContextValue;

function Host(props: {
  p: BarParams;
  ring: number;
  gen: number;
  source: StillSource;
  onWatch(): void;
  onClose(): void;
}) {
  const router = useRouter();
  const { p } = props;
  useEffect(() => {
    router.showNotice(
      <DoorbellBar
        key={props.gen}
        cameraId={p.cameraId}
        cameraName={p.cameraName}
        kind={p.kind}
        ring={props.ring}
        still={<StillThumb key={p.cameraId} cameraId={p.cameraId} source={props.source} />}
        onWatch={props.onWatch}
        onClose={props.onClose}
      />,
    );
  }, [props.gen, p.cameraId, p.kind, props.ring]);
  return null;
}

export function startBarApp(deps: BarAppDeps): BarApp {
  const doc = deps.doc || document;
  const win = deps.win || window;
  let phase: 'idle' | 'checking' | 'showing' | 'closing' | 'closed' = 'idle';
  let current: BarParams | null = null;
  let link: BarLink | null = null;
  let cancelLive: (() => void) | null = null;
  /** Bumped by every show: restarts the bar's 30 s. */
  let ring = 0;
  /** Bumped when a bar that already finished is shown again: a fresh DoorbellBar. */
  let gen = 0;
  /** Bumped by every launch: work for an older one (drawing, a check's hold) is dropped. */
  let seq = 0;
  let backAt = -Infinity;
  let mounted = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
    return t;
  };
  const cancel = (t: ReturnType<typeof setTimeout> | null) => {
    if (t === null) return;
    clearTimeout(t);
    timers.delete(t);
  };
  let backstop: ReturnType<typeof setTimeout> | null = null;

  const report = (to: BarLink | null, e: BarEvent): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!to) {
        resolve();
        return;
      }
      const t = setTimeout(resolve, REPORT_WAIT_MS);
      const done = () => {
        clearTimeout(t);
        resolve();
      };
      let p: Promise<unknown>;
      try {
        p = Promise.resolve(deps.channel.report(to, e));
      } catch (err) {
        p = Promise.resolve();
      }
      p.then(done, done);
    });

  const dropLive = () => {
    if (cancelLive) {
      const c = cancelLive;
      cancelLive = null;
      try {
        c();
      } catch (e) {
        // already ended
      }
    }
  };
  /** The live line follows the latest launch: a new nonce ends the old line. */
  const follow = (l: BarLink | null) => {
    if (!l) return;
    if (link && cancelLive && link.nonce === l.nonce && link.port === l.port) return;
    dropLive();
    link = l;
    try {
      cancelLive = deps.channel.live(l, (cmd) => {
        if (cmd === 'close') askedToClose();
      });
    } catch (e) {
      cancelLive = null;
    }
  };

  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    try {
      render(null, deps.root);
    } catch (e) {
      deps.root.innerHTML = '';
    }
  };

  /**
   * Reports `e`, then closes the window, unless a relaunch shows a bar meanwhile. The bar is taken
   * down at once (its timers and picture requests stop with it), so nothing keeps running even if
   * window.close() does nothing.
   */
  const closeAfter = (e: BarEvent | null | Promise<BarEvent>) => {
    phase = 'closing';
    seq++;
    cancel(backstop);
    backstop = null;
    timers.forEach((t) => clearTimeout(t));
    timers.clear();
    unmount();
    deps.guard.set(null);
    deps.source.setAccess(null);
    const to = link;
    // A report that needs work first (Watch: Ring's launch) is waited for up to CLOSE_LIMIT_MS.
    const event = Promise.race([
      Promise.resolve(e).then((x) => x, () => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), CLOSE_LIMIT_MS - REPORT_WAIT_MS)),
    ]);
    event.then((x) => (x ? report(to, x) : undefined)).then(() => {
      if (phase !== 'closing') return;
      phase = 'closed';
      try {
        deps.close();
      } catch (err) {
        // the page goes anyway
      }
      dropLive();
    });
  };
  const finish = (state: BarState, reason: BarReason) => {
    if (phase !== 'showing') return;
    closeAfter({ state, reason });
  };
  const askedToClose = () => {
    if (phase === 'showing' || phase === 'checking') closeAfter({ state: 'closed', reason: 'service' });
  };
  const onWatch = () => {
    if (phase !== 'showing' || !current) return;
    const p = current;
    // Ring opens at that doorbell's view: the notification's launch params (Task 3/4).
    const params = { alert: { cameraId: p.cameraId, cameraName: p.cameraName, kind: p.kind, at: p.at } };
    let launched: Promise<boolean | null>;
    try {
      launched = Promise.resolve(deps.launchRing(params));
    } catch (err) {
      launched = Promise.resolve(false);
    }
    closeAfter(
      launched
        .then((ok) => (ok === true || ok === false ? ok : null), () => false)
        .then((ok): BarEvent => ({ state: 'watch', reason: ok === true ? 'ok' : ok === false ? 'launch-failed' : 'launch-unknown' })),
    );
  };
  const onClose = () => finish('closed', Date.now() - backAt < BACK_WINDOW_MS ? 'back' : 'timeout');

  /** `cb` once the bar is on the page and has had a frame (or PAINT_WAIT_MS). */
  const whenDrawn = (mine: number, cb: () => void) => {
    const started = Date.now();
    const poll = () => {
      if (mine !== seq) return;
      if (deps.root.querySelector('.dbar')) {
        let done = false;
        const go = () => {
          if (done || mine !== seq) return;
          done = true;
          cb();
        };
        try {
          (win as any).requestAnimationFrame(() => later(go, 0));
        } catch (e) {
          // no frames here
        }
        later(go, PAINT_WAIT_MS);
        return;
      }
      if (Date.now() - started >= DRAW_LIMIT_MS) {
        closeAfter({ state: 'error', reason: 'render' });
        return;
      }
      later(poll, 16);
    };
    poll();
  };

  const show = (p: BarParams, l: BarLink | null, access: BarAccess | null) => {
    if (phase !== 'showing') gen++;
    ring++;
    const mine = ++seq;
    current = p;
    phase = 'showing';
    backAt = -Infinity;
    follow(l);
    deps.source.setAccess(access);
    deps.guard.set(p.cameraId);
    cancel(backstop);
    backstop = later(() => finish('closed', 'timeout'), BACKSTOP_MS);
    try {
      mounted = true;
      render(
        <AppContext.Provider value={NO_APP}>
          <ScreenStack initial={{ name: 'dashboard' }} render={() => null}>
            <Host p={p} ring={ring} gen={gen} source={deps.source} onWatch={onWatch} onClose={onClose} />
          </ScreenStack>
        </AppContext.Provider>,
        deps.root,
      );
    } catch (e) {
      closeAfter({ state: 'error', reason: 'render' });
      return;
    }
    const to = link;
    whenDrawn(mine, () => {
      if (phase === 'showing') report(to, { state: 'ready', reason: 'shown' });
    });
  };

  const check = (l: BarLink | null) => {
    const mine = ++seq;
    phase = 'checking';
    follow(l);
    report(link, { state: 'ready', reason: 'check' });
    // Draws nothing; the window lives long enough to be a real one, then goes.
    later(() => {
      if (mine === seq && phase === 'checking') closeAfter(null);
    }, CHECK_HOLD_MS);
  };

  const launch = (raw: unknown, first: boolean) => {
    const p = parseBarParams(raw);
    const l = parseBarLink(raw);
    if (!p) {
      if (first || (phase !== 'showing' && phase !== 'checking')) {
        if (l) link = l;
        closeAfter({ state: 'error', reason: 'bad-params' });
      } else if (l) report(l, { state: 'error', reason: 'bad-params' });
      return;
    }
    if (p.mode === 'close') {
      if (phase === 'showing' || phase === 'checking') closeAfter({ state: 'closed', reason: 'service' });
      else if (first) closeAfter(null);
      return;
    }
    if (p.mode === 'check') {
      // Answers only; a bar already up stays up.
      if (phase === 'showing') report(l, { state: 'ready', reason: 'check' });
      else check(l);
      return;
    }
    show(p, l, parseBarAccess(raw));
  };

  // Which key closed the bar: DoorbellBar runs onClose for Back and for its 30 s alike.
  const onKey = (e: KeyboardEvent) => {
    if (toRemoteKey(e) === 'back') backAt = Date.now();
  };
  // The window going away by itself (overlays can close when they lose focus): say so, best effort.
  // The live line ending tells the service anyway.
  const onGone = () => {
    if (phase !== 'showing') return;
    phase = 'closed';
    try {
      if (link) deps.channel.report(link, { state: 'closed', reason: 'early' });
    } catch (e) {
      // unloading
    }
  };
  // A relaunch is taken here, before the page's shared handlers: those bring a relaunched app to the
  // foreground (webOSSystem.activate()), which must never happen to the app playing underneath.
  const onRelaunch = (e: Event) => {
    try {
      e.stopPropagation();
    } catch (err) {
      // nothing to stop
    }
    const detail = (e as CustomEvent).detail;
    const fromEvent = detail && (typeof detail === 'string' || typeof detail === 'object') && parseBarParams(detail) ? detail : null;
    launch(fromEvent || deps.readParams(), false);
  };
  // A failure after the first render (an effect, a later render): the window must not stay up empty.
  const onError = () => {
    if (phase === 'showing' || phase === 'checking') closeAfter({ state: 'error', reason: 'render' });
  };
  doc.addEventListener('keydown', onKey, true);
  win.addEventListener('webOSRelaunch', onRelaunch, true);
  win.addEventListener('pagehide', onGone);
  win.addEventListener('beforeunload', onGone);
  win.addEventListener('error', onError);
  win.addEventListener('unhandledrejection', onError);

  launch(deps.readParams(), true);

  return {
    relaunch(raw?: unknown) {
      launch(raw !== undefined ? raw : deps.readParams(), false);
    },
    stop() {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
      dropLive();
      doc.removeEventListener('keydown', onKey, true);
      win.removeEventListener('webOSRelaunch', onRelaunch, true);
      win.removeEventListener('pagehide', onGone);
      win.removeEventListener('beforeunload', onGone);
      win.removeEventListener('error', onError);
      win.removeEventListener('unhandledrejection', onError);
    },
  };
}
