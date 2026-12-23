import type { RingClient } from './client';
import { LoggedOutError } from './types';
import { signalLevel } from './signal';
import type { Camera, CameraHealth, Location } from './types';

const DEVICES_URL = 'https://api.ring.com/clients_api/ring_devices';
const LOCATIONS_URL = 'https://api.ring.com/devices/v1/locations';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Raw = any;

function iconFor(kind: string, isDoorbell: boolean): Camera['iconName'] {
  if (isDoorbell) return 'alerts';
  if (kind.indexOf('stickup_cam_mini') === 0) return 'stickupCam';
  if (kind.indexOf('spotlight') === 0) return 'spotlight';
  return 'camera';
}

const WIRED_PREFIXES = ['spotlightw', 'floodlight', 'cocoa_floodlight', 'hp_cam', 'stickup_cam_elite'];

/** Wired by kind (the Ring app's battery cameras never use these). */
function wiredKind(kind: string): boolean {
  if (kind.indexOf('_wired') >= 0) return true;
  for (let i = 0; i < WIRED_PREFIXES.length; i++) if (kind.indexOf(WIRED_PREFIXES[i]) === 0) return true;
  return false;
}

/**
 * Friendly names, only for kinds a public source maps exactly to one name. Any other kind shows as
 * itself. Source: python-ring-doorbell at commit 486193a80e7c924a0ab14b04d47305e1b36e419e:
 * - stickup_cam_mini_ptz_v1 (INDOOR_CAM_PTZ_KINDS) and stickup_cam_mini_v2 (INDOOR_CAM_GEN2_KINDS):
 *   https://github.com/python-ring-doorbell/python-ring-doorbell/blob/486193a80e7c924a0ab14b04d47305e1b36e419e/ring_doorbell/stickup_cam.py#L57-L60
 * - lpd_v2 (DOORBELL_PRO_KINDS):
 *   https://github.com/python-ring-doorbell/python-ring-doorbell/blob/486193a80e7c924a0ab14b04d47305e1b36e419e/ring_doorbell/doorbot.py#L95-L96
 * - Kind lists: https://github.com/python-ring-doorbell/python-ring-doorbell/blob/486193a80e7c924a0ab14b04d47305e1b36e419e/ring_doorbell/const.py#L165-L180
 * Left out: spotlightw_v2, whose name there depends on another field ("Spotlight Cam " + ring_cam_setup_flow).
 */
const MODELS: { [kind: string]: string } = {
  stickup_cam_mini_ptz_v1: 'Pan-Tilt Indoor Cam',
  stickup_cam_mini_v2: 'Indoor Cam (2nd Gen)',
  lpd_v2: 'Doorbell Pro',
};

function modelOf(kind: string): string | null {
  if (!kind) return null;
  return Object.prototype.hasOwnProperty.call(MODELS, kind) ? MODELS[kind] : kind;
}

/** The pan/tilt step commands Move uses (Task 3); a camera listing one can move. */
const PTZ_STEP_RPCS = ['PTZ.Pan.Step', 'PTZ.Tilt.Step'];

/**
 * The capability gate: Ring's own device data says the camera pans and tilts. A `ptz` kind, or a
 * step command in `health.supported_rpc_commands`. Not a list of models, and `ptz_setup_complete` is
 * neither required nor enough (it is on non-pan/tilt minis too).
 */
/**
 * Live View offers Move for this camera: it can move, and it is this account's own. A camera Ring
 * lists as shared with this account (`authorized_doorbots`) gets no Move until there is evidence of
 * what a shared user may do (final review). `canMove` itself stays the camera's capability.
 */
export function offersMove(c: Camera): boolean {
  return c.canMove && !c.shared;
}

function canMoveOf(kind: string, health: Raw): boolean {
  if (kind.toLowerCase().indexOf('ptz') >= 0) return true;
  const rpcs = health.supported_rpc_commands;
  if (!Array.isArray(rpcs)) return false;
  for (let i = 0; i < PTZ_STEP_RPCS.length; i++) if (rpcs.indexOf(PTZ_STEP_RPCS[i]) >= 0) return true;
  return false;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

function healthOf(d: Raw, settings: Raw, health: Raw, alerts: Raw, hasBattery: boolean, battery: number): CameraHealth {
  const mode = settings.power_mode;
  const conn = alerts.connection;
  return {
    battery: hasBattery ? battery : null,
    power: mode === 'battery' || mode === 'wired' || mode === 'solar' ? mode : null,
    wifi: {
      rssi: typeof health.rssi === 'number' && isFinite(health.rssi) ? health.rssi : null,
      network: text(health.wifi_name),
    },
    firmware: text(health.firmware_version) || text(d.firmware_version),
    online: conn === 'online' ? true : conn === 'offline' ? false : typeof health.connected === 'boolean' ? health.connected : null,
  };
}

const positive = (v: unknown): number => (typeof v === 'number' && v > 0 ? v : 0);

/** Motion snooze seconds left: `motion_snooze.temporary` first, else the motion entry of `snooze_settings`. */
function snoozeSecondsOf(d: Raw): number {
  const temp = d.motion_snooze && d.motion_snooze.temporary;
  const fromTemp = positive(temp && temp.seconds_left);
  if (fromTemp) return fromTemp;
  const list = d.snooze_settings;
  if (!Array.isArray(list)) return 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] && list[i].event_type === 'motion') return positive(list[i].seconds_left);
  }
  return 0;
}

