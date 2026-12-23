/**
 * localStorage wrapped so that a missing, full or blocked storage never throws.
 * Values are stored as JSON.
 */

/** The stored string, or null when missing or storage is unavailable. */
export function getRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

export function getJSON<T>(key: string): T | null {
  const raw = getRaw(key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    return null;
  }
}

export function setJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (e) {
    // storage unavailable or full
  }
}

export function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch (e) {
    // storage unavailable
  }
}
