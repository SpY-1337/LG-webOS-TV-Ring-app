import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { canHandOff, cancelOffer, offerSession } from '../live/handoff';
import { createLiveSession } from '../live/liveSession';
import type { CreateSession, LiveSession, LiveState } from '../live/liveSession';
import { isLegacy } from '../platform/flavor';
import { isVisible, onVisibilityChange } from '../platform/lifecycle';
import { Button } from './Button';
import { Icon } from './Icon';
import { LiveVideo, handOffVideo } from './LiveVideo';
import { useBackHandler } from './focus/FocusProvider';
import { useTopRoute } from './router';
import type { Route } from './router';

/** The bar closes by itself this long after the (latest) doorbell press, keys or no keys. */
export const DOORBELL_BAR_MS = 30000;

/**
 * Screens that already play video. On the legacy build (one <video> at a time) the bar shows the
 * camera's latest still over these instead of a second, live <video>.
 */
const VIDEO_UNDER: Route['name'][] = ['live', 'doorbell', 'multiview', 'shuffle', 'player'];

/**
 * The doorbell drop-down bar, shown in the router's notice slot (which gives it the keys): a live,
 * silent thumbnail of the camera, who is at the door, and Watch. OK runs `onWatch` (the full
 * doorbell view), Back runs `onClose`, and so does the end of DOORBELL_BAR_MS. A new `ring` value
 * (another press of the same camera) restarts that wait; another camera restarts it too and
 * switches the thumbnail. On Watch a running thumbnail session is handed to the full view
 * (live/handoff), which claims it and turns its sound on; one that cannot be handed over is stopped
 * before `onWatch` runs, so a new one never overlaps it. Back, the timer and hiding stop it.
 */
export function DoorbellBar(props: {
  cameraId: number;
  cameraName?: string;
  /** Bumped by each doorbell press: restarts the wait. */
  ring?: number;
  onWatch(): void;
  onClose(): void;
  createSession?: CreateSession;
  /**
   * A still-picture thumbnail drawn instead of the live one (the doorbell bar app over other apps,
   * src/bar): with it the bar starts no live session and leaves the snapshot cache alone. Absent
   * (the app's own bar), the thumbnail is live as before.
   */
  still?: ComponentChildren;
  /** 'motion' reads "Motion at the {name}" (the bar app over other apps); a doorbell press by default. */
  kind?: 'ding' | 'motion';
}) {
  const { client, cameras, snapshots } = useApp();
  const top = useTopRoute();
  const camera = cameras.filter((c) => c.id === props.cameraId)[0];
  const name = (camera && camera.name) || props.cameraName || 'door';
  const stillOnly = isLegacy() && VIDEO_UNDER.indexOf(top().name) >= 0;
  // Legacy Shuffle shows cached stills only (stillScheduler's 'static' mode: a fetch over its live
  // video is what the 77" soaks tied to renderer restarts), so the bar does the same there.
  const fetchStill = stillOnly && top().name !== 'shuffle';
  /** The caller draws the thumbnail (a still picture): never a live session. */
  const ownStill = props.still !== undefined;

  const make = props.createSession || createLiveSession;
  const makeRef = useRef(make);
  makeRef.current = make;
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const propsRef = useRef(props);
  propsRef.current = props;

  /** Closed by Watch, Back, the timer or the app hiding: nothing starts again. */
  const [done, setDone] = useState(false);
  const doneRef = useRef(false);
  const [session, setSession] = useState<LiveSession | null>(null);
  const sessionRef = useRef<LiveSession | null>(null);
  const [state, setState] = useState<LiveState>('connecting');
  const [, setSnapTick] = useState(0);
  const thumbRef = useRef<HTMLDivElement | null>(null);

  const stopSession = () => {
    const s = sessionRef.current;
    if (!s) return;
    sessionRef.current = null;
    setSession(null);
    Promise.resolve(s.stop()).catch(() => {});
  };
  const finish = (watch: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    setDone(true);
    const s = sessionRef.current;
    if (watch && s && canHandOff(s)) {
      // Hand the running stream to the full view (it claims it as it opens, and turns the sound
      // on): no liveview/end and new start, so the picture just carries on.
      // Its <video> goes along, still playing, so the full view moves it in rather than starting a
      // new one (on webOS that costs seconds of picture).
      const video = thumbRef.current ? (thumbRef.current.querySelector('video') as HTMLVideoElement | null) : null;
      if (video) handOffVideo(video);
      sessionRef.current = null;
      setSession(null);
      offerSession(propsRef.current.cameraId, s, video);
    } else {
      stopSession();
      cancelOffer();
    }
    if (watch) propsRef.current.onWatch();
    else propsRef.current.onClose();
  };

  // The live thumbnail. A layout effect, like LiveView's: its cleanup ends the session in the same
  // commit that drops the bar or switches the camera.
  const hasCamera = !!camera;
  // A doorbell answer that lands just as the app goes to the background: close at once, and start
  // nothing (declared before the session effect, so that sees `done`).
  useLayoutEffect(() => {
    if (!isVisible()) finish(false);
  }, []);
  useLayoutEffect(() => {
    if (ownStill || stillOnly || !hasCamera || doneRef.current) return undefined;
    const cam = cameraRef.current;
    if (!cam) return undefined;
    const s = makeRef.current(client, cam, { audio: false });
    sessionRef.current = s;
    const off = s.onChange((st) => setState(st));
    setState('connecting');
    setSession(s);
    s.start();
    return () => {
      off();
      if (sessionRef.current === s) stopSession();
    };
  }, [props.cameraId, stillOnly, hasCamera, ownStill]);

  // The still: under the live picture while it connects, or the whole thumbnail (legacy over video;
  // fetched afresh except over Shuffle, which keeps to the cached one).
  useEffect(() => {
    if (!snapshots || ownStill) return undefined;
    const off = snapshots.subscribe(() => setSnapTick((n) => n + 1));
    if (fetchStill) snapshots.refresh([props.cameraId]).catch(() => {});
    return off;
  }, [props.cameraId, stillOnly, fetchStill, snapshots, ownStill]);

  // Auto-close: restarted only by a new doorbell press (another camera, or `ring`), never by keys.
  useEffect(() => {
    const t = setTimeout(() => finish(false), DOORBELL_BAR_MS);
    return () => clearTimeout(t);
  }, [props.cameraId, props.ring]);

  // The app going to the background ends the moment: stop the stream at once and close.
  useEffect(() => onVisibilityChange((visible) => { if (!visible) finish(false); }), []);

  useBackHandler(() => finish(false));

  const still = snapshots && !ownStill ? snapshots.get(props.cameraId) : null;
  const live = !ownStill && session && !done && state !== 'unavailable';
  return (
    <div class="dbar" role="alert">
      <div class="dbar-thumb" ref={thumbRef}>
        {ownStill && props.still}
        {still && <img class="dbar-still" src={still} alt="" />}
        {live && session && <LiveVideo session={session} muted class="dbar-video" />}
      </div>
      <div class="dbar-text">
        <div class="dbar-title">
          <Icon name="ringLogo" size={40} class="dbar-icon" />
          <span class="dbar-name">{props.kind === 'motion' ? 'Motion at the ' : "Someone's at the "}{name}</span>
        </div>
        <div class="dbar-when">Just now · press OK to see them</div>
      </div>
      <Button id="dbar-watch" label="Watch" primary autoFocus onOk={() => finish(true)} />
      <div class="dbar-hint">Back to dismiss</div>
    </div>
  );
}
