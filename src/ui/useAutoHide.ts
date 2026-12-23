import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { toRemoteKey } from '../platform/keys';
import type { RemoteKey } from '../platform/keys';
import { useDialogOpen } from './router';

/**
 * Overlay visibility that fades out after `hideAfterMs` without a poke. While `active`, every
 * remote key except Back pokes it, and the first key pressed while it is hidden only reveals it:
 * a capture-phase listener on the document stops that key before focus movement or OK handling
 * (both listen in the bubble phase) can see it. Back is never held back. `hold` keeps it visible
 * (no timer) until released, which then starts a normal wait. A router Yes/No question that is
 * open holds it too, so its first key is never eaten just to reveal the overlay. Inactive: always
 * visible, no timer, keys pass through. `initialHideAfterMs` lengthens only the first wait.
 * `passKeys`: a key pressed while hidden reveals and still does its job (Shuffle's Right skips at once).
 * `ignoreKeys`: keys it returns true for (read at key time) pass straight through, hidden or not:
 * no reveal, no poke, never swallowed (the arrows that pan a zoomed picture, see useZoomKeys).
 */
export function useAutoHide(opts: {
  active: boolean;
  hideAfterMs?: number;
  initialHideAfterMs?: number;
  hold?: boolean;
  passKeys?: boolean;
  ignoreKeys?: (k: RemoteKey) => boolean;
}): { visible: boolean; poke(): void } {
  const dialogOpen = useDialogOpen();
  const hold = !!opts.hold || dialogOpen;
  const hideAfter = opts.hideAfterMs === undefined ? 4000 : opts.hideAfterMs;
  const [visible, setVisible] = useState(true);
  const visibleRef = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRef = useRef(opts.active);
  const hideAfterRef = useRef(hideAfter);
  const holdRef = useRef(hold);
  const passRef = useRef(!!opts.passKeys);
  passRef.current = !!opts.passKeys;
  const ignoreRef = useRef(opts.ignoreKeys);
  ignoreRef.current = opts.ignoreKeys;
  const wasHeld = useRef(hold);
  activeRef.current = opts.active;
  holdRef.current = hold;
  hideAfterRef.current = hideAfter;

  const show = (v: boolean) => {
    visibleRef.current = v;
    setVisible(v);
  };
  const clear = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const schedule = (ms: number) => {
    clear();
    if (holdRef.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      show(false);
    }, ms);
  };

  const poke = useCallback(() => {
    if (!activeRef.current) return;
    show(true);
    schedule(hideAfterRef.current);
  }, []);

  useEffect(() => {
    if (hold === wasHeld.current) return;
    wasHeld.current = hold;
    if (!activeRef.current) return;
    show(true);
    schedule(hideAfterRef.current);
  }, [hold]);

  useEffect(() => {
    if (!opts.active) {
      clear();
      show(true);
      return;
    }
    show(true);
    schedule(opts.initialHideAfterMs === undefined ? hideAfterRef.current : opts.initialHideAfterMs);
    const onKey = (ev: KeyboardEvent) => {
      const k = toRemoteKey(ev);
      if (!k || k === 'back') return;
      const ignore = ignoreRef.current;
      if (ignore && ignore(k)) return;
      if (!visibleRef.current && !passRef.current) {
        ev.stopPropagation();
        ev.preventDefault();
      }
      poke();
    };
    // Magic Remote pointer: moving it also brings the overlay back (never swallowed).
    const onMove = () => { if (activeRef.current) poke(); };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousemove', onMove);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousemove', onMove);
      clear();
    };
  }, [opts.active]);

  return { visible, poke };
}
