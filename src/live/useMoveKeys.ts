import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { toRemoteKey } from '../platform/keys';
import type { RemoteKey } from '../platform/keys';
import type { Ptz, PtzAxis, PtzDirection, PtzPosition } from './ptz';

/** The hint while Move mode is on. */
export const MOVE_HINT = 'Use the arrows to move the camera · Back to finish';
/** A step stopped at the end of the camera's travel (PTZ Halted / LIMIT_REACHED). */
export const MSG_MOVE_LIMIT = "Can't move further that way";
/** No session to move with (lost, reconnecting), or the camera refused or never answered a step. */
export const MSG_MOVE_UNAVAILABLE = "Move isn't available right now";
/** The limit and failed-step messages show this long, then the hint comes back. */
export const MOVE_FLASH_MS = 2000;
/**
 * A step's acknowledgement comes about 300 ms in, while the camera is still moving (Task 5 on the
 * TV: Pan 9 read at the ack, 14 once still). So after the ack the position is read about this often
 * until two reads in a row agree...
 */
export const SETTLE_POLL_MS = 400;
/** ...or until this long after the ack has passed; then the last read is shown. */
export const SETTLE_MAX_MS = 1500;

export type MoveArrow = 'left' | 'right' | 'up' | 'down';

const STEPS: { [k: string]: [PtzAxis, PtzDirection] } = {
  left: ['pan', 'LEFT'],
  right: ['pan', 'RIGHT'],
  up: ['tilt', 'UP'],
  down: ['tilt', 'DOWN'],
};

export interface MoveKeysOptions {
  /**
   * Move mode may be on: the screen is on top with a picture, and nothing else needs the keys (no
   * siren, Replies panel, Yes/No question or doorbell bar). Turning false ends Move mode at once,
   * with no focus change (Stop siren keeps its own).
   */
  enabled: boolean;
  /** The live session's pan/tilt adapter; null while there is none (connecting, lost, reconnecting). */
  ptz: Ptz | null;
  /** Back ended Move mode: the screen puts the focus back on Move. */
  onBack(): void;
}

export interface MoveKeys {
  /** Move mode is on: it has the arrows, OK and Back. */
  active: boolean;
  /** What the hint line says. */
  hint: string;
  /** The arrow whose step is in flight; null when none. */
  moving: MoveArrow | null;
  /** The camera's angles as last read after a step (PTZ.Get); null before the first. */
  position: PtzPosition | null;
  /** The bar's Move button. Nothing unless enabled. */
  start(): void;
  /** Ends Move mode without a focus change (e.g. something else must have OK now). */
  exit(): void;
  /** For useAutoHide's `ignoreKeys`: the keys Move mode takes now. Stable. */
  ignoreKeys(k: RemoteKey): boolean;
}

/**
 * Move camera (camera controls Task 4). While on, Move mode owns the arrows: each press sends one
 * pan or tilt step, and while a step is in flight (or the camera is still settling after it)
 * further presses are dropped, never queued (Review Focus 4). After each acknowledged step the
 * position is read until it holds still, and only then shown (see settle). OK does nothing;
 * Back finishes. Keys are read on the window in the capture phase and stopped there, before the
 * zoom (which the screen also turns off meanwhile, Review Focus 1), useAutoHide and the focus
 * system. No adapter (the session was lost): the hint says so and the arrows send nothing until
 * the next session's adapter arrives.
 */
