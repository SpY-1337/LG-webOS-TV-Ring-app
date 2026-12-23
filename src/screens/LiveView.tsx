import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { SIREN_SECONDS, setSiren } from '../ring/siren';
import { setLight } from '../ring/cameraSettings';
import { agedRingSeconds, localSecondsRemaining, markEnded, markSounded, markStopped, recentlyStopped } from '../ring/sirenState';
import { useDialogOpen, useRouter } from '../ui/router';
import { fetchCameraSignal } from '../ring/signal';
import type { Camera } from '../ring/types';
import { offersMove } from '../ring/devices';
import { SignalBadge } from '../ui/SignalBadge';
import { claimSession } from '../live/handoff';
import { createLiveSession } from '../live/liveSession';
import type { CreateSession, LiveSession, LiveState, Unavailable } from '../live/liveSession';
import type { Ptz, PtzPosition } from '../live/ptz';
import { useMoveKeys } from '../live/useMoveKeys';
import type { MoveKeys } from '../live/useMoveKeys';
import { toRemoteKey } from '../platform/keys';
import { okIsRepeat } from '../platform/okHeld';
import { Button } from '../ui/Button';
import { MSG_REFRESH_FAILED, PAGE_TITLE, PAGE_TITLE_EDIT, pageTitle } from './cameraTitle';
import { ControlBar } from '../ui/ControlBar';
import { Icon } from '../ui/Icon';
import { LiveVideo, releaseHandedVideo } from '../ui/LiveVideo';
import { fetchReplies, playReply } from '../ring/replies';
import type { QuickReply, ReplyCategory } from '../ring/replies';
import { MSG_REPLY_FAILED, RepliesPanel } from '../ui/RepliesPanel';
import { useFocusControl, useFocusable } from '../ui/focus/FocusProvider';
import { useAutoHide } from '../ui/useAutoHide';
import { ZoomLayer } from '../ui/zoom/ZoomLayer';
import { useZoomKeys } from '../ui/zoom/useZoomKeys';
import type { ZoomKeys } from '../ui/zoom/useZoomKeys';

export const LIVE_MESSAGES: { [k in Unavailable]: string } = {
  offline: 'This camera is offline.',
  liveViewDisabled: 'Live view is turned off for this camera in the Ring app.',
  encrypted: "This camera uses end-to-end encryption, so it can't be shown on the TV.",
  privacyCover: "This device's Privacy Cover is closed.",
  error: "Ring couldn't start live view. Press OK to try again.",
};

/** A camera id (e.g. from a doorbell press) that is still unknown after reloading the devices. */
export const MSG_CAMERA_MISSING = "This camera isn't available right now.";

const SIGNAL_POLL_MS = 60_000;

/**
 * What a live session depends on. A device reload replaces camera objects with new ones; only a change
 * in these fields (not in siren, Wi-Fi or battery data) may restart the stream.
 */
function sessionKeyOf(c: Camera | undefined): string {
  return c ? [c.id, c.online, c.liveViewDisabled, c.encrypted, c.privacyCover].join('|') : '';
}

export const MSG_SIREN_ON_FAILED = "Ring couldn't sound the siren.";
export const MSG_SIREN_OFF_FAILED = "Ring couldn't stop the siren.";
/** Ring refused to switch the camera's light: the button keeps the state Ring last reported. */
export const MSG_LIGHT_FAILED = "Couldn't switch the light";
/**
 * After a light switch has finished, Light ignores presses for this long: a long press can end in
 * both a held OK and a Magic Remote click on release, and that click must not switch it back.
 */
export const LIGHT_COOLDOWN_MS = 1000;

/** The big Play on the stopped screen. It does not take the focus from Stop siren. */
function BigPlay(props: { onOk: () => void; autoFocus: boolean }) {
  // Immediate, like the control bar: nothing squashes over live video.
  const { ref, focused } = useFocusable('live-play', { autoFocus: props.autoFocus, onOk: props.onOk, immediate: true });
  return (
    <button
      type="button"
      id="live-play"
      class={'live-play' + (focused ? ' focused' : '')}
      aria-label="Play. Press OK to start the live view again."
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      <Icon name="play" />
    </button>
  );
}

