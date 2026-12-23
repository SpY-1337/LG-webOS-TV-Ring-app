import type { Camera } from '../../src/ring/types';

/** The capability, health and settings fields of a test Camera: no model, cannot move, nothing reported. */
export const CAM_CAPS: Pick<Camera, 'model' | 'canMove' | 'health' | 'motionAlerts' | 'snoozeSecondsLeft' | 'light'> = {
  motionAlerts: null,
  snoozeSecondsLeft: 0,
  light: null,
  model: null,
  canMove: false,
  health: { battery: null, power: null, wifi: { rssi: null, network: null }, firmware: null, online: null },
};
