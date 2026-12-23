import { TokenStore } from './tokenStore';
import { LoggedOutError, RateLimitedError, RingHttpError } from './types';

export const OAUTH_URL = 'https://oauth.ring.com/oauth/token';
const PENDING_TTL_MS = 10 * 60 * 1000;

export type LoginResult = { kind: 'ok' } | { kind: 'needs2fa'; prompt: string } | { kind: 'error'; message: string };

const MSG_WRONG_PASSWORD = 'Ring did not accept that email and password.';
const MSG_WRONG_CODE = 'Ring did not accept that code. Check it and try again.';
const MSG_RATE_LIMITED = 'Ring is rate-limiting logins. Wait a few minutes and try again.';
const MSG_TOO_MANY_CODES = 'Too many codes have been requested. Wait 10 minutes and try again.';
const MSG_EXPIRED = 'This login has expired. Start again.';
const MSG_NETWORK = "Could not reach Ring. Check the TV's internet connection and try again.";
const MSG_NOT_SAVED = 'Could not save the login on this TV. Try again.';

/**
 * Where a new login goes: the TV's login holder (src/ring/loginHolder.ts sets it to the alerts
 * service's adoptLogin when that holds the login). By default, localStorage (ring.auth).
 */
let saveLogin: (refreshToken: string) => Promise<void> = (t) => {
  new TokenStore().saveRefreshToken(t);
  return Promise.resolve();
};

/** Sets where a new login is saved (see saveLogin). */
export function setLoginSaver(save: (refreshToken: string) => Promise<void>): void {
  saveLogin = save;
}

interface TokenReply {
  status: number;
  body: any;
}

/** POSTs a grant to Ring's token endpoint. Network failures reject. */
async function postToken(grant: Record<string, string>, code: string): Promise<TokenReply> {
  const tokens = new TokenStore();
  const res = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      '2fa-support': 'true',
      '2fa-code': code,
      hardware_id: tokens.getHardwareId(),
    },
    body: JSON.stringify({ client_id: 'ring_official_android', scope: 'client', ...grant }),
  });
  const text = await res.text();
  let body: any = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch (e) {
      body = text;
    }
  }
  return { status: res.status, body };
}

function isTokenSuccess(r: TokenReply): boolean {
  return r.status >= 200 && r.status < 300 && !!r.body && typeof r.body === 'object';
}

// ---- Two-step login -------------------------------------------------------------------

/** Email and password, held in memory only between startLogin and submitCode. */
let pending: { email: string; password: string; at: number; timer: ReturnType<typeof setTimeout> } | null = null;

/** Forgets any half-finished login (and its password). */
export function cancelLogin(): void {
  if (pending) clearTimeout(pending.timer);
  pending = null;
}

export function startLogin(email: string, password: string): Promise<LoginResult> {
  cancelLogin();
  pending = { email, password, at: Date.now(), timer: setTimeout(cancelLogin, PENDING_TTL_MS) };
  return attemptLogin('');
}

export function submitCode(code: string): Promise<LoginResult> {
  if (pending && Date.now() - pending.at > PENDING_TTL_MS) cancelLogin();
  if (!pending) return Promise.resolve({ kind: 'error', message: MSG_EXPIRED });
  return attemptLogin(String(code).trim());
}

async function attemptLogin(code: string): Promise<LoginResult> {
  const login = pending;
  if (!login) return { kind: 'error', message: MSG_EXPIRED };
  let r: TokenReply;
  try {
    r = await postToken({ grant_type: 'password', username: login.email, password: login.password }, code);
  } catch (e) {
    return { kind: 'error', message: MSG_NETWORK };
  }
  if (isTokenSuccess(r) && typeof r.body.refresh_token === 'string' && r.body.refresh_token) {
    try {
      await saveLogin(r.body.refresh_token);
    } catch (e) {
      // The TV kept the login although its alerts service didn't take it yet (loginHolder.ts
      // LoginNotKeptError): the login is done. The app's startup hands it over again and, if that
      // still fails, shows its "could not keep your Ring login" screen with Try again; never a
      // second login (and 2FA code) for one that is safe.
      if (e && (e as { kept?: unknown }).kept === true) {
        if (pending === login) cancelLogin();
        return { kind: 'ok' };
      }
      return { kind: 'error', message: MSG_NOT_SAVED };
    }
    if (pending === login) cancelLogin();
    return { kind: 'ok' };
  }
  if (r.status === 412) {
    return { kind: 'needs2fa', prompt: codePrompt(r.body) };
  }
  const message = describeLoginError(r);
  if (message === MSG_WRONG_PASSWORD && pending === login) cancelLogin();
  return { kind: 'error', message };
}

