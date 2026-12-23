import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { PENDING_END_WAIT_CAP_MS, createLiveSession } from '../live/liveSession';
import type { CreateSession, LiveSession } from '../live/liveSession';
import { FIRST_FRAME_CAP_MS, ShuffleDeck, ShufflePlan, loadShufflePrefs, setSize } from '../live/shuffle';
import { LEGACY_STILL_MODE, LegacyStillScheduler } from '../live/stillScheduler';
import type { BadgeInfo } from '../live/stillScheduler';
import type { ShuffleLayout } from '../live/shuffle';
import { isLegacy } from '../platform/flavor';
import { toRemoteKey } from '../platform/keys';
import type { SnapshotCache } from '../ring/snapshots';
import type { Camera } from '../ring/types';
import { Icon } from '../ui/Icon';
import { SnapshotBadge, cacheBadge, hhmm, mss } from '../ui/SnapshotBadge';
import { onSecond } from '../ui/secondTicker';
import { LiveVideo } from '../ui/LiveVideo';
import { useDialogOpen, useRouter } from '../ui/router';
import { useAutoHide } from '../ui/useAutoHide';
import { LIVE_MESSAGES } from './LiveView';
import { GRID_AREA, liftAbove, playable, tileRects, tileStyle } from './MultiView';
import type { Rect } from './MultiView';

export const SHUFFLE_EMPTY = 'None of your cameras can show live video right now.';
export const SHUFFLE_NO_PICTURE = 'Loading picture…';
/** After the first fetch has failed or been skipped. */
export const SHUFFLE_NO_PICTURE_YET = 'No picture yet';
/** The Sound bar (One camera) hides after this long without a key. */
const BAR_HIDE_MS = 4000;
const GAP = 16;
const FULL: Rect = { left: 0, top: 0, width: 1920, height: 1080 };
/** The "next in" pill (.sh-label, four-camera layouts): its distance from the screen's bottom and its height. */
export const SH_PILL_BOTTOM = 40;
export const SH_PILL_HEIGHT = 56;

const noop = () => {};
const px = (r: Rect) => ({ left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });

/** Where each camera of the set goes; the main camera is listed first in One big, three small. */
export function shuffleSlots(layout: ShuffleLayout, set: number[], main: number | null): Array<{ id: number; rect: Rect }> {
  if (!set.length || main === null) return [];
  if (layout === 'one' || set.length === 1) return [{ id: main, rect: FULL }];
  if (layout === 'four') {
    const squares = tileRects(4);
    return set.map((id, i) => ({ id, rect: squares[i] }));
  }
  // A 16:9 big area with three 16:9 stills stacked to its right, as tall as it, centred together:
  // with small height h, the group is (4h + 2 gaps) * 16/9 + 1 gap wide and 3h + 2 gaps tall.
  const { left: L, top: T, width: W, height: H } = GRID_AREA;
  const byWidth = (((W - GAP) * 9) / 16 - 2 * GAP) / 4;
  const byHeight = (H - 2 * GAP) / 3;
  const smallH = Math.floor(Math.min(byWidth, byHeight));
  const bigH = 3 * smallH + 2 * GAP;
  const bigW = Math.round((bigH * 16) / 9);
  const smallW = Math.round((smallH * 16) / 9);
  const x0 = L + Math.round((W - (bigW + GAP + smallW)) / 2);
  const y0 = T + Math.round((H - bigH) / 2);
  const out = [{ id: main, rect: { left: x0, top: y0, width: bigW, height: bigH } }];
  set.filter((id) => id !== main).forEach((id, i) => {
    out.push({ id, rect: { left: x0 + bigW + GAP, top: y0 + i * (smallH + GAP), width: smallW, height: smallH } });
  });
  return out;
}

/** Ring sessions in Shuffle are silent unless the Sound toggle is on (One camera only). */
function silence(stream: MediaStream | null): void {
  if (stream) stream.getAudioTracks().forEach((t) => { if (t.enabled) t.enabled = false; });
}

interface ControllerDeps {
  client: unknown;
  make: () => CreateSession;
  everyMs: number;
  size: 1 | 4;
  random?: () => number;
  now: () => number;
  /** Something on screen changed; `turned`: a new main camera (or none). */
  changed: (turned: boolean) => void;
}