/**
 * Stop siren, under the siren banner: the only Stop siren on screen. It is there whenever the siren
 * sounds, whatever the stream is doing (playing, stopped, unavailable), and takes the focus on
 * arrival: one OK silences it. Back does not.
 */
function SirenStop(props: { onOk: () => void }) {
  // Immediate: the siren stops on the key press itself.
  const { ref, focused } = useFocusable('siren-stop', { autoFocus: true, onOk: props.onOk, immediate: true });
  return (
    <button
      type="button"
      id="siren-stop"
      class={'siren-stop' + (focused ? ' focused' : '')}
      aria-label="Stop siren. Press OK to silence it."
      ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      Stop siren
    </button>
  );
}

/** An angle from PTZ.Get, as read (no unit is known): whole, or to one decimal place. */
function angle(v: number): string {
  return String(Math.round(v * 10) / 10);
}

/**
 * Move mode's overlay: the hint (bottom centre, above the bar), an arrow pad (right) whose arrow
 * lights while its step is in flight, and the position read after the last step. It does not fade.
 */
function MoveOverlay(props: { hint: string; moving: string | null; position: PtzPosition | null }) {
  return (
    <div class="move">
      <div class="move-hint" role="status">{props.hint}</div>
      <div class="move-pad" data-moving={props.moving || undefined} aria-hidden="true">
        <span class="move-arrow move-up" />
        <span class="move-arrow move-left" />
        <span class="move-arrow move-right" />
        <span class="move-arrow move-down" />
      </div>
      {props.position && <div class="move-pos">{'Pan ' + angle(props.position.pan) + ' · Tilt ' + angle(props.position.tilt)}</div>}
    </div>
  );
}

/**
 * Full-screen live video of one camera, with sound on. The name, Wi-Fi, LIVE and a control bar
 * (Pause/Play, Stop, Sound) show on entry and fade after 4 s; any key brings them back, and that
 * key does nothing else. Messages about the camera never fade. `banner` (the doorbell pop-up's)
 * fades with them, but stays `holdMs` first.
 */
