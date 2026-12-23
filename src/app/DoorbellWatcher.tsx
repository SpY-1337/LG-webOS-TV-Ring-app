import { useEffect, useRef } from 'preact/hooks';
import { cancelOffer } from '../live/handoff';
import type { CreateSession } from '../live/liveSession';
import { doorbellLights } from '../hue/doorbellLights';
import type { DoorbellLights } from '../hue/doorbellLights';
import { isVisible, onVisibilityChange } from '../platform/lifecycle';
import type { DingPoller } from '../ring/dings';
import { DoorbellBar } from '../ui/DoorbellBar';
import { useRouter, useTopRoute } from '../ui/router';

/**
 * Lives inside the screen stack (so only while logged in). Takes doorbell presses while the app is
 * visible (from the alerts service's feed, or the page's own poller only while the service can't
 * be reached: src/alerts/doorbellFeed.ts) and drops the doorbell bar over whatever is open; OK on
 * the bar opens the full-screen doorbell view. Hidden or closed, the service shows the TV
 * notification instead. `createSession` (tests) is the bar's thumbnail session.
 * When the bar shows, Doorbell lights (Philips Hue) breathe blue if the owner switched them on;
 * `lights` (tests) replaces the app's one DoorbellLights.
 */
export function DoorbellWatcher(props: {
  /** start = visible, stop = hidden; close (if any) when this watcher goes away. */
  poller: Pick<DingPoller, 'start' | 'stop' | 'onDoorbell'> & { close?: () => void };
  createSession?: CreateSession;
  lights?: Pick<DoorbellLights, 'onDoorbell' | 'setVisible'>;
}) {
  const router = useRouter();
  const top = useTopRoute();
  const { poller } = props;
  const lights = props.lights || doorbellLights();
  const makeRef = useRef(props.createSession);
  makeRef.current = props.createSession;
  /** Counts doorbell presses: each one restarts the bar's wait. */
  const rings = useRef(0);

  useEffect(() => {
    const off = poller.onDoorbell((d) => {
      if (d.kind && d.kind !== 'ding') return; // the in-app bar is for doorbell presses only
      const t = top();
      const onScreen = (t.name === 'doorbell' || t.name === 'live') && t.cameraId === d.cameraId;
      // Doorbell lights (single flight: a ding while the lights breathe does nothing). For the
      // doorbell already on screen only with "Also when I'm watching that doorbell" on.
      lights.onDoorbell({ onScreen });
      // That camera is already on screen full size.
      if (onScreen) return;
      // An open "Exit Ring?" must not survive: its "Yes" would close the app over the bar.
      router.dismissConfirm();
      const route = { name: 'doorbell' as const, cameraId: d.cameraId, cameraName: d.cameraName };
      const watch = () => {
        router.closeNotice();
        if (top().name === 'doorbell') router.replace(route);
        else router.push(route);
      };
      router.showNotice(
        <DoorbellBar
          cameraId={d.cameraId}
          cameraName={d.cameraName}
          ring={++rings.current}
          onWatch={watch}
          onClose={router.closeNotice}
          createSession={makeRef.current}
        />,
      );
    });
    const apply = (visible: boolean) => {
      if (visible) poller.start();
      else poller.stop();
      lights.setVisible(visible); // the Hue service is kept warm only while the app is visible
    };
    apply(isVisible());
    const offVis = onVisibilityChange(apply);
    return () => {
      offVis();
      off();
      poller.stop();
      if (poller.close) poller.close();
      lights.setVisible(false);
      cancelOffer(); // logged out or a fresh stack: a session handed over and not yet claimed ends
    };
  }, [poller]);

  return null;
}
