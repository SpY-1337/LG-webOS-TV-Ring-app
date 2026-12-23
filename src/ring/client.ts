import { getLoginHolder } from './loginHolder';
import type { LoginHolder } from './loginHolder';
import { TokenStore } from './tokenStore';
import { LoggedOutError, RateLimitedError, RingHttpError } from './types';

export const SESSION_URL = 'https://api.ring.com/clients_api/session';

export interface RingRequestInit {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT';
  json?: unknown;
  /** Return the body as a Blob (e.g. a snapshot JPEG) instead of parsing JSON. */
  raw?: boolean;
  /** Overrides the Accept header (default: JSON, or any type for raw). */
  accept?: string;
  /** Aborts the request (both tries, if a 401 makes it retry). */
  signal?: AbortSignal;
}

export interface RingClientOptions {
  tokens?: TokenStore;
  /** The login holder; defaults to the active one (getLoginHolder(), looked up on every use). */
  holder?: LoginHolder;
  /**
   * Returns an access token (`force`: the last one, `rejected`, got a 401); defaults to the holder's
   * access. The page never refreshes the login itself while the alerts service holds it.
   */
  refresh?: (force: boolean, rejected?: string) => Promise<string>;
}

/**
 * Authenticated Ring API client. The access token lives in memory only. At most one refresh
 * runs at a time: every request that hits a 401 while a refresh is running waits for it, and
 * each request is retried once with the new token.
 */
export class RingClient {
  private tokens: TokenStore;
  private holder: LoginHolder | null;
  private refreshFn: (force: boolean, rejected?: string) => Promise<string>;
  private accessToken: string | null = null;
  private refreshing: Promise<string> | null = null;
  private loggedOut = false;
  /** Bumped by reset(); a refresh that started in an earlier epoch is stale and ignored. */
  private epoch = 0;
  private listeners: Array<() => void> = [];

  constructor(options: RingClientOptions = {}) {
    this.tokens = options.tokens || new TokenStore();
    this.holder = options.holder || null;
    this.refreshFn = options.refresh || ((force, rejected) => this.loginHolder().access({ force, rejected }));
  }

  /** Called once when the saved login stops working. Returns an unsubscribe function. */
  onLoggedOut(cb: () => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  private loginHolder(): LoginHolder {
    return this.holder || getLoginHolder();
  }

  /**
   * Gets an access token from the login holder, sharing any request in flight. `force` (after a
   * 401 with `rejected`): the holder must not hand that token out again.
   */
  refreshAccess(force = false, rejected?: string): Promise<string> {
    if (!this.refreshing) {
      const epoch = this.epoch;
      const p = this.refreshFn(force, rejected).then(
        (token) => {
          if (this.refreshing === p) this.refreshing = null;
          if (epoch !== this.epoch) return token; // reset meanwhile: do not keep the old login's token
          this.accessToken = token;
          this.loggedOut = false;
          return token;
        },
        (e) => {
          if (this.refreshing === p) this.refreshing = null;
          if (epoch === this.epoch && e instanceof LoggedOutError) this.handleLoggedOut();
          throw e;
        },
      );
      this.refreshing = p;
    }
    return this.refreshing;
  }

  /** Forgets the in-memory access token and any refresh in flight (its result is ignored). */
  reset(): void {
    this.epoch++;
    this.accessToken = null;
    this.refreshing = null;
    this.loggedOut = false;
  }

  /**
   * The user logs out: forgets the saved login (in the login holder, so everywhere on this TV) and
   * the access token, then tells the app (as for any other loss of login) so it returns to Login.
   * A Log out the alerts service misses is finished on the next start (loginHolder).
   */
  logout(): void {
    this.tokens.clear();
    this.loginHolder().logout().catch(() => {});
    this.reset();
    this.handleLoggedOut();
  }

  async request<T>(url: string, init: RingRequestInit = {}): Promise<T> {
    let token = await this.currentToken();
    let res = await this.send(url, init, token);
    if (res.status === 401) {
      token = await this.tokenAfter401(token);
      res = await this.send(url, init, token);
      if (res.status === 401) throw new RingHttpError(401, await readBody(res));
    }
    if (res.status === 429) throw new RateLimitedError();
    if (!res.ok) throw new RingHttpError(res.status, await readBody(res));
    if (init.raw) return (await res.blob()) as unknown as T;
    return (await readBody(res)) as T;
  }

  async registerSession(): Promise<void> {
    await this.request(SESSION_URL, {
      method: 'POST',
      json: {
        device: {
          hardware_id: this.tokens.getHardwareId(),
          metadata: { api_version: 11, device_model: 'LG webOS TV' },
          os: 'android',
        },
      },
    });
  }

  private currentToken(): Promise<string> {
    if (this.refreshing) return this.refreshing;
    if (this.accessToken) return Promise.resolve(this.accessToken);
    return this.refreshAccess();
  }

  /** After a 401 with `used`: join a running refresh, reuse a newer token, or refresh. */
  private tokenAfter401(used: string): Promise<string> {
    if (this.refreshing) return this.refreshing;
    if (this.accessToken && this.accessToken !== used) return Promise.resolve(this.accessToken);
    return this.refreshAccess(true, used);
  }

  private handleLoggedOut(): void {
    // The dead refresh token was already removed by its holder (only if no newer login had
    // replaced it meanwhile).
    this.accessToken = null;
    if (this.loggedOut) return;
    this.loggedOut = true;
    const ls = this.listeners.slice();
    for (const cb of ls) {
      try {
        cb();
      } catch (e) {
        // a listener's failure must not break the others
      }
    }
  }

  private send(url: string, init: RingRequestInit, token: string): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: 'Bearer ' + token,
      hardware_id: this.tokens.getHardwareId(),
      'Content-Type': 'application/json',
      Accept: init.accept || (init.raw ? '*/*' : 'application/json'),
    };
    return fetch(url, {
      method: init.method || 'GET',
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
      signal: init.signal,
    });
  }
}

/** Parsed JSON, the raw text when it is not JSON, or undefined when empty. */
async function readBody(res: Response): Promise<unknown> {
  let text = '';
  try {
    text = await res.text();
  } catch (e) {
    return undefined;
  }
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch (e) {
    return text;
  }
}