export function LiveView(props: {
  active: boolean;
  cameraId: number;
  createSession?: CreateSession;
  banner?: (visible: boolean) => ComponentChildren;
  holdMs?: number;
  /**
   * Takes over a running session for this camera that the doorbell bar handed over (see
   * live/handoff), with the sound turned on, instead of starting a new one. Once only: a later
   * start (after Back and return, Stop and Play) makes its own as usual.
   */
  adopt?: boolean;
}) {
  const { client, cameras, reloadDevices, snapshots } = useApp();
  const router = useRouter();
  const camera = cameras.filter((c) => c.id === props.cameraId)[0];
  /** Seconds of siren left (0: quiet). Ring's own count seeds it; the countdown below runs it down. */
  const [sirenSecs, setSirenSecs] = useState(() => {
    const local = localSecondsRemaining(props.cameraId);
    if (local > 0) return local;
    return camera && !recentlyStopped(props.cameraId) ? agedRingSeconds(camera.sirenSecondsRemaining, camera.loadedAt) : 0;
  });
  /**
   * Set after a local stop so the Siren button, coming back to the bar, takes the focus. Used once:
   * cleared right after that render (and when the panel opens or the stream stops), so a later bar
   * remount (Replies panel closed, Play after Stop) focuses Reply or Pause as usual.
   */
  const [sirenRefocus, setSirenRefocus] = useState(false);
  // Children's effects run first: the Siren button has registered (with autoFocus) by now.
  useEffect(() => { if (sirenRefocus) setSirenRefocus(false); }, [sirenRefocus]);
  const [sirenError, setSirenError] = useState<string | null>(null);
  const sirenBusy = useRef(false);
  const sirenRef = useRef(sirenSecs);
  sirenRef.current = sirenSecs;
  // Quick replies: loaded when the panel first opens. 'none' (empty list or a failed load) hides the button.
  const [replyCats, setReplyCats] = useState<ReplyCategory[] | null>(null);
  const [replyNone, setReplyNone] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [replyRefocus, setReplyRefocus] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const [replyError, setReplyError] = useState<string | null>(null);
  const playingRef = useRef(false);
  const playTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A light switch is under way (read by key presses, which can come before a re-render). */
  const lightBusyRef = useRef(false);
  const [lightBusy, setLightBusy] = useState(false);
  /**
   * What Ring accepted when the reload after it failed, for that camera object only: any reload
   * (a new object) replaces it, so the button never keeps a local state past Ring's next word.
   */
  const [lightAccepted, setLightAccepted] = useState<{ value: 'on' | 'off'; cam: Camera } | null>(null);
  /** Couldn't switch the light, or Couldn't refresh just now; it goes after a few seconds. */
  const [lightMsg, setLightMsg] = useState<string | null>(null);
  /** Bumped when the camera changes or the screen is left: a later answer from Ring is ignored. */
  const lightGen = useRef(0);
  /** Light takes presses again from this time (ms since epoch): see LIGHT_COOLDOWN_MS. */
  const lightReadyAt = useRef(0);
  /**
   * Bumped when the camera changes or the screen is left: an answer from Ring (the replies list, or
   * a reply's play) that arrives after that belongs to the old camera and is ignored.
   */
  const replyGen = useRef(0);
  const [session, setSession] = useState<LiveSession | null>(null);
  /** The session's pan/tilt adapter (signalling path, camera that can move); null otherwise. */
  const [ptz, setPtz] = useState<Ptz | null>(null);
  /** The doorbell bar's <video>, handed over with its session (LiveVideo adopts it once). */
  const [handedVideo, setHandedVideo] = useState<HTMLVideoElement | null>(null);
  const [state, setState] = useState<LiveState>('connecting');
  const [reason, setReason] = useState<Unavailable | undefined>(undefined);
  const [muted, setMuted] = useState(false);
  const [paused, setPaused] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [, setSnapTick] = useState(0);
  const [polled, setPolled] = useState<{ id: number; signal: Camera['signal'] } | null>(null);
  /** The camera id that was looked for with one device reload and still not found. */
  const [missingId, setMissingId] = useState<number | null>(null);
  const reloadedFor = useRef<number | null>(null);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const signal: Camera['signal'] = polled && polled.id === props.cameraId ? polled.signal : camera ? camera.signal : { rssi: null, level: null };
  const make = props.createSession || createLiveSession;
  const makeRef = useRef(make);
  makeRef.current = make;
  const adoptRef = useRef(!!props.adopt);
  adoptRef.current = !!props.adopt;
  // A device reload replaces camera objects; while the user has stopped the stream that must not
  // restart it. The session effect therefore keys on the object it last saw, which only follows a
  // new object while not stopped (or when the camera itself changes).
  /** The pending session.stop(); a start (Play, or a session made after a reload) waits for it. */
  const stopping = useRef<Promise<void> | null>(null);
  /** Bumped by every Stop and Play; a deferred start only runs if it is unchanged (Stop always wins). */
  const playGen = useRef(0);
  const seenCamera = useRef(camera);
  if (!stopped || !seenCamera.current || !camera || seenCamera.current.id !== camera.id) seenCamera.current = camera;
  const sessionCamera = seenCamera.current;
  const sessionKey = sessionKeyOf(sessionCamera);

  // A layout effect, not useEffect: its cleanup must stop the session (and send liveview/end) the
  // moment the screen turns inactive. Hiding the app makes the router re-render in a microtask, and
  // layout cleanups run in that commit. Preact runs useEffect cleanups only after a frame or a 35 ms
  // timer, and webOS 5 freezes both while the app is hidden, so the stream ran in the background
  // until Ring cut it off ~10 minutes later.
  useLayoutEffect(() => {
    if (!props.active || !sessionCamera) return;
    const handed = adoptRef.current ? claimSession(sessionCamera.id) : null;
    const adopted = handed ? handed.session : null;
    // Live View offers Move (a camera that can move, not shared): it runs over Ring's signalling session (liveSession).
    const s = adopted || makeRef.current(client, sessionCamera, { audio: true, move: offersMove(sessionCamera) });
    setHandedVideo(handed ? handed.video : null);
    const off = s.onChange((st, r) => { setState(st); setReason(r); setPtz(s.ptz || null); });
    setSession(s);
    setPtz(s.ptz || null);
    setState(adopted ? adopted.state : 'connecting');
    setReason(adopted ? adopted.reason : undefined);
    setPaused(false);
    setStopped(false);
    let cancelled = false;
    const gen = playGen.current;
    const pending = stopping.current;
    if (adopted) adopted.setAudio(true); // already running: it just gets its sound
    else if (pending) pending.then(() => { if (!cancelled && playGen.current === gen) s.start(); });
    else s.start();
    return () => {
      cancelled = true;
      off();
      setSession(null);
      setPtz(null);
      setHandedVideo(null);
      // Claimed, but this view went inactive before its LiveVideo adopted the <video>: nobody owns
      // that detached element, so it lets go of the stream here (an adopted one is in the page).
      const v = handed ? handed.video : null;
      if (v && !v.isConnected) releaseHandedVideo(v);
      s.stop().catch(() => {});
    };
  }, [props.active, sessionKey]);

  // A camera that is not in the list (e.g. a doorbell press for a camera added in the Ring app since
  // the devices were loaded): reload the devices once; if it is still missing, say so.
  useEffect(() => {
    if (camera || !props.active || reloadedFor.current === props.cameraId) return;
    const id = props.cameraId;
    reloadedFor.current = id;
    // No `alive` guard: if the screen goes inactive mid-reload, the answer must still be recorded, as
    // reloadedFor already blocks a second reload. cameraMissing also needs !camera and a matching id.
    const done = () => setMissingId(id);
    try {
      Promise.resolve(reloadDevices()).then(done, done);
    } catch (e) {
      done();
    }
  }, [props.active, props.cameraId, !!camera]);

  // Wi-Fi strength changes while watching: ask Ring every minute (a failed ask keeps the last value).
  useEffect(() => {
    if (!props.active || !camera) return;
    let alive = true;
    const t = setInterval(() => {
      fetchCameraSignal(client, props.cameraId).then(
        (sig) => { if (alive && sig.level) setPolled({ id: props.cameraId, signal: sig }); },
        () => {},
      );
    }, SIGNAL_POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [props.active, props.cameraId, !!camera]);

  // A reload replaces the camera object, which restarts the session above.
  const recheck = () => {
    try { Promise.resolve(reloadDevices()).catch(() => {}); } catch (e) { /* no reload available */ }
  };

  // Trust Ring: a refreshed camera that says its siren is still running starts the count again.
  const ringSecs = camera ? agedRingSeconds(camera.sirenSecondsRemaining, camera.loadedAt) : 0;
  // Not for a short while after a local stop: a reload may still carry an older reading.
  useEffect(() => {
    if (ringSecs > 0 && sirenRef.current === 0 && !sirenBusy.current && !recentlyStopped(props.cameraId)) setSirenSecs(ringSecs);
    // Fresh Ring data saying quiet clears a siren that only Ring's (older) data had put on; a siren
    // this TV sounded (local count > 0) stays.
    else if (ringSecs === 0 && sirenRef.current > 0 && !sirenBusy.current && localSecondsRemaining(props.cameraId) === 0) {
      sirenRef.current = 0;
      setSirenSecs(0);
    }
  }, [camera, ringSecs]);

  // Entering a camera with a siren: ask Ring for its siren_status so a siren still sounding shows.
  const hasSirenNow = !!camera && camera.hasSiren;
  useEffect(() => {
    if (props.active && hasSirenNow) recheck();
  }, [props.active, props.cameraId, hasSirenNow]);

  // An error message goes by itself after a few seconds.
  useEffect(() => {
    if (!sirenError) return;
    const t = setTimeout(() => setSirenError(null), 5000);
    return () => clearTimeout(t);
  }, [sirenError]);

  const sirenOn = sirenSecs > 0;
  useEffect(() => {
    if (!sirenOn) return;
    const t = setInterval(() => {
      const next = sirenRef.current - 1;
      sirenRef.current = next;
      setSirenSecs(next < 0 ? 0 : next);
      if (next <= 0) {
        clearInterval(t);
        markEnded(props.cameraId);
        recheck();
      }
    }, 1000);
    return () => clearInterval(t);
  }, [sirenOn]);

  const onSiren = () => {
    if (sirenBusy.current) return;
    // Stopping needs only the camera id: Stop siren works even if a reload lost the camera object.
    if (sirenOn) {
      const id = props.cameraId;
      sirenBusy.current = true;
      setSirenError(null);
      setSiren(client, id, false).then(
        () => { sirenBusy.current = false; markStopped(id); sirenRef.current = 0; setSirenSecs(0); setSirenError(null); setSirenRefocus(true); },
        () => { sirenBusy.current = false; setSirenError(MSG_SIREN_OFF_FAILED); },
      );
      return;
    }
    if (!camera) return;
    sirenBusy.current = true;
    setSirenError(null);
    const done = () => { sirenBusy.current = false; };
    router.confirm('Sound the siren on ' + camera.name + '? It is very loud.').then((yes) => {
      if (!yes) { done(); return; }
      setSiren(client, camera.id, true).then(
        () => { done(); markSounded(camera.id); sirenRef.current = SIREN_SECONDS; setSirenSecs(SIREN_SECONDS); setSirenError(null); setSirenRefocus(false); },
        () => { done(); setSirenError(MSG_SIREN_ON_FAILED); },
      );
    }, done);
  };

  // The camera's light: Ring's led_status, or what Ring accepted while the reload after it failed.
  const lightShown = !camera || camera.light === null ? null
    : lightAccepted && lightAccepted.cam === camera ? lightAccepted.value : camera.light;
  const hasLight = !!camera && !camera.shared && lightShown !== null;

  // Another camera, or leaving the screen: a switch under way is forgotten here (it still finishes
  // at Ring), and its answer can no longer touch this screen.
  useEffect(() => {
    lightGen.current++;
    lightBusyRef.current = false;
    lightReadyAt.current = 0;
    setLightBusy(false);
    setLightAccepted(null);
    setLightMsg(null);
    return () => { lightGen.current++; };
  }, [props.cameraId, props.active]);

  useEffect(() => {
    if (!lightMsg) return;
    const t = setTimeout(() => setLightMsg(null), 5000);
    return () => clearTimeout(t);
  }, [lightMsg]);

  /**
   * Light: switch to the other state, then reload the devices; the button shows what they report.
   * Presses are ignored until Ring has answered, and for LIGHT_COOLDOWN_MS after. A refusal keeps the
   * old state with Couldn't switch the light; a failed reload shows the state Ring accepted with
   * Couldn't refresh just now.
   */
  const onLight = () => {
    if (lightBusyRef.current || Date.now() < lightReadyAt.current || !camera || camera.shared || lightShown === null) return;
    const to = lightShown === 'on' ? 'off' : 'on';
    const gen = lightGen.current;
    // Left, gone, or no longer the owner's light (a reload meanwhile): the answer shows nothing (Review Focus 5).
    const current = () => {
      if (gen !== lightGen.current) return false;
      lightBusyRef.current = false;
      lightReadyAt.current = Date.now() + LIGHT_COOLDOWN_MS;
      setLightBusy(false);
      const c = cameraRef.current;
      return !!c && !c.shared && c.light !== null;
    };
    lightBusyRef.current = true;
    setLightBusy(true);
    setLightMsg(null);
    setLight(client, camera.id, to === 'on').then(
      () => {
        // Reloaded even after leaving (only the screen updates are guarded): the app's devices, for
        // the Dashboard and the next visit, must show the change.
        const done = (ok: boolean) => {
          if (!current()) return;
          if (ok) { setLightAccepted(null); return; }
          setLightAccepted({ value: to, cam: cameraRef.current! });
          setLightMsg(MSG_REFRESH_FAILED);
        };
        try {
          Promise.resolve(reloadDevices()).then(() => done(true), () => done(false));
        } catch (e) {
          done(false);
        }
      },
      () => { if (current()) setLightMsg(MSG_LIGHT_FAILED); },
    );
  };

  // Another camera: nothing of the last one's replies carries over.
  useEffect(() => {
    setReplyCats(null);
    setReplyNone(false);
    setPanelOpen(false);
    setReplyError(null);
  }, [props.cameraId]);
  // Another camera, or leaving the screen: a reply still being sent or playing is forgotten, and its
  // late answer from Ring (see replyGen) can no longer clear the next one's Playing state.
  useEffect(() => {
    replyGen.current++;
    setPlaying(null);
    playingRef.current = false;
    return () => {
      replyGen.current++;
      if (playTimer.current !== null) { clearTimeout(playTimer.current); playTimer.current = null; }
    };
  }, [props.cameraId, props.active]);

  const openReplies = () => {
    // The siren must stay one OK away: no panel over Stop siren while it sounds.
    if (!camera || camera.encrypted || replyNone || sirenOn) return;
    const gen = replyGen.current;
    setReplyError(null);
    setSirenRefocus(false);
    setPanelOpen(true);
    if (replyCats) return;
    fetchReplies(client, camera.id).then(
      (cats) => {
        if (gen !== replyGen.current) return;
        if (cats.length) setReplyCats(cats);
        else { setReplyNone(true); setPanelOpen(false); }
      },
      () => { if (gen === replyGen.current) { setReplyNone(true); setPanelOpen(false); } },
    );
  };
  // With the siren on, focus goes back to Stop siren (it is keyed with autoFocus), not Reply.
  const closeReplies = () => { setPanelOpen(false); setReplyRefocus(!sirenRef.current); };
  const onPlayReply = (r: QuickReply) => {
    if (!camera || playingRef.current) return;
    const gen = replyGen.current;
    playingRef.current = true;
    setReplyError(null);
    setPlaying(r.message);
    const done = () => {
      if (gen !== replyGen.current) return;
      playingRef.current = false;
      playTimer.current = null;
      setPlaying(null);
    };
    playReply(client, camera.id, r.id).then(
      (ms) => { if (gen === replyGen.current) playTimer.current = setTimeout(done, ms); },
      () => { if (gen !== replyGen.current) return; done(); setReplyError(MSG_REPLY_FAILED); },
    );
  };
  // The siren starting (Ring says so, or it already sounds) closes the panel; Stop siren takes focus.
  useEffect(() => {
    if (!sirenOn) return;
    setPanelOpen(false);
    setReplyRefocus(false);
  }, [sirenOn]);

  const cameraMissing = !camera && missingId === props.cameraId;
  const unavailable = state === 'unavailable' || cameraMissing;
  const message = cameraMissing ? MSG_CAMERA_MISSING : unavailable && reason ? LIVE_MESSAGES[reason] : null;
  // A Yes/No question or the doorbell bar has the keys: media keys and zoom must not act here.
  const dialogOpen = useDialogOpen();
  // useZoomKeys needs the bar's visibility and useAutoHide asks it which keys it takes: a ref ties them.
  const zoomRef = useRef<ZoomKeys | null>(null);
  const moveRef = useRef<MoveKeys | null>(null);
  const { visible, poke } = useAutoHide({
    active: props.active && !!camera && !unavailable && !stopped,
    initialHideAfterMs: props.holdMs,
    hold: sirenOn || panelOpen,
    ignoreKeys: (k) => (!!zoomRef.current && zoomRef.current.ignoreKeys(k)) || (!!moveRef.current && moveRef.current.ignoreKeys(k)),
  });
  const focusCtl = useFocusControl();
  /*
   * A held OK on Light switches it once: its auto-repeats are stopped here (window, capture phase,
   * before the focus system), even after a quick save has ended the busy time. webOS may not mark
   * repeats, so okIsRepeat also counts an OK keydown with no keyup since the last one, including an
   * OK still held from before (the press that brought Light here).
   */
  useEffect(() => {
    if (!props.active || !hasLight) return undefined;
    const onKey = (ev: KeyboardEvent) => {
      if (toRemoteKey(ev) !== 'ok' || !okIsRepeat(ev)) return;
      if (focusCtl && focusCtl.isFocused('live-light')) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [props.active, hasLight]);
  const canMove = !!camera && offersMove(camera);
  /** Move needs the picture and this session's adapter (none while connecting or reconnecting). */
  const movePtz = state === 'live' ? ptz : null;
  /**
   * Move camera: only for a camera that can move (and is not shared), while this is the top screen
   * with a moving picture and nothing else needs the keys. The siren starting ends it at once (Stop
   * siren takes the focus and OK), and so do Pause and Stop: the camera never moves while the
   * picture is paused. A lost session does not: its hint says Move is not available until the next.
   */
  const mk = useMoveKeys({
    enabled: props.active && canMove && !unavailable && !stopped && !paused && !panelOpen && !dialogOpen && !sirenOn,
    ptz: movePtz,
    onBack: () => {
      if (focusCtl) focusCtl.focus('live-move');
      poke();
    },
  });
  moveRef.current = mk;
  /**
   * Zoom (camera zoom spec) listens only while this is the top screen with nothing over it: no
   * Replies panel (Back closes it first), Yes/No question, doorbell bar or Move mode (which owns the
   * arrows until Back, Review Focus 1). Not tied to the stream state, so a reconnect keeps the zoom
   * and an open box; with no picture (stopped, unavailable) it rests.
   */
  const zk = useZoomKeys({
    enabled: props.active && !!camera && !unavailable && !stopped && !panelOpen && !dialogOpen && !mk.active,
    barVisible: visible || sirenOn || panelOpen,
    mode: 'live',
    onZoom: () => {},
  });
  zoomRef.current = zk;
  // The siren always gets OK: it starting closes the box (OK there would frame it), before any key.
  useLayoutEffect(() => { if (sirenOn) zk.cancelBox(); }, [sirenOn]);
  /** The bar's Zoom button: the framing box, never while the siren sounds. */
  const openBox = () => { if (!sirenRef.current) zk.startBox(); };
  /** The bar's Move button: Move mode, never while the siren sounds, while paused or without a session to move with. */
  const openMove = () => { if (!sirenRef.current && !paused && movePtz) mk.start(); };
  /** The bar's Camera info / Camera settings button: the camera's page (Back returns here), never while the siren sounds. */
  const openInfo = () => { if (!sirenRef.current) router.push({ name: 'cameraInfo', cameraId: props.cameraId }); };
  const infoLabel = camera ? pageTitle(camera) : PAGE_TITLE;

  const togglePause = () => setPaused((p) => !p);
  const stop = () => {
    if (!session || stopped) return;
    playGen.current++;
    setStopped(true);
    setPaused(false);
    setSirenRefocus(false);
    setState('connecting'); // not 'live' any more: no LIVE pill when Play brings the video back
    zk.reset(); // the stopped screen shows the whole still, and Play comes back at 1×
    const p: Promise<void> = Promise.resolve(session.stop()).catch(() => {});
    stopping.current = p;
    p.then(() => { if (stopping.current === p) stopping.current = null; });
    if (snapshots) snapshots.refresh([props.cameraId]).catch(() => {});
  };
  const play = () => {
    if (!session || !stopped) return;
    setStopped(false);
    setPaused(false);
    // A reloaded camera object: the session effect makes a fresh session and starts it.
    if (sessionKeyOf(seenCamera.current) !== sessionKeyOf(camera)) return;
    const gen = ++playGen.current;
    const go = () => { if (playGen.current === gen) session.start(); };
    const pending = stopping.current;
    if (pending) pending.then(go); else go();
  };
  // Stopping or losing the picture closes the panel.
  useEffect(() => { if (stopped || unavailable) setPanelOpen(false); }, [stopped, unavailable]);
  const keysRef = useRef({ togglePause, stop, play, paused, stopped, unavailable, dialogOpen });
  keysRef.current = { togglePause, stop, play, paused, stopped, unavailable, dialogOpen };

  // Media keys. useAutoHide's capture listener runs first, so a key that only revealed never gets here.
  useEffect(() => {
    if (!props.active) return;
    const onKey = (ev: KeyboardEvent) => {
      const k = toRemoteKey(ev);
      const h = keysRef.current;
      if (!k || h.unavailable || h.dialogOpen) return;
      if (k === 'stop') h.stop();
      else if (k === 'pause') { if (h.stopped) return; if (!h.paused) h.togglePause(); }
      else if (k === 'play') { if (h.stopped) h.play(); else if (h.paused) h.togglePause(); }
      else if (k === 'playPause') { if (h.stopped) h.play(); else h.togglePause(); }
      else return;
      ev.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [props.active]);

  // The stopped screen shows the camera's latest snapshot behind the big Play.
  useEffect(() => (stopped && snapshots ? snapshots.subscribe(() => setSnapTick((n) => n + 1)) : undefined), [stopped, snapshots]);
  const still = stopped && snapshots ? snapshots.get(props.cameraId) : null;
  const hide = visible ? '' : ' is-hidden';
  // The mini-map's still: the camera's latest snapshot (no new request for it).
  const mapStill = snapshots && snapshots.get ? snapshots.get(props.cameraId) || undefined : undefined;

  return (
    <div class="live" data-controls={visible ? 'visible' : 'hidden'}>
      {/* Only the picture zooms: every overlay below sits above it, at full size. */}
      <ZoomLayer
        zoom={zk.zoom}
        still={mapStill}
        showChrome={zk.chromeVisible && !panelOpen && !stopped && !unavailable}
        box={zk.box}
        layerRef={zk.layerRef}
      >
        {session && !stopped && <LiveVideo session={session} muted={muted} paused={paused} adopt={handedVideo} />}
      </ZoomLayer>
      {still && <img class="live-still" src={still} alt="" />}
      <div class={'live-top' + hide}>
        <span class="live-name">{camera ? camera.name : ''}</span>
        <SignalBadge signal={signal} showLabel class="live-signal" />
        {state === 'live' && !stopped && <span class={'live-pill' + (paused ? ' live-paused' : '')}>{paused ? 'PAUSED' : 'LIVE'}</span>}
      </div>
      {signal.level === 'poor' && <div class={'live-weak' + hide}>Weak Wi-Fi: the picture may freeze or drop.</div>}
      {!stopped && !cameraMissing && (state === 'connecting' || state === 'reconnecting') && (
        <div class="live-overlay">{state === 'connecting' ? 'Connecting…' : 'Reconnecting…'}</div>
      )}
      {stopped && (
        <div class="live-stopped">
          <BigPlay onOk={play} autoFocus={!sirenOn} />
        </div>
      )}
      {message && (
        <div class="live-overlay live-unavailable">
          <p class="live-message">{message}</p>
          {reason === 'privacyCover' && <p class="live-message live-sub">Open the cover on the camera to see live video.</p>}
          {reason === 'privacyCover' && <Button id="live-recheck" label="Check again" primary autoFocus={!sirenOn} onOk={recheck} />}
          {reason === 'error' && session && (
            <Button id="live-retry" label="Try again" primary autoFocus={!sirenOn} onOk={() => session.start()} />
          )}
        </div>
      )}
      {/* The siren's own overlay: it does not depend on the stream, so Stop siren is always there. */}
      {(sirenOn || sirenError || lightMsg) && (
        <div class="siren-box">
          {sirenOn && (
            <div class="siren-banner" role="alert">
              Siren on <span class="siren-count">{sirenSecs} s</span>
            </div>
          )}
          {sirenOn && <SirenStop onOk={onSiren} />}
          {sirenError && <div class="siren-error" role="alert">{sirenError}</div>}
          {lightMsg && <div class="light-msg" role="status">{lightMsg}</div>}
        </div>
      )}
      {!unavailable && !stopped && (
        <ControlBar
          visible={visible || sirenOn || panelOpen}
          paused={paused}
          muted={muted}
          onPause={togglePause}
          onStop={stop}
          onMute={() => setMuted((m) => !m)}
          hasSiren={!!camera && camera.hasSiren}
          sirenOn={sirenOn}
          sirenFocus={sirenRefocus}
          onSiren={onSiren}
          hasReply={!!camera && !camera.encrypted && !replyNone}
          replyDisabled={sirenOn}
          replyFocus={replyRefocus}
          onReply={openReplies}
          onZoom={openBox}
          zoomDisabled={sirenOn}
          hasMove={canMove}
          onMove={openMove}
          moveDisabled={sirenOn ? 'siren' : paused ? 'paused' : movePtz ? null : 'unavailable'}
          onInfo={openInfo}
          infoLabel={infoLabel}
          infoLong={infoLabel === PAGE_TITLE_EDIT}
          infoDisabled={sirenOn}
          hasLight={hasLight}
          lightOn={lightShown === 'on'}
          lightBusy={lightBusy}
          onLight={onLight}
          inert={!!zk.box || mk.active}
          locked={panelOpen}
        />
      )}
      {mk.active && <MoveOverlay hint={mk.hint} moving={mk.moving} position={mk.position} />}
      {panelOpen && !unavailable && !stopped && (
        <RepliesPanel categories={replyCats} playing={playing} error={replyError} onPlay={onPlayReply} onClose={closeReplies} />
      )}
      {props.banner && props.banner(visible || unavailable)}
    </div>
  );
}
