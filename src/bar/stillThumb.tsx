/**
 * The bar app's thumbnail: a still picture, never video (spec "The doorbell bar over other apps").
 * The camera's newest picture straight away, then a fresh one (extras=force) every 3 s while the
 * bar shows. Only a picture that differs from the one shown fades in, over 300 ms; the same picture
 * again changes nothing. A failed or slow request keeps the last picture; a refused access token
 * (401) takes it away (dark). A camera the guard refuses gets no request at all and stays dark.
 */
import { useEffect, useState } from 'preact/hooks';
import { isLegacy } from '../platform/flavor';
import type { StillError, StillSource } from './stillSource';

/** Start to start; never two requests at once. */
export const STILL_REFRESH_MS = 3000;
/** The fade of a changed picture (bar.css .bar-still-in, keep in step). */
export const STILL_FADE_MS = 300;
/** A request not answered by then is given up (aborted where that is safe). */
export const STILL_TIMEOUT_MS = 10000;

interface Pictures {
  /** The picture shown. */
  base: string | null;
  /** A changed picture fading in over it. */
  next: string | null;
}

export function StillThumb(props: { cameraId: number; source: StillSource }) {
  const [pics, setPics] = useState<Pictures>({ base: null, next: null });

  useEffect(() => {
    const { cameraId, source } = props;
    let alive = true;
    let base: string | null = null;
    let next: string | null = null;
    let lastSig: string | null = null;
    let tick: ReturnType<typeof setTimeout> | null = null;
    let fade: ReturnType<typeof setTimeout> | null = null;
    let ctrl: AbortController | null = null;
    /**
     * The request still out. Legacy (webOS 5): a hung one is never aborted (as SnapshotCache), and
     * no new one goes while it hangs. Modern: a timed-out one is aborted and no longer counts.
     */
    let pending: Promise<unknown> | null = null;

    const publish = () => {
      if (alive) setPics({ base, next });
    };
    const revoke = (u: string | null) => {
      if (!u) return;
      try {
        URL.revokeObjectURL(u);
      } catch (e) {
        // already gone
      }
    };
    /** Ends a fade: the new picture becomes the shown one. */
    const settle = () => {
      if (fade) clearTimeout(fade);
      fade = null;
      if (!next) return;
      const old = base;
      base = next;
      next = null;
      publish();
      revoke(old);
    };
    const show = (url: string) => {
      if (!base) {
        base = url; // the first picture: at once
        publish();
        return;
      }
      settle();
      next = url;
      publish();
      fade = setTimeout(settle, STILL_FADE_MS);
    };

    const dark = () => {
      if (fade) clearTimeout(fade);
      fade = null;
      revoke(base);
      revoke(next);
      base = null;
      next = null;
      lastSig = null;
      publish();
    };

    setPics({ base: null, next: null });
    if (!source.allows(cameraId)) return () => { alive = false; };

    const run = (force: boolean) => {
      const started = Date.now();
      const again = () => {
        if (alive) tick = setTimeout(() => run(true), Math.max(0, STILL_REFRESH_MS - (Date.now() - started)));
      };
      if (pending) {
        again();
        return;
      }
      ctrl = !isLegacy() && typeof AbortController === 'function' ? new AbortController() : null;
      const mine = ctrl;
      let done = false;
      const req = source.fetch(cameraId, force, mine ? mine.signal : undefined);
      pending = req;
      const release = () => {
        if (pending === req) pending = null;
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        if (mine) {
          mine.abort();
          release();
        }
        again();
      }, STILL_TIMEOUT_MS);
      req.then(
        (pic) => {
          release();
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (!alive) return;
          if (pic.sig !== lastSig) {
            lastSig = pic.sig;
            show(URL.createObjectURL(pic.blob));
          }
          again();
        },
        (err: StillError) => {
          release();
          if (done) return;
          done = true;
          clearTimeout(timer);
          // Ring refused the access token: dark (no picture) until a relaunch brings a fresh one.
          if (alive && err && err.code === 'unauthorized') dark();
          again();
        },
      );
    };
    run(false);

    return () => {
      alive = false;
      if (tick) clearTimeout(tick);
      if (fade) clearTimeout(fade);
      if (ctrl) {
        try {
          ctrl.abort();
        } catch (e) {
          // settled
        }
      }
      revoke(base);
      revoke(next);
    };
  }, [props.cameraId, props.source]);

  return (
    <>
      {pics.base && <img key={pics.base} class="dbar-still" src={pics.base} alt="" />}
      {pics.next && <img key={pics.next} class="dbar-still bar-still-in" src={pics.next} alt="" />}
    </>
  );
}
