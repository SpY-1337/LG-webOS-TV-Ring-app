// Glyph codepoints in rs_iconfont (from the Ring APK's rs_icon_* strings).
export const ICONS = {
  camera: '',
  cameraFilled: '',
  cameraDisabled: '',
  liveView: '',
  liveViewDisabled: '',
  alerts: '',
  alertsFilled: '',
  event: '',
  motion: '',
  person: '',
  play: '',
  pause: '',
  speaker: '',
  speakerOff: '',
  battery0: '',
  battery20: '',
  battery50: '',
  battery80: '',
  battery100: '',
  batteryCharging: '',
  offline: '',
  lock: '',
  gridView: '',
  // rs_icon_grid_view_outline is ea6f in the APK (e96f is rs_icon_rules_timed).
  gridViewOutline: '',
  settingsGear: '',
  backArrow: '',
  close: '',
  check: '',
  info: '',
  warning: '',
  refresh: '',
  home: '',
  logout: '',
  ringLogo: '',
  spotlight: '',
  stickupCam: '',
  wifi1: '',
  wifi2: '',
  wifi3: '',
  wifi4: '',
  // rs_icon_light (a light bulb), for the Doorbell lights (Philips Hue) mark.
  light: '',
  multipleLocations: '',
} as const;

export type IconName = keyof typeof ICONS;

/** The filled glyph a focused card or button swaps to, where the Ring font has one. */
const FILLED: { [k in IconName]?: IconName } = {
  camera: 'cameraFilled',
  alerts: 'alertsFilled',
  gridViewOutline: 'gridView',
};

/** `name`'s filled variant when `focused` and the font has one; otherwise `name`. */
export function iconFor(name: IconName, focused: boolean): IconName {
  return (focused && FILLED[name]) || name;
}
