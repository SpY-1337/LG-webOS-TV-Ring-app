// The doorbell bar app's entry (com.family.ringtv.bar; built to dist/app-bar). See barApp.tsx.
import '../platform/polyfills';
import '../ui/theme.css';
import '../ui/app.css';
import '../ui/motion.css';
import './bar.css';
import { lunaCall, lunaOnce } from '../platform/luna';
import { applyMotion } from '../ui/motion';
import { readLaunchParams, startBarApp } from './barApp';
import { createXhrChannel } from './channel';
import { forceVisible } from './forceVisible';
import { createStillGuard, forbidMedia, guardFetch, guardXhr } from './guards';
import { createStillSource } from './stillSource';

const RING_APP_ID = 'com.family.ringtv';
/** Watch waits this long for the TV to take Ring's launch. */
const RING_LAUNCH_MS = 1500;

// Before anything is drawn: over another app the TV reports this page hidden, which would close the
// real DoorbellBar at once (live-bar spike). No video, ever. No request but this camera's pictures
// and the bar's own reports to the alerts service.
forceVisible(document);
forbidMedia(document);
const guard = createStillGuard();
guardFetch(window, guard);
guardXhr(window);
applyMotion();

const sam = (method: string, params: object, onReply: (r: any) => void) => lunaCall('luna://com.webos.applicationManager/' + method, params, onReply);

startBarApp({
  root: document.getElementById('app')!,
  readParams: readLaunchParams,
  channel: createXhrChannel(),
  // A late answer is not a refusal: the service then launches Ring only if its page doesn't show up.
  launchRing: (params) =>
    lunaOnce(sam, 'launch', { id: RING_APP_ID, params }, RING_LAUNCH_MS).then((r) => (r && r.errorCode === 'TIMEOUT' ? null : !!r && r.returnValue === true)),
  close: () => window.close(),
  source: createStillSource({ guard }),
  guard,
});
