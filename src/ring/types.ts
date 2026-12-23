import type { IconName } from '../ui/icons';
import type { SignalLevel } from './signal';
/**
 * Shared Ring types. `Camera` and `Location` are added by the devices module (Task 4) and
 * `RingEvent` by the events module (Task 5).
 */

/** The saved login is gone or Ring rejected it: the user must log in again. */
export class LoggedOutError extends Error {
  constructor(message = 'Logged out of Ring') {
    super(message);
    this.name = 'LoggedOutError';
  }
}

/** Ring answered 429. */
export class RateLimitedError extends Error {
  constructor(message = 'Ring is rate-limiting requests') {
    super(message);
    this.name = 'RateLimitedError';
  }
}

/** Any other non-2xx answer from Ring. `body` is the parsed JSON, or the text. */
export class RingHttpError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, body: unknown) {
    super('Ring HTTP ' + status);
    this.name = 'RingHttpError';
    this.status = status;
    this.body = body;
  }
}

export interface Camera {
  id: number;
  name: string;
  kind: string;
  locationId: string;
  isDoorbell: boolean;
  shared: boolean;
  batteryLife: number | null;
  /** A real battery camera: has a level, is not set to wired power and is not a known wired model. */
  hasBattery: boolean;
  /** Ring sent a siren_status for this camera. */
  hasSiren: boolean;
  /** Seconds the siren still has to run (0 when quiet). */
  sirenSecondsRemaining: number;
  /** When (ms since epoch) Ring's data for this camera was loaded; the siren count is aged by it. Missing: fresh. */
  loadedAt?: number;
  /** Ring's motion alerts to the owner's phones (`subscribed_motions`); null when Ring does not report a boolean. */
  motionAlerts: boolean | null;
  /** Seconds the motion snooze still has to run as loaded (0 when not snoozed); age it by `loadedAt`. */
  snoozeSecondsLeft: number;
  /** The camera's own light from `led_status`; null when it has none or Ring says something else. */
  light: 'on' | 'off' | null;
  online: boolean;
  liveViewDisabled: boolean;
  encrypted: boolean;
  iconName: IconName;
  /** Wi-Fi strength from Ring's health data (rssi in dBm). */
  signal: { rssi: number | null; level: SignalLevel | null };
  /** The camera's privacy cover is closed (no picture to be had). */
  privacyCover: boolean;
  /** A friendly model name from `kind` (the raw kind when it is not in the table); null without a kind. */
  model: string | null;
  /**
   * Ring's device data says the camera can pan and tilt: a `ptz` kind, or a pan/tilt step command in
   * `health.supported_rpc_commands`. `features.ptz_setup_complete` is not required (owner ruling:
   * an unfinished setup still moves in the Ring app) and is no signal on its own (non-pan/tilt minis carry it).
   */
  canMove: boolean;
  /** What Ring reports about the camera's health, for the Camera info page. Missing or unreliable: null. */
  health: CameraHealth;
}

export interface CameraHealth {
  /** Battery level (%), only for a real battery camera (wired minis report a number too). */
  battery: number | null;
  /** From `settings.power_mode` only; `health.ac_power` and `external_connection` are 0/false even on wired cameras. */
  power: 'battery' | 'wired' | 'solar' | null;
  wifi: { rssi: number | null; network: string | null };
  firmware: string | null;
  online: boolean | null;
}

export interface Location {
  id: string;
  name: string;
  cameras: Camera[];
}

export interface RingEvent {
  id: string;
  cameraId: number;
  cameraName: string;
  kind: 'ding' | 'motion' | 'on_demand' | string;
  person: boolean;
  createdAt: Date;
  hasRecording: boolean;
  /** Ring's own AI description of the event, bounded; null or absent when Ring gave none. */
  description?: string | null;
}
