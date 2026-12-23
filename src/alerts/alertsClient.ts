/**
 * The page's side of the bundled alerts service (services/ringtv-alerts), called over luna. The
 * service is this TV's one Ring login holder: the page never refreshes the login while the service
 * holds it, it asks here for access tokens. Never log what these calls carry.
 */
import { lunaOnce, serviceCall } from '../platform/luna';
import type { LunaCall } from '../platform/luna';

export const ALERTS_SERVICE = 'luna://com.family.ringtv.alerts/';

/** A cold start of a JS service takes ~5.4 s. */
export const PING_MS = 12000;
export const CALL_MS = 15000;
/** A refresh: a cold start plus Ring's answer (the service gives up on Ring after 20 s). */
export const ACCESS_MS = 35000;
/** A release first waits for a refresh in flight. */
export const RELEASE_MS = 40000;

export class AlertsError extends Error {
  /** For HTTP_ERROR: Ring's status. */
  status?: number;
  /** For STORE_FAILED: the service's disk error code (e.g. EACCES); never contents. */
  cause?: string;
  constructor(public code: string, message?: string, status?: number, cause?: string) {
    super(message || code);
    this.name = 'AlertsError';
    if (typeof status === 'number') this.status = status;
    if (typeof cause === 'string' && /^[A-Z0-9_]{1,24}$/.test(cause)) this.cause = cause;
  }
}

export interface AccessAnswer {
  accessToken: string;
  expiresInS: number;
}

export interface AlertsApi {
  /** Whether the service answers (false off the TV, or if it is not installed). */
  ping(): Promise<boolean>;
  /** `releasing`: the login is frozen for a hand-over (token-pull). */
  hasLogin(): Promise<{ hasLogin: boolean; hardwareId: string | null; releasing: boolean }>;
  /** Hands the service a login (a new one, or ring.auth migrated). STALE_LOGIN: a token it has rotated away from. */
  adoptLogin(refreshToken: string, hardwareId: string): Promise<void>;
  /**
   * An access token, refreshed by the service when needed. `force`: the last one was refused (401);
   * `rejected`: that token, which the service never hands back.
   */
  access(force?: boolean, rejected?: string): Promise<AccessAnswer>;
  /** Token-pull, phase 1: the login, frozen in the service (nothing refreshes it) until confirmed or cancelled. */
  releaseLogin(): Promise<{ refreshToken: string; hardwareId: string; releaseId: string; frozenBefore: boolean }>;
  /** Phase 2: the PC has saved it; the service forgets it. */
  confirmRelease(releaseId: string): Promise<void>;
  /** The PC could not save it; the service unfreezes it. */
  cancelRelease(releaseId: string): Promise<void>;
  /** Forgets the login (Log out). */
  logout(): Promise<void>;
}

/** Doorbell alerts settings (spec "Settings"). */
export interface AlertPrefs {
  enabled: boolean;
  motion: boolean;
  style: 'stay' | 'bubble';
}

/** A press the service saw: to the page while it is visible, or the notification's subject. */
export interface AlertEvent {
  dingId: string;
  cameraId: number;
  cameraName: string;
  kind: 'ding' | 'motion';
  /** When it was pressed (ms, the TV's clock). */
  at: number;
}