function codePrompt(body: any): string {
  const state = body && body.tsv_state;
  const to = body && typeof body.phone === 'string' && body.phone ? body.phone : '';
  if (state === 'totp') return 'Enter the code from your authenticator app.';
  if (state === 'email') return to ? 'Enter the code sent to ' + to + ' by email.' : 'Enter the code Ring sent by email.';
  if (state === 'sms') {
    return to ? 'Enter the code sent to ' + to + ' by text message.' : 'Enter the code Ring sent by text message.';
  }
  return 'Enter the verification code from Ring.';
}

function describeLoginError(r: TokenReply): string {
  const b = r.body && typeof r.body === 'object' ? r.body : {};
  const error = typeof b.error === 'string' ? b.error : '';
  const description = typeof b.error_description === 'string' ? b.error_description : '';
  if (/too many requests from dependency service/i.test(description + ' ' + error)) return MSG_TOO_MANY_CODES;
  if (r.status === 429) return MSG_RATE_LIMITED;
  if (/^Verification Code/i.test(error) || /^Verification Code/i.test(description)) return MSG_WRONG_CODE;
  if (r.status === 401 || error === 'invalid_grant') return MSG_WRONG_PASSWORD;
  return 'Ring login failed (error ' + r.status + '). Try again.';
}

// ---- Refresh --------------------------------------------------------------------------

/**
 * One refresh at a time for the whole app. Ring rotates the refresh token on every refresh
 * and the old one dies, so two refreshes racing with the same token would log the user out.
 * `sent` is the refresh token the request carries: after a new login, a refresh must not join
 * one that was started with the previous login's token.
 */
let inflight: { p: Promise<string>; sent: string | null } | null = null;

/**
 * The localStorage holder's refresh (browser and tests). On the TV the alerts service holds the
 * login and refreshes it; this is then never called (src/ring/loginHolder.ts).
 *
 * Exchanges the stored refresh token for an access token. The new refresh token is saved
 * before this resolves. Throws LoggedOutError when there is no login, Ring rejects it, or the
 * login changed while the request was in flight (the user logged out, or logged in again): the
 * answer then belongs to a login that is gone, so nothing is saved and the caller must not
 * carry on as that account. Throws RateLimitedError on 429, RingHttpError on other failures
 * (the stored token is kept).
 */
export function refreshAccess(): Promise<string> {
  const current = new TokenStore().getRefreshToken();
  if (!inflight || inflight.sent !== current) {
    const entry: { p: Promise<string>; sent: string | null } = { p: undefined as any, sent: current };
    const p = doRefresh();
    entry.p = p;
    inflight = entry;
    const done = () => {
      if (inflight === entry) inflight = null;
    };
    p.then(done, done);
  }
  return inflight.p;
}

async function doRefresh(): Promise<string> {
  const tokens = new TokenStore();
  const sent = tokens.getRefreshToken();
  if (!sent) throw new LoggedOutError('No saved Ring login');
  const r = await postToken({ grant_type: 'refresh_token', refresh_token: sent }, '');
  if (isTokenSuccess(r) && typeof r.body.access_token === 'string' && r.body.access_token) {
    // Logged out, or logged in again, while Ring was answering: saving the rotated token would
    // resurrect the old login or overwrite the new one.
    if (tokens.getRefreshToken() !== sent) throw new LoggedOutError('The login changed during the refresh');
    if (typeof r.body.refresh_token === 'string' && r.body.refresh_token) {
      tokens.saveRefreshToken(r.body.refresh_token);
    }
    return r.body.access_token;
  }
  if (r.status === 429) throw new RateLimitedError();
  const error = r.body && typeof r.body === 'object' ? r.body.error : undefined;
  if (r.status === 400 || r.status === 401 || error === 'invalid_grant') {
    // A login that finished meanwhile may have saved a new token; only forget the dead one.
    if (tokens.getRefreshToken() === sent) tokens.clear();
    throw new LoggedOutError();
  }
  throw new RingHttpError(r.status, r.body);
}
