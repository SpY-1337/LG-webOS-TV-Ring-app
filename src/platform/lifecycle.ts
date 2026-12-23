/**
 * App visibility on webOS. The page is hidden when the user presses Home, switches input or the
 * TV goes to standby; `webOSRelaunch` fires when the launcher reopens the still-running app.
 */

export function isVisible(): boolean {
  return !document.hidden;
}

/** Whether the app window has focus (true where the platform cannot tell). */
export function hasFocus(): boolean {
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
}

/** Calls `cb(false)` when the app is hidden and `cb(true)` when it is shown again. */
export function onVisibilityChange(cb: (visible: boolean) => void): () => void {
  const onChange = () => cb(isVisible());
  const onRelaunch = () => {
    // LG's lifecycle guidance: a relaunched app brings itself to the foreground.
    const w = window as any;
    const sys = w.webOSSystem || w.PalmSystem;
    try {
      if (sys && typeof sys.activate === 'function') sys.activate();
    } catch (e) {
      // not on a TV
    }
    cb(true);
  };
  document.addEventListener('visibilitychange', onChange);
  document.addEventListener('webOSRelaunch', onRelaunch);
  return () => {
    document.removeEventListener('visibilitychange', onChange);
    document.removeEventListener('webOSRelaunch', onRelaunch);
  };
}

/**
 * Calls `cb(false)` when the app window loses focus and `cb(true)` when it gets it back.
 *
 * On webOS 23 Home or another app first blurs the window; ~40 ms later the platform suspends
 * the page's media and only then fires visibilitychange (measured on the TV). A WebRTC <video>
 * still playing at that moment leaves the app process unable to receive any live video again,
 * so blur is the moment to let go of streams. It also fires when a system menu takes focus
 * while the app stays visible; focus follows when the app has it back.
 */
export function onFocusChange(cb: (focused: boolean) => void): () => void {
  const onBlur = () => cb(false);
  const onFocus = () => cb(true);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  return () => {
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
  };
}
