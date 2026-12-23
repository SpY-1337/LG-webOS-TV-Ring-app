import { getJSON, getRaw, remove, setJSON } from '../platform/storage';

const AUTH_KEY = 'ring.auth';
const HARDWARE_ID_KEY = 'ring.hardwareId';

interface StoredAuth {
  refreshToken: string;
}

/**
 * The page's login state: this TV's hardware id (`ring.hardwareId`) and, only when the page itself
 * holds the login (off the TV, see src/ring/loginHolder.ts), Ring's refresh token (`ring.auth`). On
 * the TV the alerts service holds the refresh token; ring.auth then only ever carries a login on its
 * way in (an older version, or tools/token-seed.mjs) and is migrated and removed on load. The
 * password is never stored.
 */
export class TokenStore {
  getHardwareId(): string {
    const stored = getJSON<unknown>(HARDWARE_ID_KEY);
    if (typeof stored === 'string' && stored) return stored;
    // Tolerate a hardware id written as a plain (non-JSON) string, e.g. by a dev tool.
    const raw = getRaw(HARDWARE_ID_KEY);
    if (stored === null && raw && /^[\w-]+$/.test(raw)) return raw;
    const id = uuidv4();
    setJSON(HARDWARE_ID_KEY, id);
    return id;
  }

  /** Takes the hardware id the login holder's login was made with (src/ring/loginHolder.ts). */
  setHardwareId(id: string): void {
    if (/^[\w-]{1,128}$/.test(id)) setJSON(HARDWARE_ID_KEY, id);
  }

  getRefreshToken(): string | null {
    const auth = getJSON<StoredAuth>(AUTH_KEY);
    return auth && typeof auth.refreshToken === 'string' && auth.refreshToken ? auth.refreshToken : null;
  }

  saveRefreshToken(t: string): void {
    setJSON(AUTH_KEY, { refreshToken: t });
  }

  /** Forgets the login; the hardware id stays so Ring keeps seeing the same device. */
  clear(): void {
    remove(AUTH_KEY);
  }
}

/** RFC 4122 v4 uuid. Chromium 68 has crypto.getRandomValues but not crypto.randomUUID. */
export function uuidv4(): string {
  const b = new Uint8Array(16);
  const c = typeof crypto !== 'undefined' ? crypto : undefined;
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(b);
  } else {
    for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  }
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < 16; i++) hex += (b[i] + 0x100).toString(16).slice(1);
  return (
    hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20)
  );
}
