import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import type { LiveSession } from '../live/liveSession';
import { hasFocus, isVisible, onFocusChange, onVisibilityChange } from '../platform/lifecycle';

/** Shows `stream` in `video` (if not already) and starts playback; autoplay refusals are ignored. */
export function attachStream(video: HTMLVideoElement, stream: MediaStream | null): void {
  if (video.srcObject !== stream) video.srcObject = stream;
  if (stream) {
    const p = video.play();
    if (p && p.catch) p.catch(() => {});
  }
}

/**
 * <video> elements handed over with their stream (the doorbell bar's thumbnail, on OK): the
 * LiveVideo letting go of one keeps its stream attached, and one LiveVideo may adopt it, once.
 */
const handedOff: WeakSet<HTMLVideoElement> = new WeakSet();
/**
 * The LiveVideo that has each <video> now. Preact runs useEffect cleanups of an unmounted component
 * after paint, which is after the adopting view took the element over: the old cleanup must leave
 * an element it no longer owns alone.
 */
const owners: WeakMap<HTMLVideoElement, object> = new WeakMap();

/** Marks `video` as handed over: its LiveVideo unmounting leaves the stream on it for the next one. */
export function handOffVideo(video: HTMLVideoElement): void {
  handedOff.add(video);
}

/**
 * A handed-over <video> that no view adopted after all (its view went inactive first): it lets go
 * of the stream, and can no longer be adopted.
 */
export function releaseHandedVideo(video: HTMLVideoElement): void {
  handedOff.delete(video);
  video.srcObject = null;
}

/**
 * A <video> showing `session.stream` (re-attached whenever the session reports a change, e.g.
 * after Ring ended a session and a new one started, or when `session` itself changes). It lets
 * go of the stream while the app window is unfocused or hidden (see onFocusChange).
 *
 * `adopt`: a handed-over <video> (handOffVideo) already playing this session's stream. It is moved
 * into this view and restyled instead of rendering a new one, so the picture carries on: on webOS a
 * stream attached to a fresh <video> needs seconds before it plays smoothly again. Used once.
 */
export function LiveVideo(props: {
  session: Pick<LiveSession, 'stream' | 'onChange'>;
  muted: boolean;
  /** Freezes the picture (the stream keeps running); playing again jumps back to live. */
  paused?: boolean;
  class?: string;
  style?: { [k: string]: string };
  adopt?: HTMLVideoElement | null;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const me = useRef({}).current;
  // Decided once, at mount.
  const adoptRef = useRef<HTMLVideoElement | null | undefined>(undefined);
  if (adoptRef.current === undefined) adoptRef.current = props.adopt && handedOff.has(props.adopt) ? props.adopt : null;
  const adopted = adoptRef.current;

  // Before the stream effect below: the adopted <video> moves in and takes this view's class and
  // style. This runs in the render right after the bar was removed (a microtask, before any task).
  // Chromium 94 (webOS 23) does not pause the briefly detached element (measured); Chromium 68 may
  // pause a removed media element at once, and then the stream and `paused` effects below resume it
  // (play()). Whether the picture carries on without a gap there is for the lgtv2 check to show.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!adopted || !host) return undefined;
    handedOff.delete(adopted);
    owners.set(adopted, me);
    adopted.className = props.class || 'live-video';
    adopted.removeAttribute('style');
    if (props.style) for (const k of Object.keys(props.style)) adopted.style.setProperty(k, props.style[k]);
    adopted.autoplay = true;
    adopted.setAttribute('playsinline', '');
    host.appendChild(adopted);
    ref.current = adopted;
    return () => {
      ref.current = null;
      if (adopted.parentNode) adopted.parentNode.removeChild(adopted);
    };
  }, []);
  const pausedRef = useRef(!!props.paused);
  pausedRef.current = !!props.paused;

  useEffect(() => {
    // While the window is unfocused or the page hidden, the video holds no stream: on webOS 23 a
    // WebRTC <video> still playing when the app goes to the background breaks live video for the
    // whole app process. webOS 23 blurs first; webOS 5 hides first; a pop-up can mount unfocused.
    let blurred = !hasFocus();
    let hidden = !isVisible();
    // Kept for the cleanup: Preact has already cleared the ref by the time an unmount cleans up.
    const video = ref.current;
    if (video) owners.set(video, me);
    const attach = () => {
      if (!ref.current) return;
      attachStream(ref.current, blurred || hidden ? null : props.session.stream);
      if (pausedRef.current) ref.current.pause();
    };
    attach();
    const offFocus = onFocusChange((focused) => {
      blurred = !focused;
      attach();
    });
    // Visible again (or webOSRelaunch) counts as being back, even before the focus event.
    const offVisible = onVisibilityChange((visible) => {
      hidden = !visible;
      if (visible) blurred = false;
      attach();
    });
    const offChange = props.session.onChange(attach);
    return () => {
      offFocus();
      offVisible();
      offChange();
      // Let go of the stream now (as the Player does), so the TV's decoder is freed at once. A
      // handed-over <video> keeps it: the view adopting it carries on with it.
      if (video && video.srcObject && owners.get(video) === me && !handedOff.has(video)) video.srcObject = null;
    };
  }, [props.session]);

  useEffect(() => {
    if (ref.current) ref.current.muted = props.muted;
  }, [props.muted]);

  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    if (props.paused) v.pause();
    else {
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    }
  }, [props.paused]);

  if (adopted) return <div class="live-video-host" ref={hostRef} />;
  return <video class={props.class || 'live-video'} style={props.style} ref={ref} autoPlay playsInline />;
}
