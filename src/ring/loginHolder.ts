/**
 * Where this TV's Ring login lives, and the only way the page gets access tokens.
 *
 * Ring rotates the refresh token on every refresh and the old one dies, so exactly one place per TV
 * may refresh. On the TV that is the alerts service (services/ringtv-alerts), which also needs the
 * login while the app is closed: the page asks it for access tokens and never refreshes itself.
 * Off the TV (a desktop browser, tests), the old localStorage holder (ring.auth + oauth.refreshAccess)
 * is used.
 *
 * Migration: when the service holds the login and ring.auth exists (an older app version, or
 * tools/token-seed.mjs), ring.auth is handed to the service and then removed.
 *
 * Once a login has gone to the service, `ring.loginInService` is set, and from then on the page
 * never falls back to holding the login itself: if the service does not answer it keeps trying
 * (the app stays on its Loading screen). Falling back would show Login for a login the service
 * still holds, let Log out miss the service, or refresh a leftover ring.auth from the page as well.
 */
import { AlertsError, createAlertsClient } from '../alerts/alertsClient';
import type { AlertsApi } from '../alerts/alertsClient';
import { getJSON, remove, setJSON } from '../platform/storage';
import { refreshAccess as oauthRefresh, setLoginSaver } from './oauth';
import { TokenStore } from './tokenStore';
import { LoggedOutError, RateLimitedError, RingHttpError } from './types';

export interface LoginHolder {
  hasLogin(): Promise<boolean>;
  /**
   * An access token. `force`: the last one was refused (401), and `rejected` is that token: the
   * holder never hands it back.
   */
  access(options?: { force?: boolean; rejected?: string }): Promise<string>;
  /** Saves a new login (after Login / 2FA), replacing any held one. */
  adopt(refreshToken: string): Promise<void>;
  /** Forgets the login everywhere on this TV. */
  logout(): Promise<void>;
  /** Which holder this is (diagnostics and tests); 'pending' until startup has decided. */
  readonly kind: 'service' | 'local' | 'pending';
}

/** Set while a Log out has not reached the service yet; the next start finishes it. */
export const LOGOUT_PENDING_KEY = 'ring.logoutPending';
/** Set once a login may be in the service (before handing it over); see the file comment. */
export const LOGIN_IN_SERVICE_KEY = 'ring.loginInService';
const LOGOUT_TRIES = 3;
const LOGOUT_RETRY_MS = 1000;
/** While the login is in the service and it does not answer: the pause between tries. */
export const SERVICE_RETRY_MS = 3000;

const loginInService = () => getJSON<boolean>(LOGIN_IN_SERVICE_KEY) === true;
const markInService = () => setJSON(LOGIN_IN_SERVICE_KEY, true);
const unmarkInService = () => remove(LOGIN_IN_SERVICE_KEY);

/** The page must not hold the login: it is in the service (a defensive refusal; never reached in normal use). */
const inServiceError = () => new AlertsError('LOGIN_IN_SERVICE', 'the login is held by the alerts service');

/**
 * The localStorage holder: ring.auth, refreshed by the page itself (oauth.refreshAccess). It refuses
 * to refresh or save while `ring.loginInService` is set: then the login is the service's.
 */
export function createLocalHolder(tokens: TokenStore = new TokenStore()): LoginHolder {
  return {
    kind: 'local',
    hasLogin: () => Promise.resolve(!!tokens.getRefreshToken()),
    // RingClient keeps the access token, so each call here is a real refresh (as before).
    access: () => (loginInService() ? Promise.reject(inServiceError()) : oauthRefresh()),
    adopt: (refreshToken) => {
      if (loginInService()) return Promise.reject(inServiceError());
      tokens.saveRefreshToken(refreshToken);
      return Promise.resolve();
    },
    logout: () => {
      tokens.clear();
      return Promise.resolve();
    },
  };
}