export function useMoveKeys(opts: MoveKeysOptions): MoveKeys {
  const [on, setOn] = useState(false);
  const [moving, setMoving] = useState<MoveArrow | null>(null);
  const [position, setPosition] = useState<PtzPosition | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const onRef = useRef(false);
  const usableRef = useRef(false);
  usableRef.current = opts.enabled;
  const ptzRef = useRef<Ptz | null>(opts.ptz);
  ptzRef.current = opts.ptz;
  const onBackRef = useRef(opts.onBack);
  onBackRef.current = opts.onBack;
  /** The adapter whose step is in flight (a step on an older one settles on its own). */
  const inFlight = useRef<Ptz | null>(null);
  /** Bumped per step: only the latest step's position read is shown. */
  const stepSeq = useRef(0);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  const clearFlash = () => {
    if (flashTimer.current !== null) clearTimeout(flashTimer.current);
    flashTimer.current = null;
    setFlash(null);
  };
  const showFlash = (msg: string) => {
    if (flashTimer.current !== null) clearTimeout(flashTimer.current);
    setFlash(msg);
    flashTimer.current = setTimeout(() => {
      flashTimer.current = null;
      setFlash(null);
    }, MOVE_FLASH_MS);
  };
  const setActive = (v: boolean) => {
    onRef.current = v;
    setOn(v);
    if (!v) clearFlash();
  };

  const takes = (k: RemoteKey): boolean =>
    onRef.current && usableRef.current && (!!STEPS[k] || k === 'ok' || k === 'back');
  const takesRef = useRef(takes);
  takesRef.current = takes;

  const press = (k: MoveArrow) => {
    const ptz = ptzRef.current;
    // No adapter, or a step still in flight (ours, or the adapter's own lock): dropped.
    if (!ptz || inFlight.current === ptz || ptz.busy) return;
    const step = STEPS[k];
    const seq = ++stepSeq.current;
    inFlight.current = ptz;
    setMoving(k);
    const settled = () => {
      if (inFlight.current !== ptz) return;
      inFlight.current = null;
      if (alive.current) setMoving(null);
    };
    ptz.step(step[0], step[1]).then(
      () => {
        if (!alive.current || ptzRef.current !== ptz) {
          settled();
          return;
        }
        // The step lock is held until the camera has settled: no step overlaps a read.
        settle(ptz, (pos) => {
          if (pos && alive.current && ptzRef.current === ptz && seq === stepSeq.current) setPosition(pos);
          settled();
        });
      },
      (e) => {
        settled();
        if (!alive.current || ptzRef.current !== ptz || !onRef.current) return;
        const code = e && e.message;
        // A closed session's adapter is about to go: the hint says so on its own.
        if (code === 'BUSY' || code === 'SESSION_CLOSED') return;
        showFlash(MSG_MOVE_UNAVAILABLE);
      },
    );
  };
  const pressRef = useRef(press);
  pressRef.current = press;

  /**
   * Reads the position until it holds still: PTZ.Get now, then about every SETTLE_POLL_MS (one read
   * at a time, never overlapping) until two reads in a row agree, or SETTLE_MAX_MS after the ack.
   * No read starts after that; one still outstanding is waited for (so the next step never overlaps
   * it). `done` gets the agreed (or last) position, null if no read succeeded. Read failures are quiet.
   */
  const settle = (ptz: Ptz, done: (pos: PtzPosition | null) => void) => {
    let last: PtzPosition | null = null;
    let finished = false;
    let outstanding = false;
    let pastDeadline = false;
    let next: ReturnType<typeof setTimeout> | null = null;
    const finish = (pos: PtzPosition | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      if (next !== null) clearTimeout(next);
      next = null;
      done(pos);
    };
    const deadline = setTimeout(() => {
      pastDeadline = true;
      if (!outstanding) finish(last);
    }, SETTLE_MAX_MS);
    const read = () => {
      next = null;
      if (finished) return;
      // Gone (another session, or the screen): stop reading.
      if (!alive.current || ptzRef.current !== ptz) return finish(null);
      outstanding = true;
      const startedAt = Date.now();
      const after = () => {
        outstanding = false;
        if (finished) return true;
        if (pastDeadline || !alive.current || ptzRef.current !== ptz) {
          finish(last);
          return true;
        }
        return false;
      };
      const again = () => {
        // About SETTLE_POLL_MS from this read's start, never before its answer.
        next = setTimeout(read, Math.max(0, SETTLE_POLL_MS - (Date.now() - startedAt)));
      };
      ptz.get().then(
        (pos) => {
          const agrees = !!last && last.pan === pos.pan && last.tilt === pos.tilt;
          last = pos;
          if (after()) return;
          if (agrees) finish(pos);
          else again();
        },
        () => {
          if (!after()) again();
        },
      );
    };
    read();
  };

  // A layout effect: turning off must take effect before the next key (Stop siren gets OK at once).
  useLayoutEffect(() => {
    if (!opts.enabled && onRef.current) setActive(false);
  }, [opts.enabled]);

  // Another session (or none): its position is not this one's.
  useEffect(() => {
    setPosition(null);
    setMoving(null);
  }, [opts.ptz]);

  const listening = on && opts.enabled;
  useLayoutEffect(() => {
    if (!listening) return undefined;
    const onKey = (ev: KeyboardEvent) => {
      const k = toRemoteKey(ev);
      if (!k || !takesRef.current(k)) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (k === 'back') {
        setActive(false);
        onBackRef.current();
      } else if (k !== 'ok') pressRef.current(k as MoveArrow);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening]);

  // Halts are only of interest while Move mode is on.
  useEffect(() => {
    if (!listening || !opts.ptz) return undefined;
    return opts.ptz.onHalted((_axis, reason) => {
      if (reason === 'LIMIT_REACHED') showFlash(MSG_MOVE_LIMIT);
    });
  }, [listening, opts.ptz]);

  useEffect(
    () => () => {
      alive.current = false;
      if (flashTimer.current !== null) clearTimeout(flashTimer.current);
    },
    [],
  );

  const start = useCallback(() => {
    if (!usableRef.current || onRef.current) return;
    setActive(true);
  }, []);
  const exit = useCallback(() => {
    if (onRef.current) setActive(false);
  }, []);
  const ignoreKeys = useCallback((k: RemoteKey) => takesRef.current(k), []);

  const hint = flash || (opts.ptz ? MOVE_HINT : MSG_MOVE_UNAVAILABLE);
  return { active: listening, hint, moving, position, start, exit, ignoreKeys };
}