export interface AlertsStatus {
  /** The service's dings/active poller is running. */
  listening: boolean;
  /** Why polling waits although alerts are on: RING_REFUSED (Ring keeps refusing this TV; it tries every 15 minutes). */
  paused: 'RING_REFUSED' | null;
  lastPollAt: number | null;
  /** e.g. RATE_LIMITED, HTTP_500, NETWORK, LOGGED_OUT; null after a good poll. */
  lastError: string | null;
  lastEvent: AlertEvent | null;
  /**
   * How the last press with Ring closed went: which press (`dingId`, null from an older service),
   * via the doorbell bar over other apps, an alert or a toast, a fallback's reason, or an error
   * (SCREEN_OFF: the TV was in standby, so nothing was shown). `unanswered`: its bar ran out its
   * 30 s with nobody pressing a button, and "Quick bubble" added nothing after it.
   */
  lastNotice: { dingId: string | null; via: 'bar' | 'alert' | 'toast' | null; fellBack: string | null; error: string | null; unanswered: boolean; at: number } | null;
  /** "Stays until I press a button" needs the TV's one-time pairing prompt accepted first. */
  pairingNeeded: boolean;
  /** The saved settings; null while `prefsUnread` (never the defaults then). */
  prefs: AlertPrefs | null;
  /** The service could not read the saved settings: it notifies nothing until it can. */
  prefsUnread: boolean;
  /** The doorbell bar over other apps: 'available' once this TV has shown it can; null from an older service. */
  barState: 'unknown' | 'checking' | 'available' | 'unavailable' | null;
}

/** The page's feed: answers to `watch`. */
export interface WatchHandlers {
  /** The subscription is up: the service now polls for this page. */
  onReady(): void;
  onEvent(e: AlertEvent): void;
  /** It failed or was dropped (the service stopped, or is not there: NO_LUNA off the TV). */
  onEnd(code: string): void;
}

/** The Doorbell alerts part of the service (Task 3). */
export interface AlertsFeedApi {
  /** PREFS_UNREAD: the saved settings can't be read, so nothing was changed. */
  setPrefs(p: Partial<AlertPrefs>): Promise<AlertPrefs>;
  status(): Promise<AlertsStatus>;
  /** The page was shown or hidden (visible: presses come to the page; hidden: notifications). */
  setVisible(visible: boolean): Promise<void>;
  /** Subscribes while the app is open; returns cancel. */
  watch(visible: boolean, h: WatchHandlers): () => void;
  /** The one-time SSAP pairing prompt (accepted with the remote; on webOS 5 its default button is Decline). */
  pair(): Promise<{ paired: boolean; already: boolean }>;
}

/** Someone has to answer the pairing prompt: the service waits up to 60 s. */
export const PAIR_MS = 75000;

function parseEvent(e: any): AlertEvent | null {
  if (!e || typeof e !== 'object') return null;
  if (typeof e.dingId !== 'string' || !e.dingId) return null;
  const cameraId = Number(e.cameraId);
  if (!isFinite(cameraId)) return null;
  if (e.kind !== 'ding' && e.kind !== 'motion') return null;
  return { dingId: e.dingId, cameraId, cameraName: typeof e.cameraName === 'string' ? e.cameraName : '', kind: e.kind, at: Number(e.at) || 0 };
}

const BAR_STATES = ['unknown', 'checking', 'available', 'unavailable'];

function parsePrefs(p: any): AlertPrefs {
  const o = p && typeof p === 'object' ? p : {};
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : true,
    motion: o.motion === true,
    style: o.style === 'bubble' ? 'bubble' : 'stay',
  };
}

