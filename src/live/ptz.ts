/**
 * Pan/tilt for cameras that can move, as JSON-RPC over a live signalling session (signalSession.ts).
 * Step movement only: one bounded step per call, at most one step in flight, never retried.
 * An acknowledged step is not proof the camera moved: read the position with get() for that.
 */
import type { SignalSession } from './signalSession';

export type PtzAxis = 'pan' | 'tilt';
export type PtzDirection = 'LEFT' | 'RIGHT' | 'UP' | 'DOWN';
/** Ring's halt reasons; anything else (or none) is reported as OTHER. */
export type PtzHaltReason = 'LIMIT_REACHED' | 'CALIBRATION_LOST' | 'OTHER';
/** `halted`: PTZ.<Axis>.Halted; `aborted`: PTZ.<Axis>.Aborted. */
export type PtzHaltKind = 'halted' | 'aborted';

export interface PtzPosition {
  pan: number;
  tilt: number;
}

export interface Ptz {
  /** PTZ.Get: the current angles. Rejects INVALID_POSITION on a malformed reply, or with the rpc's error. */
  get(): Promise<PtzPosition>;
  /**
   * PTZ.Pan.Step (LEFT/RIGHT) or PTZ.Tilt.Step (UP/DOWN). Resolves when the camera acknowledges.
   * Rejects BUSY (nothing sent) while another step is in flight, BAD_DIRECTION (nothing sent) for a
   * direction that does not belong to the axis, or with the rpc's error (RPC_TIMEOUT,
   * RPC_REMOTE_ERROR, SESSION_NOT_READY, SESSION_CLOSED...). Never retried, never queued.
   */
  step(axis: PtzAxis, dir: PtzDirection): Promise<void>;
  /** True while a step waits for its acknowledgement. */
  readonly busy: boolean;
  /** PTZ.(Pan|Tilt).(Halted|Aborted) notifications. Returns an unsubscribe. */
  onHalted(cb: (axis: PtzAxis, reason: PtzHaltReason, kind: PtzHaltKind) => void): () => void;
}

const STEP_METHOD: { [A in PtzAxis]: string } = { pan: 'PTZ.Pan.Step', tilt: 'PTZ.Tilt.Step' };
const AXIS_DIRECTIONS: { [A in PtzAxis]: PtzDirection[] } = { pan: ['LEFT', 'RIGHT'], tilt: ['UP', 'DOWN'] };
const HALT = /^PTZ\.(Pan|Tilt)\.(Halted|Aborted)$/;

function isAngle(v: unknown): v is number {
  return typeof v === 'number' && isFinite(v);
}

export function createPtz(session: Pick<SignalSession, 'rpc' | 'onNotification'>): Ptz {
  let inFlight = false;

  return {
    get() {
      return session.rpc('PTZ.Get', {}).then((raw: any) => {
        if (!raw || !isAngle(raw.panAngle) || !isAngle(raw.tiltAngle)) throw new Error('INVALID_POSITION');
        return { pan: raw.panAngle, tilt: raw.tiltAngle };
      });
    },
    step(axis, dir) {
      const allowed = Object.prototype.hasOwnProperty.call(AXIS_DIRECTIONS, axis) ? AXIS_DIRECTIONS[axis] : null;
      if (!allowed || allowed.indexOf(dir) < 0) return Promise.reject(new Error('BAD_DIRECTION'));
      if (inFlight) return Promise.reject(new Error('BUSY'));
      inFlight = true;
      const done = () => {
        inFlight = false;
      };
      return session.rpc(STEP_METHOD[axis], { direction: dir }).then(
        () => {
          done();
        },
        (e) => {
          done();
          throw e;
        },
      );
    },
    get busy() {
      return inFlight;
    },
    onHalted(cb) {
      return session.onNotification((method, params) => {
        const m = HALT.exec(method);
        if (!m) return;
        const reason = params.reason === 'LIMIT_REACHED' || params.reason === 'CALIBRATION_LOST' ? params.reason : 'OTHER';
        cb(m[1] === 'Pan' ? 'pan' : 'tilt', reason, m[2] === 'Halted' ? 'halted' : 'aborted');
      });
    },
  };
}
