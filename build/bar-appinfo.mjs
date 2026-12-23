import { appinfo } from './appinfo.mjs';

/** The doorbell bar app: its own small web app next to the main one (src/bar). */
export const BAR_APP_ID = 'com.family.ringtv.bar';

/**
 * An overlay window (above the app playing, which keeps its process, video and decoders) with a
 * see-through background: the live-bar spike's `overlay` + `transparent` combination, the same on
 * webOS 23 and webOS 5 without root. Not in the launcher: only the alerts service opens it.
 */
export function barAppinfo() {
  const main = appinfo();
  return {
    id: BAR_APP_ID,
    version: main.version,
    vendor: main.vendor,
    type: 'web',
    main: 'index.html',
    title: 'Ring doorbell bar',
    icon: 'icon.png',
    largeIcon: 'largeIcon.png',
    resolution: '1920x1080',
    disableBackHistoryAPI: true,
    defaultWindowType: 'overlay',
    transparent: true,
    noSplashOnLaunch: true,
    spinnerOnLaunch: false,
    visible: false,
    // Its only Luna call: Watch opens Ring (applicationManager/launch). Its reports go to the alerts
    // service's loopback port (plain HTTP, not Luna), and its pictures to Ring.
    requiredACG: ['application.launcher'],
  };
}