/** Service errors as the errors the rest of the app already understands. */
function asRingError(e: unknown): unknown {
  if (!(e instanceof AlertsError)) return e;
  // RELEASING: the login is being handed to the PC (token-pull); this page no longer has it.
  if (e.code === 'NO_LOGIN' || e.code === 'LOGGED_OUT' || e.code === 'RELEASING') return new LoggedOutError();
  if (e.code === 'RATE_LIMITED') return new RateLimitedError();
  if (e.code === 'HTTP_ERROR') return new RingHttpError(e.status || 0, undefined);
  return e;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The last start's decision path, readable afterwards (an on-TV run): `ring.diag.login`. Never holds
 * a token or the hardware id; `reason` is one of our fixed texts plus a service error code.
 */
export const LOGIN_DIAG_KEY = 'ring.diag.login';
export interface LoginDiag {
  /** When this start began (ISO). */
  at: string;
  /** How long until the alerts service first answered `ping`; null if it never did. */
  pingMs: number | null;
  pings: number;
  chose: 'service' | 'local';
  /** What became of a ring.auth found at start (or at a later try). */
  migrated: 'none' | 'adopted' | 'stale-dropped' | 'failed';
  reason: string;
  /** Hand-over tries of ring.auth so far in this page. */
  attempts: number;
  /** The service's answer to hasLogin after the migration; null if it gave none. */
  hasLogin: boolean | null;
}

function noteDiag(patch: Partial<LoginDiag>): void {
  const cur = getJSON<LoginDiag>(LOGIN_DIAG_KEY);
  setJSON(LOGIN_DIAG_KEY, Object.assign({}, cur && typeof cur === 'object' ? cur : {}, patch));
}

/** A service error as a short, token-free text: its code, and for STORE_FAILED the disk's (e.g. EACCES). */
function codeText(e: unknown): string {
  if (!(e instanceof AlertsError)) return 'ERROR';
  return String(e.code).slice(0, 32) + (e.cause ? ' ' + e.cause : '');
}

/**
 * The alerts service would not take the login in ring.auth (adoptLogin failed). The login is still in
 * ring.auth and nothing refreshes it; the app says so (with Try again) instead of showing Login, where
 * a new login would only meet the same failure.
 *
 * Also what a new login's save throws when the service would not take it (final review I3): the new
 * login is then kept in ring.auth (`kept`), never thrown away, and handed over again by Try again
 * and at every start, so no second 2FA code is needed.
 */
export class LoginNotKeptError extends Error {
  /** The login is safe in ring.auth (oauth.ts then leaves the error to the app's startup). */
  readonly kept = true;
  constructor(public code: string) {
    super('This TV could not keep your Ring login (' + code + '). Nothing was lost. Try again.');
    this.name = 'LoginNotKeptError';
  }
}

interface Migration {
  migrated: LoginDiag['migrated'];
  reason: string;
  code?: string;
}

/** Hands ring.auth (from an older version, or token-seed) to the service; ring.auth goes once it holds it. */
async function migrateRingAuth(api: AlertsApi, tokens: TokenStore): Promise<Migration> {
  const legacy = tokens.getRefreshToken();
  if (!legacy) return { migrated: 'none', reason: 'no ring.auth' };
  markInService(); // before the call: one that times out may still have reached the service
  try {
    await api.adoptLogin(legacy, tokens.getHardwareId());
    tokens.clear();
    remove(LOGOUT_PENDING_KEY);
    return { migrated: 'adopted', reason: 'ring.auth handed to the service' };
  } catch (e) {
    // A token the service has rotated away from is dead: drop it. Any other failure keeps it (for the
    // next try, and for token-pull); the page never refreshes it meanwhile.
    if (e instanceof AlertsError && e.code === 'STALE_LOGIN') {
      tokens.clear();
      return { migrated: 'stale-dropped', reason: 'adoptLogin STALE_LOGIN (ring.auth dropped)' };
    }
    return { migrated: 'failed', reason: 'adoptLogin ' + codeText(e), code: codeText(e) };
  }
}

/** Records a migration try in the diagnostic. */
function noteMigration(m: Migration): void {
  const cur = getJSON<LoginDiag>(LOGIN_DIAG_KEY);
  const attempts = (cur && typeof cur.attempts === 'number' ? cur.attempts : 0) + (m.migrated === 'none' ? 0 : 1);
  noteDiag({ migrated: m.migrated, reason: m.reason, attempts });
}

/** The alerts service holds the login; the page only ever asks it for access tokens. */
export function createServiceHolder(api: AlertsApi, tokens: TokenStore = new TokenStore(), sleep = realSleep): LoginHolder {
  /** New logins being handed over right now: a Log out answering meanwhile must not clear their marker. */
  let adopting = 0;
  return {
    kind: 'service',
    hasLogin: async () => {
      // A ring.auth the service has not taken yet (its hand-over at start failed): try again first.
      // If it still fails, say so: the login is in ring.auth, so Login would be wrong.
      if (tokens.getRefreshToken()) {
        const m = await migrateRingAuth(api, tokens);
        noteMigration(m);
        if (m.migrated === 'failed') throw new LoginNotKeptError(m.code || 'ERROR');
      }
      const r = await api.hasLogin();
      // A running service's answer settles where the login is.
      if (r.hasLogin) markInService();
      else unmarkInService();
      noteDiag({ hasLogin: r.hasLogin });
      return r.hasLogin;
    },
    access: (options) =>
      api.access(!!(options && options.force), options && options.rejected).then(
        (r) => r.accessToken,
        (e) => {
          throw asRingError(e);
        },
      ),
    adopt: (refreshToken) => {
      // Before the call: a call that times out may still have reached the service.
      markInService();
      adopting++;
      return api.adoptLogin(refreshToken, tokens.getHardwareId()).then(
        () => {
          adopting--;
          // The service holds it now. Any ring.auth left over is older, and a pending Log out was for
          // the login this one replaced.
          tokens.clear();
          remove(LOGOUT_PENDING_KEY);
        },
        (e) => {
          adopting--;
          // Never thrown away (a new one would cost another 2FA code): kept in ring.auth, which the
          // page never refreshes while the marker is set, and handed over again by hasLogin (Try
          // again) and at every start. A copy the service did take is then answered as already held,
          // or STALE_LOGIN once it has rotated it, and dropped.
          tokens.saveRefreshToken(refreshToken);
          const code = codeText(e);
          noteMigration({ migrated: 'failed', reason: 'new login: adoptLogin ' + code, code });
          throw new LoginNotKeptError(code);
        },
      );
    },
    logout: async () => {
      tokens.clear();
      setJSON(LOGOUT_PENDING_KEY, true);
      let last: unknown = null;
      for (let i = 0; i < LOGOUT_TRIES; i++) {
        if (i) {
          await sleep(LOGOUT_RETRY_MS);
          // A newer login was adopted meanwhile (it cleared the pending Log out): never log it out.
          if (getJSON<boolean>(LOGOUT_PENDING_KEY) !== true || adopting > 0) return;
        }
        try {
          await api.logout();
          // Only if this Log out is still the latest word (a login adopted during the call, or being
          // handed over now, stays; its own answer settles the pending Log out).
          if (getJSON<boolean>(LOGOUT_PENDING_KEY) !== true || adopting > 0) return;
          remove(LOGOUT_PENDING_KEY);
          // A new login kept in ring.auth meanwhile (its hand-over failed) is still the service's to take.
          if (!tokens.getRefreshToken()) unmarkInService();
          return;
        } catch (e) {
          last = e;
        }
      }
      throw last;
    },
  };
}

/**
 * Until startup has decided (loginHolderReady), every use waits for the decision, so no page-side
 * holder is used before it, nor at all while the login is in the service and the service is still
 * being waited for (callers simply stay waiting, as the app's Loading screen does).
 */
function createPendingHolder(): LoginHolder {
  const decided = () => loginHolderReady().then((h) => (h === pending ? Promise.reject(new AlertsError('NOT_READY')) : h));
  return {
    kind: 'pending',
    hasLogin: () => decided().then((h) => h.hasLogin()),
    access: (options) => decided().then((h) => h.access(options)),
    adopt: (refreshToken) => decided().then((h) => h.adopt(refreshToken)),
    logout: () => decided().then((h) => h.logout()),
  };
}

const pending: LoginHolder = createPendingHolder();
/** The holder in use: `pending` until startup (createLoginHolder) decides. */
let active: LoginHolder = pending;
let ready: Promise<LoginHolder> | null = null;

export function getLoginHolder(): LoginHolder {
  return active;
}

/** Makes `h` the holder for access tokens, new logins (oauth) and Log out. */
export function setLoginHolder(h: LoginHolder): void {
  active = h;
  setLoginSaver((t) => h.adopt(t));
}

/** The holder, decided once per page load (createLoginHolder). */
export function loginHolderReady(): Promise<LoginHolder> {
  if (!ready) ready = createLoginHolder();
  return ready;
}

// New logins (oauth) also wait for the decision.
setLoginSaver((t) => pending.adopt(t));

export interface LoginHolderDeps {
  api?: AlertsApi;
  tokens?: TokenStore;
  /** Tests: the pause between tries. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The service holder when the alerts service answers `ping`, else the localStorage holder, but never
 * the localStorage holder once the login has gone to the service (`ring.loginInService`): then it
 * keeps pinging until the service answers. With the service: finishes a Log out that did not reach
 * it, migrates ring.auth into it, takes its hardware id (the login's), and installs the token-pull
 * hook. Becomes the active holder.
 */
export async function createLoginHolder(deps: LoginHolderDeps = {}): Promise<LoginHolder> {
  const api = deps.api || createAlertsClient();
  const tokens = deps.tokens || new TokenStore();
  const sleep = deps.sleep || realSleep;
  const started = Date.now();
  const diag: LoginDiag = { at: new Date(started).toISOString(), pingMs: null, pings: 1, chose: 'local', migrated: 'none', reason: '', attempts: 0, hasLogin: null };
  let up = await api.ping();
  if (!up) {
    diag.pings++;
    up = await api.ping(); // once more: a cold start that missed the first window
  }
  while (!up && loginInService()) {
    await sleep(SERVICE_RETRY_MS);
    diag.pings++;
    up = await api.ping();
  }
  if (up) diag.pingMs = Date.now() - started;
  if (!up) {
    setJSON(LOGIN_DIAG_KEY, Object.assign(diag, { reason: 'the alerts service did not answer ping' }));
    const local = createLocalHolder(tokens);
    setLoginHolder(local);
    installTokenPullHook(null, tokens);
    return local;
  }
  const holder = createServiceHolder(api, tokens, sleep);
  diag.chose = 'service';
  setJSON(LOGIN_DIAG_KEY, diag);

  if (getJSON<boolean>(LOGOUT_PENDING_KEY)) {
    try {
      await api.logout();
      remove(LOGOUT_PENDING_KEY);
      unmarkInService();
    } catch (e) {
      // tried again on the next start
    }
  }

  // A failed hand-over keeps ring.auth; the holder's hasLogin tries again (and reports it).
  noteMigration(await migrateRingAuth(api, tokens));

  // Where the login is now, and the hardware id it was made with (the page's requests must carry it).
  try {
    const s = await api.hasLogin();
    if (s.hasLogin) {
      markInService();
      if (s.hardwareId && s.hardwareId !== tokens.getHardwareId()) tokens.setHardwareId(s.hardwareId);
    } else {
      unmarkInService();
    }
    noteDiag({ hasLogin: s.hasLogin });
  } catch (e) {
    // the startup's own calls will report the problem
  }

  setLoginHolder(holder);
  installTokenPullHook(api, tokens);
  return holder;
}

export interface TokenPullResult {
  state: 'pending' | 'done' | 'error' | 'confirming' | 'confirmed' | 'confirm-error' | 'cancelling' | 'cancelled' | 'cancel-error';
  refreshToken?: string;
  hardwareId?: string;
  releaseId?: string;
  /** The login was frozen already (a hand-over in progress) before this call. */
  frozenBefore?: boolean;
  /** Which releaseLogin call this answers (pending, done and error results): each call gets a new one. */
  seq?: number;
  /** 'ring.auth': the service held no login, so this is the page's ring.auth (one it never handed over). */
  source?: 'ring.auth';
  code?: string;
}

/** window.__ringTokenPullStatusResult: what the service reports, read-only. */
export interface TokenPullStatus {
  state: 'pending' | 'done' | 'error';
  hasLogin?: boolean;
  /** Frozen for a hand-over in progress. */
  releasing?: boolean;
  code?: string;
}

/** The releaseId of a hand-over from ring.auth (a login the service never took). */
const LEGACY_RELEASE = 'ring.auth';

/** Numbers each releaseLogin call of the token-pull hook (shared by every install in this page). */
let pullSeq = 0;

/**
 * tools/token-pull.mjs's way in (over DevTools), in two phases so a login is never lost on the way:
 * - window.__ringTokenPull() asks the service for the login (releaseLogin: it is frozen there,
 *   nothing refreshes it) and leaves { state: 'done', refreshToken, hardwareId, releaseId,
 *   frozenBefore, seq } in window.__ringTokenPullResult. A second call while pending or done changes
 *   nothing, so a lost answer can be read again.
 * - window.__ringTokenPull(true) always asks the service again (token-pull --finish: it must act on
 *   the service's state now, never on an earlier call's answer). The result is replaced at once with
 *   { state: 'pending', seq } under a new seq, and an answer to any earlier call is dropped.
 * - Once the PC has saved it, window.__ringTokenPullConfirm(releaseId): the service forgets it, any
 *   ring.auth left over is removed, and the result drops the token ({ state: 'confirmed' }).
 * - If the PC could not save it, window.__ringTokenPullCancel(releaseId): the service unfreezes it.
 * - window.__ringTokenPullStatus() is read-only: it asks the service whether it holds a login and
 *   whether that is frozen for a hand-over, into window.__ringTokenPullStatusResult (token-pull
 *   --finish acts only on a hand-over already in progress).
 * Without the service there is no hook: the tool then reads ring.auth directly, as before.
 */
export function installTokenPullHook(api: AlertsApi | null, tokens: TokenStore = new TokenStore()): void {
  const w = window as any;
  if (!api) {
    delete w.__ringTokenPull;
    delete w.__ringTokenPullConfirm;
    delete w.__ringTokenPullCancel;
    delete w.__ringTokenPullStatus;
    return;
  }
  const set = (r: TokenPullResult) => {
    w.__ringTokenPullResult = r;
  };
  const codeOf = (e: unknown) => (e instanceof AlertsError ? e.code : 'ERROR');

  w.__ringTokenPull = (fresh?: boolean): string => {
    const cur: TokenPullResult | undefined = w.__ringTokenPullResult;
    if (fresh !== true && cur && (cur.state === 'pending' || cur.state === 'done')) return cur.state;
    const seq = ++pullSeq;
    // Only the newest call's answer is kept: an earlier one arriving late is dropped.
    const mine = (r: TokenPullResult) => {
      if (seq === pullSeq) set(r);
    };
    set({ state: 'pending', seq });
    api.releaseLogin().then(
      (r) => mine({ state: 'done', refreshToken: r.refreshToken, hardwareId: r.hardwareId, releaseId: r.releaseId, frozenBefore: r.frozenBefore, seq }),
      (e) => {
        const code = codeOf(e);
        // A ring.auth the service never took (its migration failed) is the login then.
        const legacy = code === 'NO_LOGIN' ? tokens.getRefreshToken() : null;
        if (legacy) mine({ state: 'done', refreshToken: legacy, hardwareId: tokens.getHardwareId(), releaseId: LEGACY_RELEASE, seq, source: 'ring.auth' });
        else mine({ state: 'error', code, seq });
      },
    );
    return 'pending';
  };

  w.__ringTokenPullStatus = (): string => {
    w.__ringTokenPullStatusResult = { state: 'pending' } as TokenPullStatus;
    api.hasLogin().then(
      (r) => {
        w.__ringTokenPullStatusResult = { state: 'done', hasLogin: r.hasLogin, releasing: r.releasing } as TokenPullStatus;
      },
      (e) => {
        w.__ringTokenPullStatusResult = { state: 'error', code: codeOf(e) } as TokenPullStatus;
      },
    );
    return 'pending';
  };

  w.__ringTokenPullConfirm = (releaseId: string): string => {
    const cur: TokenPullResult | undefined = w.__ringTokenPullResult;
    if (cur && cur.state === 'confirmed') return cur.state;
    pullSeq++; // a releaseLogin answer still on its way must not put the token back
    set({ state: 'confirming', releaseId });
    const done = () => {
      // The PC holds it now: nothing of it may stay on the TV.
      tokens.clear();
      unmarkInService();
      set({ state: 'confirmed' });
    };
    if (releaseId === LEGACY_RELEASE) {
      done();
      return 'confirmed';
    }
    api.confirmRelease(releaseId).then(done, (e) => set({ state: 'confirm-error', releaseId, code: codeOf(e) }));
    return 'confirming';
  };

  w.__ringTokenPullCancel = (releaseId: string): string => {
    pullSeq++;
    set({ state: 'cancelling', releaseId });
    if (releaseId === LEGACY_RELEASE) {
      set({ state: 'cancelled' });
      return 'cancelled';
    }
    api.cancelRelease(releaseId).then(
      () => set({ state: 'cancelled' }),
      (e) => set({ state: 'cancel-error', releaseId, code: codeOf(e) }),
    );
    return 'cancelling';
  };
}