/**
 * Runs Shuffle: the deck and plan, the one live session (for the main camera), the first-frame
 * wait and the turn timer. The screen only draws what it says and passes it keys.
 *
 * A turn: the old session stops first (its stream is dropped at once, so the <video> lets go of it
 * before the peer closes, which LiveSession.stop does in a later task), then the new one starts
 * once that stop has settled (at most PENDING_END_WAIT_CAP_MS). The turn timer starts at the first frame, or
 * when the session turns unavailable, or after FIRST_FRAME_CAP_MS. Pausing (screen inactive)
 * stops the session and every timer; resuming starts the same main camera again, and its timer
 * afresh. `gen` is bumped by every turn and pause: a callback from an older one does nothing.
 */
export class ShuffleController {
  readonly plan: ShufflePlan;
  cameras: Camera[] = [];
  available: number[] = [];
  running = false;
  /** No camera can play: the empty-state message. */
  empty = false;
  session: LiveSession | null = null;
  private sessionId: number | null = null;
  /** The main camera's video has a picture: the still goes and the video shows. */
  framed = false;
  /** When the main camera's turn ends (null: its timer has not started). */
  deadline: number | null = null;
  sound = false;
  private gen = 0;
  private offSession: (() => void) | null = null;
  private timers: Array<() => void> = [];
  private waitingFrame = false;
  /** The old main camera's stop, until it settles: the next start waits for it. */
  private stopping: Promise<void> | null = null;
  /** The current session's start() has been called. */
  private started = false;

  constructor(private deps: ControllerDeps) {
    this.plan = new ShufflePlan(new ShuffleDeck(deps.random), deps.size);
  }

  get main(): number | null {
    return this.plan.main;
  }

  camera(id: number | null): Camera | undefined {
    return id === null ? undefined : this.cameras.filter((c) => c.id === id)[0];
  }

  /** The latest device data: a main camera that can no longer play is passed over at once. */
  setCameras(cameras: Camera[]): void {
    this.cameras = cameras;
    this.available = cameras.filter(playable).map((c) => c.id);
    if (!this.running) return;
    const main = this.plan.main;
    if (this.empty) {
      if (this.available.length) this.turn(this.plan.next(this.available));
    } else if (main === null || this.available.indexOf(main) < 0) {
      this.turn(this.plan.next(this.available));
    } else {
      this.deps.changed(false);
    }
  }

  resume(): void {
    if (this.running) return;
    this.running = true;
    const main = this.plan.main;
    this.turn(main !== null && this.available.indexOf(main) >= 0 ? main : this.plan.next(this.available));
  }

  pause(): void {
    if (!this.running) return;
    this.running = false;
    this.halt();
    this.deps.changed(false);
  }

  /** Right, and the end of a turn. */
  skip(): void {
    if (!this.running || this.empty) return;
    this.turn(this.plan.next(this.available));
  }

  /** Left. */
  back(): void {
    if (!this.running || this.empty) return;
    if (this.plan.prev(this.available)) this.turn(this.plan.main);
  }

  toggleSound(): void {
    if (!this.session) return;
    this.sound = !this.sound;
    this.session.setAudio(this.sound);
    if (!this.sound) silence(this.session.stream);
    this.deps.changed(false);
  }

  /** A <video> under the screen has decoded data (media events do not bubble: the screen listens in capture). */
  videoData(v: HTMLVideoElement | null): void {
    const s = this.session;
    if (s && s.stream && v && v.srcObject === s.stream) this.markFramed();
  }

  /** Stops the session and every timer. */
  private halt(): void {
    this.gen++;
    this.clearTimers();
    this.waitingFrame = false;
    if (this.offSession) this.offSession();
    this.offSession = null;
    const s = this.session;
    this.session = null;
    this.sessionId = null;
    this.stopping = null;
    this.started = false;
    this.framed = false;
    this.deadline = null;
    this.sound = false;
    if (s) s.stop().catch(() => {});
  }

  private clearTimers(): void {
    const t = this.timers;
    this.timers = [];
    t.forEach((cancel) => cancel());
  }

