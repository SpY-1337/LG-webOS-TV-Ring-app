/**
 * Opening Ring from a doorbell notification (spec "Behaviour").
 *
 * The alert's View button launches the app with `{ alert: { cameraId, cameraName, kind, at } }`
 * (services/ringtv-alerts/notify.js). A cold launch finds them in webOSSystem.launchParams (webOS
 * 22+) or PalmSystem.launchParams (webOS 5); an app already running gets a `webOSRelaunch` with the
 * new params. A doorbell press opens the doorbell view, motion that camera's live view.
 *
 * "Quick bubble" can't be pressed (spike A: OK goes to the app underneath), so opening Ring by hand
 * within 2 minutes of a press shown as a bubble opens that camera first (the spec's fallback), from
 * the service's `status.lastEvent`. So does a press whose notification failed, or that wasn't
 * notified because the settings couldn't be read: the user saw nothing. So does a doorbell bar that
 * ran out its 30 s unanswered with "Quick bubble" (it counts like a bubble; with "stays" a stays
 * alert follows it instead). Never a "stays" alert that was shown (its View carries the params;
 * Dismiss was the user's answer), nor a press while the TV was in standby (SCREEN_OFF: never shown
 * late at power-on).
 */
import type { AlertsStatus } from './alertsClient';
import type { Route } from '../ui/router';

export interface AlertParams {
  cameraId: number;
  cameraName: string;
  kind: 'ding' | 'motion';
  /** When it was pressed (ms, the TV's clock); 0 if not given. */
  at: number;
}

/** Opening Ring this soon after a bubble opens that camera first. */
export const RECENT_MS = 120000;

/** The `alert` in a launch's params (an object, or the JSON string webOS hands the page), or null. */
export function parseAlertParams(raw: unknown): AlertParams | null {
  let v: any = raw;
  if (typeof v === 'string') {
    if (!v) return null;
    try {
      v = JSON.parse(v);
    } catch (e) {
      return null;
    }
  }
  const a = v && typeof v === 'object' ? v.alert : null;
  if (!a || typeof a !== 'object') return null;
  const cameraId = typeof a.cameraId === 'number' ? a.cameraId : typeof a.cameraId === 'string' && /^\d{1,15}$/.test(a.cameraId) ? Number(a.cameraId) : NaN;
  if (!isFinite(cameraId) || cameraId <= 0 || Math.floor(cameraId) !== cameraId) return null;
  if (a.kind !== 'ding' && a.kind !== 'motion') return null;
  return {
    cameraId,
    cameraName: typeof a.cameraName === 'string' ? a.cameraName.slice(0, 120) : '',
    kind: a.kind,
    at: typeof a.at === 'number' && isFinite(a.at) ? a.at : 0,
  };
}

/** The params this page was launched (or last relaunched) with, if they name a press. */
export function readAlertParams(): AlertParams | null {
  const w = window as any;
  const sources = [w.webOSSystem, w.PalmSystem];
  for (const sys of sources) {
    let raw: unknown;
    try {
      raw = sys ? sys.launchParams : undefined;
    } catch (e) {
      raw = undefined;
    }
    const p = parseAlertParams(raw);
    if (p) return p;
  }
  return null;
}

/** The screen a press opens: the doorbell view for a doorbell press, the live view for motion. */
export function routeFor(p: Pick<AlertParams, 'cameraId' | 'cameraName' | 'kind'>): Route {
  return p.kind === 'ding' ? { name: 'doorbell', cameraId: p.cameraId, cameraName: p.cameraName } : { name: 'live', cameraId: p.cameraId };
}

/**
 * The 2-minute fallback: the service's last press, at most RECENT_MS old, if its notice (matched by
 * dingId) was a bubble (it can't be pressed), a doorbell bar nobody answered with "Quick bubble"
 * (`unanswered`), or failed (`via` null with an error, including PREFS_UNREAD: not notified because
 * the settings couldn't be read). A press that went to the open app, a bar that was answered (Watch,
 * Back), one shown as an alert with View, or one not shown because the screen was off (SCREEN_OFF)
 * gives null: View carries the params, Dismiss and Back were the user's answer.
 */
export function recentFallback(status: Pick<AlertsStatus, 'lastEvent' | 'lastNotice'> | null, now: number): (AlertParams & { dingId: string }) | null {
  const e = status && status.lastEvent;
  const n = status && status.lastNotice;
  if (!e || !n || n.dingId !== e.dingId) return null;
  const unseen = n.via === null && !!n.error && n.error !== 'SCREEN_OFF';
  const unansweredBar = n.via === 'bar' && n.unanswered === true;
  if (n.via !== 'toast' && !unseen && !unansweredBar) return null;
  if (!(e.cameraId > 0)) return null;
  const age = now - e.at;
  if (!(age >= -5000 && age <= RECENT_MS)) return null;
  return { dingId: e.dingId, cameraId: e.cameraId, cameraName: e.cameraName, kind: e.kind, at: e.at };
}