export function createAlertsClient(call: LunaCall = serviceCall(ALERTS_SERVICE)): AlertsApi & AlertsFeedApi {
  const once = (method: string, params: object, timeoutMs: number): Promise<any> =>
    lunaOnce(call, method, params, timeoutMs).then((r) => {
      if (r && r.returnValue) return r;
      throw new AlertsError(
        (r && r.errorCode) || 'ERROR',
        (r && r.errorText) || 'alerts service error',
        r && typeof r.status === 'number' ? r.status : undefined,
        r && typeof r.cause === 'string' ? r.cause : undefined,
      );
    });

  return {
    ping: () => lunaOnce(call, 'ping', {}, PING_MS).then((r) => !!(r && r.returnValue)),
    hasLogin: () =>
      once('hasLogin', {}, CALL_MS).then((r) => ({
        hasLogin: r.hasLogin === true,
        hardwareId: typeof r.hardwareId === 'string' && r.hardwareId ? r.hardwareId : null,
        releasing: r.releasing === true,
      })),
    adoptLogin: (refreshToken, hardwareId) => once('adoptLogin', { refreshToken, hardwareId }, CALL_MS).then(() => undefined),
    access: (force, rejected) =>
      once('access', force ? (rejected ? { force: true, rejected } : { force: true }) : {}, ACCESS_MS).then((r) => {
        if (typeof r.accessToken !== 'string' || !r.accessToken) throw new AlertsError('BAD_REPLY');
        return { accessToken: r.accessToken, expiresInS: Number(r.expiresInS) || 0 };
      }),
    releaseLogin: () =>
      once('releaseLogin', {}, RELEASE_MS).then((r) => {
        if (typeof r.refreshToken !== 'string' || typeof r.hardwareId !== 'string' || typeof r.releaseId !== 'string') throw new AlertsError('BAD_REPLY');
        return { refreshToken: r.refreshToken, hardwareId: r.hardwareId, releaseId: r.releaseId, frozenBefore: r.frozenBefore === true };
      }),
    confirmRelease: (releaseId) => once('confirmRelease', { releaseId }, CALL_MS).then(() => undefined),
    cancelRelease: (releaseId) => once('cancelRelease', { releaseId }, CALL_MS).then(() => undefined),
    logout: () => once('logout', {}, CALL_MS).then(() => undefined),
    setPrefs: (p) => once('setPrefs', p, CALL_MS).then((r) => parsePrefs(r.prefs)),
    status: () =>
      once('status', {}, CALL_MS).then((r) => ({
        listening: r.listening === true,
        paused: r.paused === 'RING_REFUSED' ? 'RING_REFUSED' : null,
        lastPollAt: typeof r.lastPollAt === 'number' ? r.lastPollAt : null,
        lastError: typeof r.lastError === 'string' ? r.lastError : null,
        lastEvent: parseEvent(r.lastEvent),
        lastNotice: r.lastNotice && typeof r.lastNotice === 'object'
          ? {
            dingId: typeof r.lastNotice.dingId === 'string' && r.lastNotice.dingId ? r.lastNotice.dingId : null,
            via: r.lastNotice.via === 'bar' || r.lastNotice.via === 'alert' || r.lastNotice.via === 'toast' ? r.lastNotice.via : null,
            fellBack: typeof r.lastNotice.fellBack === 'string' ? r.lastNotice.fellBack : null,
            error: typeof r.lastNotice.error === 'string' ? r.lastNotice.error : null,
            unanswered: r.lastNotice.unanswered === true,
            at: Number(r.lastNotice.at) || 0,
          }
          : null,
        pairingNeeded: r.pairingNeeded !== false,
        // Unreadable settings (or none given) are never taken as the defaults.
        prefs: r.prefsUnread === true || !r.prefs || typeof r.prefs !== 'object' ? null : parsePrefs(r.prefs),
        prefsUnread: r.prefsUnread === true,
        barState: r.bar && typeof r.bar === 'object' && BAR_STATES.indexOf(r.bar.state) >= 0 ? r.bar.state : null,
      })),
    setVisible: (visible) => once('setVisible', { visible }, CALL_MS).then(() => undefined),
    pair: () => once('pair', {}, PAIR_MS).then((r) => ({ paired: r.paired === true, already: r.already === true })),
    watch: (visible, h) => {
      let ended = false;
      let cancel: () => void = () => {};
      const end = (code: string) => {
        if (ended) return;
        ended = true;
        cancel();
        h.onEnd(code);
      };
      cancel = call('watch', { subscribe: true, visible }, (r) => {
        if (ended) return;
        if (!r || !r.returnValue) return end((r && r.errorCode) || 'ERROR');
        if (r.subscribed === true) return h.onReady();
        if (r.subscribed === false) return end('NOT_SUBSCRIBED');
        const e = parseEvent(r.event);
        if (e) h.onEvent(e);
      });
      return () => {
        ended = true;
        cancel();
      };
    },
  };
}