  private later(fn: () => void, ms: number): () => void {
    const id = setTimeout(() => {
      this.timers = this.timers.filter((x) => x !== cancel);
      fn();
    }, ms);
    const cancel = () => clearTimeout(id);
    this.timers.push(cancel);
    return cancel;
  }

  /** Makes `id` the main camera (null: nothing can play). */
  private turn(id: number | null): void {
    const cam = this.camera(id);
    if (id === null || !cam) {
      this.halt();
      this.empty = true;
      this.deps.changed(true);
      return;
    }
    this.empty = false;
    this.gen++;
    this.clearTimers();
    this.waitingFrame = false;
    this.deadline = null;
    const g = this.gen;
    if (this.session && this.sessionId === id) {
      // The same camera again (a set of one, or a new set starting with it): it keeps playing,
      // silent again like every new turn. Not started yet (the old stop is still settling): start it.
      if (!this.started) {
        this.launch(g);
        this.deps.changed(true);
        return;
      }
      this.sound = false;
      this.session.setAudio(false);
      silence(this.session.stream);
      if (this.framed || this.session.state === 'unavailable') this.startTimer(g);
      else this.waitFrame(g);
      this.deps.changed(true);
      return;
    }
    const old = this.session;
    if (this.offSession) this.offSession();
    this.offSession = null;
    // Old first: its stream goes at once, and Ring is asked to end it before the next starts.
    // Every stop still pending is waited for (Right pressed quickly: A's stop, then B's).
    if (old) {
      const stop = old.stop();
      const prev = this.stopping;
      this.stopping = prev ? Promise.all([prev.catch(noop), stop.catch(noop)]).then(() => undefined) : stop;
    }
    const s = this.deps.make()(this.deps.client, cam, { audio: false });
    this.session = s;
    this.sessionId = id;
    this.started = false;
    this.framed = false;
    this.sound = false;
    this.offSession = s.onChange(() => this.onSession(s));
    this.deps.changed(true);
    this.launch(g);
  }

  /** Starts the session once the old main cameras' stops have settled (at most PENDING_END_WAIT_CAP_MS). */
  private launch(g: number): void {
    const s = this.session;
    if (!s) return;
    const go = () => {
      if (g !== this.gen || this.session !== s) return;
      this.stopping = null;
      this.started = true;
      s.start();
      this.waitFrame(g);
    };
    const stopped = this.stopping;
    if (!stopped) {
      go();
      return;
    }
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      cancel();
      go();
    };
    const cancel = this.later(settle, PENDING_END_WAIT_CAP_MS);
    stopped.then(settle, settle);
  }

  private onSession(s: LiveSession): void {
    if (s !== this.session) return;
    if (!this.sound) silence(s.stream);
    if (!s.stream) this.framed = false;
    if (s.state === 'live' && s.stream) this.markFramed();
    if (s.state === 'unavailable' && this.waitingFrame) this.startTimer(this.gen);
    this.deps.changed(false);
  }

  private markFramed(): void {
    if (!this.framed) {
      this.framed = true;
      this.deps.changed(false);
    }
    if (this.waitingFrame) this.startTimer(this.gen);
  }

  private waitFrame(g: number): void {
    if (g !== this.gen) return;
    if (this.framed || (this.session && this.session.state === 'unavailable')) {
      this.startTimer(g);
      return;
    }
    this.waitingFrame = true;
    this.later(() => this.startTimer(g), FIRST_FRAME_CAP_MS);
  }

  private startTimer(g: number): void {
    if (g !== this.gen || this.deadline !== null) return;
    this.waitingFrame = false;
    this.clearTimers();
    this.deadline = this.deps.now() + this.deps.everyMs;
    this.later(() => {
      if (g === this.gen) this.skip();
    }, this.deps.everyMs);
    this.deps.changed(false);
  }
}

/**
 * Multi-view Shuffle: goes through every camera that can play, one live camera at a time, in the
 * layout and at the pace chosen on the setup screen. The main camera plays in the screen's one
 * <video> (both builds; webOS 5 plays exactly one); the others are snapshot stills. Never any
 * Siren or Reply; sound only in One camera, off at every turn. OK opens Live for the main camera;
 * Back from there carries on with the same set and camera.
 */
