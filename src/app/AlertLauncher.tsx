import { useEffect } from 'preact/hooks';
import type { AlertsFeedApi } from '../alerts/alertsClient';
import { parseAlertParams, readAlertParams, recentFallback, routeFor } from '../alerts/launch';
import type { AlertParams } from '../alerts/launch';
import { isVisible } from '../platform/lifecycle';
import { getJSON, setJSON } from '../platform/storage';
import { useRouter, useTopRoute } from '../ui/router';
import type { Route } from '../ui/router';

/** The presses already opened (params and the fallback), so a reload or a stale launchParams never reopens one. */
export const OPENED_KEY = 'ring.alerts.opened';
const OPENED_MAX = 20;

function opened(): string[] {
  const v = getJSON<unknown>(OPENED_KEY);
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
}

/** Records `key`; false if it was there already. */
function markOpened(key: string): boolean {
  const list = opened();
  if (list.indexOf(key) >= 0) return false;
  setJSON(OPENED_KEY, list.concat([key]).slice(-OPENED_MAX));
  return true;
}

const paramsKey = (p: AlertParams) => 'p:' + p.kind + ':' + p.cameraId + ':' + p.at;

/** That camera is already on screen full size (its doorbell view or its live view). */
const showing = (t: Route, cameraId: number) => (t.name === 'doorbell' || t.name === 'live') && t.cameraId === cameraId;

/**
 * Lives inside the logged-in screen stack. On start and on every relaunch: a notification's params
 * open that camera (doorbell view or live view) on top of the Dashboard; with none, a press in the
 * last 2 minutes shown as a bubble, or whose notification failed, does (src/alerts/launch.ts).
 * `status` asks the alerts service; `readParams` and `now` are for tests.
 */
export function AlertLauncher(props: {
  status: AlertsFeedApi['status'];
  readParams?: () => AlertParams | null;
  now?: () => number;
}) {
  const router = useRouter();
  const top = useTopRoute();

  useEffect(() => {
    let alive = true;
    const now = props.now || Date.now;
    const read = props.readParams || readAlertParams;

    const open = (p: Pick<AlertParams, 'cameraId' | 'cameraName' | 'kind'>) => {
      const t = top();
      if (showing(t, p.cameraId)) return;
      const route = routeFor(p);
      router.dismissConfirm();
      router.closeNotice();
      // On top of the Dashboard: Back from the camera lands there, whatever was open before.
      if (t.name !== 'dashboard') router.reset({ name: 'dashboard' });
      router.push(route);
    };

    const check = (fromEvent?: unknown) => {
      const p = parseAlertParams(fromEvent) || read();
      if (p && markOpened(paramsKey(p))) {
        open(p);
        return;
      }
      // No new params: the 2-minute fallback, if the screen hasn't moved on meanwhile.
      const before = top();
      props.status().then(
        (s) => {
          if (!alive || top() !== before || !isVisible()) return;
          const b = recentFallback(s, now());
          if (b && markOpened('d:' + b.dingId)) open(b);
        },
        () => {},
      );
    };

    check();
    const onRelaunch = (ev: Event) => check((ev as CustomEvent).detail);
    document.addEventListener('webOSRelaunch', onRelaunch);
    return () => {
      alive = false;
      document.removeEventListener('webOSRelaunch', onRelaunch);
    };
  }, []);

  return null;
}