function toCamera(d: Raw, isDoorbell: boolean, shared: boolean): Camera {
  const kind = String(d.kind || '');
  const battery = d.battery_life === null || d.battery_life === undefined || d.battery_life === '' ? NaN : Number(d.battery_life);
  const settings = d.settings || {};
  const health = d.health || {};
  const alerts = d.alerts || {};
  const sirenSeconds = d.siren_status && Number(d.siren_status.seconds_remaining) > 0 ? Number(d.siren_status.seconds_remaining) : 0;
  const rssi = typeof health.rssi === 'number' ? health.rssi : null;
  const hasBattery = !isNaN(battery) && settings.power_mode !== 'wired' && !wiredKind(kind);
  return {
    id: d.id,
    name: d.description || 'Camera',
    kind,
    locationId: String(d.location_id || ''),
    isDoorbell,
    shared,
    batteryLife: isNaN(battery) ? null : battery,
    hasBattery,
    hasSiren: !!d.siren_status && typeof d.siren_status === 'object',
    sirenSecondsRemaining: sirenSeconds,
    loadedAt: Date.now(),
    motionAlerts: typeof d.subscribed_motions === 'boolean' ? d.subscribed_motions : null,
    // Stored as loaded, like sirenSecondsRemaining: the screens age it by loadedAt (agedRingSeconds).
    snoozeSecondsLeft: snoozeSecondsOf(d),
    light: d.led_status === 'on' || d.led_status === 'off' ? d.led_status : null,
    online: !(d.alerts && d.alerts.connection) || d.alerts.connection === 'online',
    liveViewDisabled: settings.live_view_disabled === true,
    encrypted: !!(settings.video_settings && settings.video_settings.encryption_enabled === true),
    iconName: iconFor(kind, isDoorbell),
    signal: { rssi, level: signalLevel(rssi, typeof health.rssi_category === 'string' ? health.rssi_category : null) },
    privacyCover: alerts.privacy_cover_enabled === true || health.privacy_cover_enabled === true,
    model: modelOf(kind),
    canMove: canMoveOf(kind, health),
    health: healthOf(d, settings, health, alerts, hasBattery, battery),
  };
}

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function fetchLocations(client: Pick<RingClient, 'request'>): Promise<Location[]> {
  const devices = await client.request<Raw>(DEVICES_URL);
  const cameras: Camera[] = [];
  const add = (list: Raw, doorbell: boolean, shared: boolean): void => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) cameras.push(toCamera(list[i], doorbell, shared));
  };
  add(devices && devices.doorbots, true, false);
  add(devices && devices.authorized_doorbots, true, true);
  add(devices && devices.stickup_cams, false, false);
  cameras.sort((a, b) => (a.isDoorbell === b.isDoorbell ? byName(a.name, b.name) : a.isDoorbell ? -1 : 1));

  let named: Array<{ id: string; name: string }> | null = null;
  try {
    const res = await client.request<Raw>(LOCATIONS_URL);
    const list = res && res.user_locations;
    if (Array.isArray(list)) named = list.map((l: Raw) => ({ id: String(l.location_id), name: String(l.name || 'Home') }));
  } catch (e) {
    if (e instanceof LoggedOutError) throw e;
    named = null;
  }
  if (!named) return [{ id: 'home', name: 'Home', cameras }];

  const locations: Location[] = named.map((l) => ({ id: l.id, name: l.name, cameras: [] }));
  const orphans: Camera[] = [];
  cameras.forEach((c) => {
    const loc = locations.filter((l) => l.id === c.locationId)[0];
    (loc ? loc.cameras : orphans).push(c);
  });
  if (orphans.length) locations.push({ id: 'home', name: 'Home', cameras: orphans });
  locations.sort((a, b) => byName(a.name, b.name));
  return locations;
}