export function Shuffle(props: { active: boolean; createSession?: CreateSession; random?: () => number; now?: () => number }) {
  const { client, cameras, snapshots } = useApp();
  const router = useRouter();
  const [prefs] = useState(loadShufflePrefs);
  const [, setTick] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const mounted = useRef(true);
  const nowRef = useRef(props.now || Date.now);
  nowRef.current = props.now || Date.now;
  const makeRef = useRef(props.createSession || createLiveSession);
  makeRef.current = props.createSession || createLiveSession;
  const pokeRef = useRef<() => void>(() => {});

  const ctrlRef = useRef<ShuffleController | null>(null);
  if (!ctrlRef.current) {
    ctrlRef.current = new ShuffleController({
      client,
      make: () => makeRef.current,
      everyMs: prefs.everyMs,
      size: setSize(prefs.layout),
      random: props.random,
      now: () => nowRef.current(),
      changed: (turned) => {
        if (!mounted.current) return;
        setTick((n) => n + 1);
        if (turned) pokeRef.current();
      },
    });
  }
  const ctrl = ctrlRef.current;

  // Declared first, so its cleanup runs first on unmount: nothing re-renders after that.
  useLayoutEffect(() => () => { mounted.current = false; }, []);
  useLayoutEffect(() => { ctrl.setCameras(cameras); }, [cameras]);
  // A layout effect so that turning inactive stops the session in the same commit; see LiveView:
  // webOS 5 never runs useEffect cleanups while the app is hidden.
  useLayoutEffect(() => {
    if (!props.active) return;
    ctrl.resume();
    return () => ctrl.pause();
  }, [props.active]);

  const empty = ctrl.empty;
  // The label and the camera names fade after 4 s; any key brings them back and still does its job.
  const { visible: labelsVisible, poke } = useAutoHide({ active: props.active && !empty, passKeys: true });
  pokeRef.current = poke;

  const single = prefs.layout === 'one' || ctrl.plan.set.length === 1;
  const soundBar = prefs.layout === 'one';
  const [bar, setBar] = useState(false);
  const barRef = useRef(false);
  const barTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showBar = (v: boolean) => {
    if (barTimer.current !== null) clearTimeout(barTimer.current);
    barTimer.current = null;
    barRef.current = v;
    setBar(v);
    if (v) barTimer.current = setTimeout(() => showBar(false), BAR_HIDE_MS);
  };
  useEffect(() => {
    if (!props.active) showBar(false);
    return () => { if (barTimer.current !== null) clearTimeout(barTimer.current); };
  }, [props.active]);

  const openLive = () => {
    const id = ctrl.main;
    if (id !== null && !ctrl.empty) router.push({ name: 'live', cameraId: id });
  };
  const dialogOpen = useDialogOpen();
  const keysRef = useRef({ openLive, showBar, dialogOpen });
  keysRef.current = { openLive, showBar, dialogOpen };
  useEffect(() => {
    if (!props.active) return;
    const onKey = (ev: KeyboardEvent) => {
      const k = toRemoteKey(ev);
      const h = keysRef.current;
      if (h.dialogOpen) return;
      if (k === 'right') ctrl.skip();
      else if (k === 'left') ctrl.back();
      else if (k === 'up' || k === 'down') {
        if (!soundBar || ctrl.empty) return;
        h.showBar(true);
      } else if (k === 'ok') {
        if (soundBar && barRef.current) {
          ctrl.toggleSound();
          h.showBar(true);
        } else h.openLive();
      } else return;
      ev.preventDefault();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [props.active]);

  // The main camera's first frame can show as the <video>'s loadeddata before the stats say live.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onData = (e: Event) => ctrl.videoData(e.target as HTMLVideoElement | null);
    el.addEventListener('loadeddata', onData, true);
    return () => el.removeEventListener('loadeddata', onData, true);
  }, [empty]);

  // Stills. Modern: this set's and the next set's, asked for on the shared 1 s ticker; the cache
  // fetches only those due (at most once per SNAPSHOT_REFRESH_MS each), so a still updates exactly
  // when its badge says. Legacy (webOS 5): the still tiles on screen only (never the live camera),
  // one at a time and spaced out by LegacyStillScheduler: the 77" TV's renderer crashed during
  // Shuffle soaks only while snapshots were fetched, in bursts right at a camera change.
  // Layout effects for the ticker subscriptions: each always pairs with its cleanup.
  const legacy = isLegacy();
  const schedRef = useRef<LegacyStillScheduler | null>(null);
  if (legacy && !schedRef.current) schedRef.current = new LegacyStillScheduler(snapshots, () => nowRef.current(), LEGACY_STILL_MODE);
  const sched = schedRef.current;
  const triedRef = useRef('');
  const on = props.active && !empty;
  const ahead = legacy ? [] : ctrl.plan.following.filter((id) => ctrl.plan.set.indexOf(id) < 0);
  const stillIds = on ? (legacy ? ctrl.plan.set.filter((id) => id !== ctrl.main) : ctrl.plan.set.concat(ahead)) : [];
  const stillKey = stillIds.join(',') + '|' + ctrl.main;
  // Legacy: a new main camera (a turn, a skip, or Shuffle coming back) starts a quiet window.
  useLayoutEffect(() => {
    if (sched && on) sched.mainChanged();
  }, [on, ctrl.main]);
  useLayoutEffect(() => {
    if (sched) {
      if (!on) return;
      sched.setTiles(stillIds);
      const tick = () => {
        sched.setConnecting(!ctrl.framed);
        sched.tick();
        // A fetch that ended without a picture changes no cache entry: redraw so the tile says so.
        const tried = stillIds.filter((id) => sched.attempted(id)).join(',');
        if (tried !== triedRef.current) { triedRef.current = tried; setTick((n) => n + 1); }
      };
      tick();
      return onSecond(tick);
    }
    if (!stillIds.length) return;
    const ids = stillIds.slice();
    const go = () => { snapshots.refresh(ids).catch(() => {}); };
    go();
    return onSecond(go);
  }, [stillKey, on, snapshots]);
  const badgeInfo: (id: number) => BadgeInfo = sched ? (id) => sched.badge(id) : cacheBadge(snapshots);
  useEffect(() => {
    if (!props.active) return;
    const off = snapshots.subscribe(() => setTick((n) => n + 1));
    setTick((n) => n + 1);
    return off;
  }, [props.active, snapshots]);

  if (empty) {
    return (
      <div class="mv sh sh-empty" ref={rootRef}>
        <p class="sh-empty-msg">{SHUFFLE_EMPTY}</p>
        <p class="sh-empty-hint">Press BACK to go back.</p>
      </div>
    );
  }

  const main = ctrl.main;
  const mainCam = ctrl.camera(main);
  const slots = shuffleSlots(prefs.layout, ctrl.plan.set, main);
  const mainSlot = slots.filter((s) => s.id === main)[0];
  const session = ctrl.session;
  const showVideo = ctrl.framed && !!session && !!session.stream;
  const hide = labelsVisible ? '' : ' is-hidden';

  return (
    <div
      class={'mv sh' + (single ? ' sh-single' : '')}
      ref={rootRef}
      data-main={main === null ? '' : String(main)}
      data-set={ctrl.plan.set.join(',')}
      data-labels={labelsVisible ? 'visible' : 'hidden'}
    >
      {slots.map((slot) => {
        const cam = ctrl.camera(slot.id);
        if (!cam) return null; // gone from the account: its square stays blank until it is reached
        const isMain = slot.id === main;
        return (
          <StillTile
            key={cam.id}
            cam={cam}
            rect={slot.rect}
            isMain={isMain}
            still={isMain && showVideo ? null : snapshots.get(cam.id)}
            tried={sched ? sched.attempted(cam.id) : snapshots.hasFailed(cam.id)}
            stillAt={snapshots.fetchedTime(cam.id)}
            covered={isMain && showVideo}
            session={isMain ? session : null}
            showName={!single}
            lift={labelsVisible && !single ? liftAbove(slot.rect, 1080 - SH_PILL_BOTTOM - SH_PILL_HEIGHT) : 0}
            hide={hide}
            badge={badgeInfo}
            now={nowRef.current}
            running={props.active}
          />
        );
      })}
      {session && mainSlot && (
        <LiveVideo session={session} muted={!ctrl.sound} class={'mv-video sh-video' + (showVideo ? '' : ' sh-wait')} style={px(mainSlot.rect)} />
      )}
      {mainSlot && !single && (
        <div class="sh-outline" style={px(mainSlot.rect)}>
          {showVideo && <span class="live-pill sh-live">LIVE</span>}
        </div>
      )}
      {mainSlot && single && showVideo && <span class="live-pill sh-live sh-live-single">LIVE</span>}
      {mainCam && (
        <div class={'sh-label' + (single ? ' sh-label-top' : '') + hide}>
          <Countdown name={mainCam.name} deadline={ctrl.deadline} everyMs={prefs.everyMs} now={nowRef.current} running={props.active} />
        </div>
      )}
      {soundBar && bar && session && (
        <div class="cb sh-sound">
          <button
            type="button"
            id="shuffle-sound"
            class="cb-btn focused"
            aria-label={ctrl.sound ? 'Sound on. Press OK to mute.' : 'Sound off. Press OK to turn sound on.'}
            onClick={() => { ctrl.toggleSound(); showBar(true); }}
          >
            <Icon name={ctrl.sound ? 'speaker' : 'speakerOff'} />
          </button>
        </div>
      )}
    </div>
  );
}

/** `{name} is live · next in m:ss`, counting down once the turn timer runs. */
function Countdown(props: { name: string; deadline: number | null; everyMs: number; now: () => number; running: boolean }) {
  const [, setTick] = useState(0);
  useLayoutEffect(() => {
    if (!props.running || props.deadline === null) return;
    return onSecond(() => setTick((n) => n + 1));
  }, [props.running, props.deadline]);
  const left = props.deadline === null ? props.everyMs : props.deadline - props.now();
  return <span>{props.name + ' is live · next in ' + mss(left)}</span>;
}

/**
 * One camera's square: its latest snapshot (with the time it was fetched), or, for the main
 * camera once it has a picture, nothing (the shared <video> lies over it). The main camera also
 * says Connecting…, Reconnecting… or why it can't play.
 */
function StillTile(props: {
  cam: Camera;
  rect: Rect;
  isMain: boolean;
  still: string | null;
  /** A fetch has been tried and there is still no picture. */
  tried: boolean;
  stillAt: number | null;
  /** The video shows over this tile. */
  covered: boolean;
  session: LiveSession | null;
  /** A tile of a four-camera layout (its name shows; a still has the SNAPSHOT badge). */
  showName: boolean;
  hide: string;
  badge: (id: number) => BadgeInfo;
  now: () => number;
  running: boolean;
  /** The "next in" pill shows over this tile's bottom: its badge and status pill rise by this much (px). */
  lift: number;
}) {
  const { cam, session } = props;
  const state = session ? session.state : null;
  const reason = session ? session.reason : undefined;
  const unavailable = state === 'unavailable' && !!reason;
  return (
    <div
      class={'mv-tile sh-tile' + (props.isMain ? ' sh-main' : '') + (props.lift > 0 ? ' lifted' : '')}
      data-camera-id={String(cam.id)}
      style={tileStyle(props.rect, props.lift)}
    >
      {props.still && <img class="mv-media" src={props.still} alt="" />}
      {!props.covered && !props.still && <div class="mv-status">{props.tried ? SHUFFLE_NO_PICTURE_YET : SHUFFLE_NO_PICTURE}</div>}
      {props.showName && <div class={'mv-name' + props.hide}>{cam.name}</div>}
      {!props.covered && props.still && props.stillAt !== null && <span class="sh-time">{hhmm(props.stillAt)}</span>}
      {props.showName && !props.isMain && <SnapshotBadge cameraId={cam.id} info={props.badge} now={props.now} running={props.running} />}
      {props.isMain && !props.covered && (state === 'connecting' || state === 'reconnecting') && (
        <div class="sh-state"><span class="sh-pill">{state === 'connecting' ? 'Connecting…' : 'Reconnecting…'}</span></div>
      )}
      {props.isMain && unavailable && <div class="mv-status mv-unavailable">{LIVE_MESSAGES[reason!]}</div>}
    </div>
  );
}
