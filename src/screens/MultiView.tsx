import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { CanvasTile } from '../live/canvasTile';
import { createLiveSession } from '../live/liveSession';
import type { CreateSession, LiveSession } from '../live/liveSession';
import { canPlayManyVideos, recordProbe } from '../live/multiVideoProbe';
import { MSG_MAKING_SMOOTH, SWAP_FIRST_FRAME_MS, SwapScheduler, isHardwareDecoder } from '../live/smoothSwap';
import type { SwapRun } from '../live/smoothSwap';
import { isLegacy } from '../platform/flavor';
import { hasFocus, onFocusChange } from '../platform/lifecycle';
import { getJSON, remove, setJSON } from '../platform/storage';
import { SNAPSHOT_REFRESH_MS } from '../ring/snapshots';
import type { Camera } from '../ring/types';
import { Button } from '../ui/Button';
import { SignalBadge } from '../ui/SignalBadge';
import { LiveVideo } from '../ui/LiveVideo';
import { useFocusable } from '../ui/focus/FocusProvider';
import { useRouter } from '../ui/router';
import { useAutoHide } from '../ui/useAutoHide';
import { SnapshotBadge, cacheBadge } from '../ui/SnapshotBadge';
import { onSecond } from '../ui/secondTicker';
import type { SnapshotCache } from '../ring/snapshots';
import { LIVE_MESSAGES } from './LiveView';

export const MULTIVIEW_IDS_KEY = 'ring.multiview.cameraIds';
export const MULTIVIEW_NOTE =
  "Multi-view depends on your TV's hardware. Some cameras may update slowly. Newer TVs may play them more smoothly.";
/** Legacy build: the line under the grid saying which tile is live. */
export const MULTIVIEW_STILLS_NOTE = 'On this TV the highlighted camera plays live. The others show their latest picture, updated every minute.';
/** Legacy build: how often the still tiles ask for a newer snapshot (the one shared snapshot rate). */
export const STILL_REFRESH_MS = SNAPSHOT_REFRESH_MS;
export const MAX_TILES = 4;
const PROBE_MS = 3000;
/** A swap waits this long at most for the stopped sessions' liveview/end before it starts the target. */
const SWAP_STOP_WAIT_MS = 3000;

export interface Rect { left: number; top: number; width: number; height: number }

/**
 * Where the tiles go: the whole page (1920x1080) less 24 px at every edge. Multi-view's bottom bar
 * lies over the tiles (it shows and hides with their labels), so it takes no space.
 */
export const GRID_AREA: Rect = { left: 24, top: 24, width: 1872, height: 1032 };
const GAP = 16;

export const TILE_GAP = GAP;

/** The height of Multi-view's bottom bar (.mv-bar), which lies over the tiles while it shows. */
export const MV_BAR_HEIGHT = 128;
/** Space kept between an overlay and the labels lifted above it. */
export const OVERLAY_GAP = 8;

/**
 * How far a tile's bottom-anchored labels (SNAPSHOT badge, Wi-Fi signal, status pill) must rise so
 * that none of them meets an overlay whose top edge is at `overlayTop` (0: the tile ends above it).
 */
export function liftAbove(t: Rect, overlayTop: number): number {
  return Math.max(0, t.top + t.height - (overlayTop - OVERLAY_GAP));
}

/** A tile's inline style: its rect, and how far its bottom labels are lifted (if they are). */
export function tileStyle(r: Rect, lift: number): { [k: string]: string } {
  const s = px(r);
  if (lift > 0) s['--lift'] = lift + 'px';
  return s;
}

/** The largest 16:9 size (whole pixels, within 1 px of 16:9) that fits in maxW x maxH. */
export function fit169(maxW: number, maxH: number): { width: number; height: number } {
  let height = Math.floor(Math.min(maxH, (maxW * 9) / 16));
  while (height > 0 && Math.round((height * 16) / 9) > maxW) height--;
  return { width: Math.round((height * 16) / 9), height };
}

/**
 * 1 tile → as large as fits, 2 → side by side, 3 → two on top and one centred below, 4 → 2x2.
 * Every tile is 16:9, like the cameras' pictures, so a picture fills its tile edge to edge (no
 * letterbox) and the outline and labels sit on the picture's edges; the tiles are centred together
 * in GRID_AREA.
 */
export function tileRects(n: number): Rect[] {
  const { left: L, top: T, width: W, height: H } = GRID_AREA;
  const place = (cols: number, rows: number) => {
    const { width: w, height: h } = fit169((W - GAP * (cols - 1)) / cols, (H - GAP * (rows - 1)) / rows);
    const x0 = L + Math.round((W - (cols * w + GAP * (cols - 1))) / 2);
    const y0 = T + Math.round((H - (rows * h + GAP * (rows - 1))) / 2);
    return { w, h, x: (c: number) => x0 + c * (w + GAP), y: (r: number) => y0 + r * (h + GAP) };
  };
  if (n <= 1) {
    const g = place(1, 1);
    return [{ left: g.x(0), top: g.y(0), width: g.w, height: g.h }];
  }
  if (n === 2) {
    const g = place(2, 1);
    return [0, 1].map((c) => ({ left: g.x(c), top: g.y(0), width: g.w, height: g.h }));
  }
  const g = place(2, 2);
  const top2 = [0, 1].map((c) => ({ left: g.x(c), top: g.y(0), width: g.w, height: g.h }));
  if (n === 3) return top2.concat([{ left: L + Math.round((W - g.w) / 2), top: g.y(1), width: g.w, height: g.h }]);
  return top2.concat([0, 1].map((c) => ({ left: g.x(c), top: g.y(1), width: g.w, height: g.h })));
}

const px = (r: Rect): { [k: string]: string } => ({ left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });

/**
 * The cameras multi-view shows: the saved choice (cameras that no longer exist dropped), or the
 * first four cameras when nothing usable is saved. `cleaned` is the corrected list to save
 * (null: remove the saved choice), or undefined when storage is fine as it is.
 */
export function multiviewCameras(cameras: Camera[]): { tiles: Camera[]; cleaned?: number[] | null } {
  const stored = getJSON<unknown>(MULTIVIEW_IDS_KEY);
  if (!Array.isArray(stored) || cameras.length === 0) return { tiles: cameras.slice(0, MAX_TILES) };
  const ids: number[] = [];
  const tiles: Camera[] = [];
  for (const raw of stored) {
    const id = raw as number;
    const c = cameras.filter((x) => x.id === id)[0];
    if (c && ids.indexOf(id) < 0 && ids.length < MAX_TILES) {
      ids.push(id);
      tiles.push(c);
    }
  }
  if (!tiles.length) return { tiles: cameras.slice(0, MAX_TILES), cleaned: null };
  return { tiles, cleaned: ids.length === stored.length ? undefined : ids };
}

/** Ring sessions in multi-view never play sound (live audio tracks crashed webOS 5). */
function silence(stream: MediaStream | null): void {
  if (stream) stream.getAudioTracks().forEach((t) => { if (t.enabled) t.enabled = false; });
}

type TileDrawer = { start(): void; stop(): Promise<void> | void };
export type CreateCanvasTile = (track: MediaStreamTrack, canvas: HTMLCanvasElement) => TileDrawer;
const createCanvasTile: CreateCanvasTile = (track, canvas) => new CanvasTile(track, canvas);


/**
 * Whether non-video tiles get their own <video> (true), not (false) or a probe decides (null).
 * The legacy build (webOS 5, one <video> at a time) is always false and never probes: its other
 * tiles are still pictures. The modern build uses the remembered probe answer; false there means
 * canvases.
 */
export function initialMultiVideo(): boolean | null {
  return isLegacy() ? false : canPlayManyVideos();
}

/**
 * Does the smooth tile follow the highlight? Yes on the legacy build (the live tile moves) and where
 * every tile has its own <video> (the hardware decoder moves). Not on the canvas path or before the
 * probe has answered: there the shared video stays on the first tile.
 */
export function smoothFollowsHighlight(): boolean {
  return isLegacy() || initialMultiVideo() === true;
}

type Media = 'none' | 'video' | 'canvas' | 'still';

/** Ring can show this camera live (its session would not stop at once as unavailable). */
export function playable(c: Camera): boolean {
  return c.online && !c.liveViewDisabled && !c.encrypted && !c.privacyCover;
}

/** Waits for `p` (errors ignored), at most `ms`, or until the swap is cancelled. */
function settleWithin(p: Promise<unknown>, ms: number, run: SwapRun): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      resolve();
    }
    run.onCancel(done);
    p.then(done, done);
  });
}

/** How the wait for a first frame ended. */
type FirstFrame = 'frame' | 'unavailable' | 'timeout' | 'cancelled';

/**
 * Calls `cb` once, at the session's first decoded frame after a start(): its stats say `live`
 * (frames decoded), or a <video> under `root` showing its stream fires loadeddata, whichever comes
 * first. Also ends when the session turns `unavailable` (no frame will come), or after
 * SWAP_FIRST_FRAME_MS. Returns a function that drops the watch without calling `cb`.
 */
function watchFirstFrame(s: LiveSession, root: HTMLElement | null, cb: (how: FirstFrame) => void): () => void {
  let done = false;
  const onData = (e: Event) => {
    const v = e.target as HTMLVideoElement | null;
    if (s.stream && v && v.srcObject === s.stream) finish('frame');
  };
  const off = s.onChange((state) => {
    if (state === 'live') finish('frame');
    else if (state === 'unavailable') finish('unavailable');
  });
  // Media events do not bubble: listen in the capture phase.
  if (root) root.addEventListener('loadeddata', onData, true);
  const t = setTimeout(() => finish('timeout'), SWAP_FIRST_FRAME_MS);
  function drop() {
    done = true;
    off();
    clearTimeout(t);
    if (root) root.removeEventListener('loadeddata', onData, true);
  }
  function finish(how: FirstFrame) {
    if (done) return;
    drop();
    cb(how);
  }
  return () => { if (!done) drop(); };
}

/** watchFirstFrame for a swap: resolves with how the wait ended ('cancelled' when the swap is). */
function firstFrame(s: LiveSession, root: HTMLElement | null, run: SwapRun): Promise<FirstFrame> {
  return new Promise<FirstFrame>((resolve) => {
    const drop = watchFirstFrame(s, root, resolve);
    run.onCancel(() => {
      drop();
      resolve('cancelled');
    });
  });
}

/** The sessions of one multi-view visit; a legacy move swaps one for another. */
interface Pool {
  map: { [id: number]: LiveSession };
  add(cam: Camera): LiveSession;
  /** Forgets the session (the caller has stopped it). */
  drop(id: number): void;
}

/**
 * A silent grid of up to four live cameras; the screen's one shared <video> sits over one tile.
 *
 * Several-videos path (modern TVs): the shared video follows focus, the other tiles have their
 * own <video>, and moving focus restarts nothing. The TV has one hardware decoder, which the first
 * stream to decode takes; the other tiles play on a slower software decoder. So on entry (and on
 * return from Live) the highlighted tile starts first and the others at its first frame. When the
 * highlight later rests on another tile for 2 s, that tile gets the hardware decoder (the "smooth" tile): the
 * smooth tile and the target stop, the target starts, and the old tile starts again only once the
 * target has its first frame (measured on webOS 23: 6 of 6 swaps; starting both at once: 2 of 6).
 * See SwapScheduler for the 2 s rest, the 5 s rate limit and the queue.
 *
 * Still path (legacy build, webOS 5): the shared video sits on one tile, the only live session
 * (at first the highlighted tile; a 2 s rest moves it to a newly highlighted tile); the other tiles show the
 * camera's latest snapshot. Drawing live frames into
 * canvases there leaked ~55 MB of renderer memory per visit (never returned, even by a forced GC)
 * and restarted the app about one visit in seven; without it, none in 20 (measured on the 77" TV).
 *
 * Canvas path (modern build, when the probe found only one video plays at a time): the shared
 * video stays on the first tile and the others are drawn to canvases a few times a second; focus
 * only moves the highlight. The video tile's track is never drawn to a canvas: grabbing frames
 * from a track a <video> has played kills the app on webOS 5, even after the video let go of it
 * (measured on the 77" TV).
 */
export function MultiView(props: { active: boolean; createSession?: CreateSession; createCanvasTile?: CreateCanvasTile }) {
  const { client, cameras, snapshots } = useApp();
  const router = useRouter();
  const { tiles, cleaned } = multiviewCameras(cameras);
  const rects = tileRects(tiles.length);
  const idKey = tiles.map((c) => c.id).join(',');
  const tilesRef = useRef(tiles);
  tilesRef.current = tiles;
  const idKeyRef = useRef(idKey);
  idKeyRef.current = idKey;
  const makeRef = useRef(props.createSession || createLiveSession);
  makeRef.current = props.createSession || createLiveSession;
  const drawRef = useRef(props.createCanvasTile || createCanvasTile);
  drawRef.current = props.createCanvasTile || createCanvasTile;
  const gridRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Tile names and Wi-Fi badges fade after 4 s; any key brings them back (and does nothing else).
  /** Choose cameras has the focus: the bar (and the labels) stay shown. */
  const [barFocused, setBarFocused] = useState(false);
  const { visible: labelsVisible } = useAutoHide({ active: props.active, hold: barFocused });

  const [sessions, setSessions] = useState<{ [id: number]: LiveSession }>({});
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const [, setTick] = useState(0);
  const [focusedId, setFocusedId] = useState<number | null>(null);
  /** The tile that has the focus right now (null: the focus is elsewhere, e.g. on Choose cameras). */
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [multi, setMulti] = useState<boolean | null>(initialMultiVideo);
  const multiRef = useRef(multi);
  multiRef.current = multi;
  /** Legacy build: only one tile is live; the others are still pictures. */
  const stills = isLegacy();
  /**
   * The smooth tile: the one with the hardware decoder (modern; null until a stream decodes), or the
   * live tile (legacy). The ref is what the swap code reads between renders.
   */
  const [smoothId, setSmoothState] = useState<number | null>(null);
  const smoothRef = useRef<number | null>(null);
  const setSmooth = (id: number | null) => {
    smoothRef.current = id;
    setSmoothState(id);
  };
  /** A swap under way: its target (shows MSG_MAKING_SMOOTH) and the stopped old tile waiting to start again. */
  const [swap, setSwap] = useState<{ target: number; parked: number | null } | null>(null);
  /** Legacy: the live tile, kept across a visit to Live (not when the chosen cameras change). */
  const legacyLive = useRef<{ key: string; id: number } | null>(null);
  /** The highlighted tile (the last tile with the focus, else the first), read when the sessions start. */
  const leadRef = useRef<number | null>(null);
  const poolRef = useRef<Pool | null>(null);
  /** Window focus, read synchronously by the probe; `focusTurns` re-runs the probe effect. */
  const focusRef = useRef(hasFocus());
  const [focusTurns, setFocusTurns] = useState(0);
  useEffect(() => onFocusChange((focused) => {
    focusRef.current = focused;
    setFocusTurns((n) => n + 1);
  }), []);

  const cleanedKey = cleaned === undefined ? '' : String(cleaned);
  useEffect(() => {
    if (cleaned === null) remove(MULTIVIEW_IDS_KEY);
    else if (cleaned) setJSON(MULTIVIEW_IDS_KEY, cleaned);
  }, [cleanedKey]);

  const wantsRef = useRef<(id: number) => boolean>(() => false);
  const runRef = useRef<(id: number, run: SwapRun) => Promise<void>>(() => Promise.resolve());
  const swapperRef = useRef<SwapScheduler | null>(null);
  if (!swapperRef.current) {
    swapperRef.current = new SwapScheduler({ wants: (id) => wantsRef.current(id), run: (id, run) => runRef.current(id, run) });
  }
  const swapper = swapperRef.current;

  // A layout effect so that turning inactive (Back, Home, another screen) stops every session in
  // the same commit; see LiveView: webOS 5 never runs useEffect cleanups while the app is hidden.
  useLayoutEffect(() => {
    const list = tilesRef.current;
    if (!props.active || !list.length) return;
    const map: { [id: number]: LiveSession } = {};
    const offs: { [id: number]: () => void } = {};
    // Modern: the first stream to decode has the hardware decoder, unless the stats name another
    // holder. Not while a swap runs: the swap says who has it once it is over.
    const noteSmooth = (id: number, s: LiveSession) => {
      if (stills || poolRef.current !== pool || swapper.swapping || !s.stream) return;
      if (isHardwareDecoder(s.decoder)) {
        if (smoothRef.current !== id) setSmooth(id);
      } else if (smoothRef.current === null && s.state === 'live') {
        setSmooth(id);
      }
    };
    const pool: Pool = {
      map,
      add(cam) {
        const s = makeRef.current(client, cam, { audio: false });
        map[cam.id] = s;
        offs[cam.id] = s.onChange(() => {
          silence(s.stream);
          noteSmooth(cam.id, s);
          setTick((n) => n + 1);
        });
        return s;
      },
      drop(id) {
        if (offs[id]) offs[id]();
        delete offs[id];
        delete map[id];
      },
    };
    poolRef.current = pool;
    /** The highlighted tile, if Ring can show it live. */
    const leadCam = list.filter((c) => c.id === leadRef.current && playable(c))[0];
    let live: Camera[];
    if (stills) {
      // The live tile: the highlighted one (so returning from Live needs no move), else the one
      // kept from before, else the first.
      const kept = legacyLive.current;
      const keptCam = kept && kept.key === idKeyRef.current ? list.filter((c) => c.id === kept.id && playable(c))[0] : undefined;
      const first = leadCam || keptCam;
      live = first ? [first] : list[0].privacyCover ? [] : [list[0]];
      setSmooth(live.length ? live[0].id : null);
    } else {
      live = list.filter((cam) => !cam.privacyCover);
      setSmooth(null);
    }
    live.forEach((cam) => pool.add(cam));
    setSessions({ ...map });
    // Several videos (modern): the first stream to decode takes the TV's one hardware decoder, so
    // the highlighted tile starts alone and the others only at its first frame (or after 10 s).
    // No swap is then needed on entry or on return from Live.
    const lead = !stills && multiRef.current === true && leadCam ? map[leadCam.id] : undefined;
    let dropWait: (() => void) | null = null;
    if (lead) {
      lead.start();
      dropWait = watchFirstFrame(lead, rootRef.current, () => {
        dropWait = null;
        list.forEach((cam) => { if (map[cam.id] && map[cam.id] !== lead) map[cam.id].start(); });
      });
    } else {
      list.forEach((cam) => { if (map[cam.id]) map[cam.id].start(); });
    }
    return () => {
      // Leaving cancels any swap first: nothing it was waiting for may start a session now.
      if (dropWait) dropWait();
      swapper.cancel();
      poolRef.current = null;
      Object.keys(offs).forEach((k) => offs[Number(k)]());
      setSessions({});
      setSwap(null);
      list.forEach((cam) => { if (map[cam.id]) map[cam.id].stop().catch(() => {}); });
    };
  }, [props.active, idKey]);

  /** May a rest on tile `id` hand it the smooth slot now? */
  wantsRef.current = (id) => {
    const pool = poolRef.current;
    if (!pool || id === smoothRef.current) return false;
    const cam = tilesRef.current.filter((c) => c.id === id)[0];
    if (!cam || !playable(cam)) return false;
    if (stills) return true;
    // Only where every tile has its own <video>, and once the hardware decoder's holder is known.
    if (multiRef.current !== true || smoothRef.current === null) return false;
    const s = pool.map[id];
    return !!s && s.state !== 'unavailable';
  };

  /**
   * Modern: stop the smooth tile and the target, start the target, wait for its first frame, then
   * start the old tile. The other tiles are not touched. A target that turns unavailable meanwhile
   * does not become the smooth tile. Whatever happens (even a throw), while the swap is still alive
   * its label goes and the parked old tile starts again.
   */
  const swapDecoder = async (pool: Pool, id: number, run: SwapRun): Promise<void> => {
    const target = pool.map[id];
    const oldId = smoothRef.current;
    const old = oldId !== null ? pool.map[oldId] : undefined;
    if (!target) return;
    try {
      setSwap({ target: id, parked: old ? oldId : null });
      // Old first: its stop() frees the hardware decoder for the target.
      const oldStop = old ? old.stop() : Promise.resolve();
      await settleWithin(Promise.all([oldStop, target.stop()]), SWAP_STOP_WAIT_MS, run);
      if (!run.alive()) return;
      target.start();
      const how = await firstFrame(target, rootRef.current, run);
      if (!run.alive()) return;
      if (how !== 'unavailable') setSmooth(id);
    } finally {
      if (run.alive()) {
        setSwap(null);
        if (old && oldId !== null && pool.map[oldId] === old) old.start();
      }
    }
  };

  /**
   * Legacy: stop the live session (the one <video> lets go of its stream at once), show that tile's
   * still again, then start the highlighted camera in the <video>, now over its tile. The label
   * goes at the end whatever happens (even a throw), while the move is still alive.
   */
  const moveLiveTile = async (pool: Pool, id: number, run: SwapRun): Promise<void> => {
    const cam = tilesRef.current.filter((c) => c.id === id)[0];
    if (!cam) return;
    const oldId = smoothRef.current;
    const old = oldId !== null ? pool.map[oldId] : undefined;
    try {
      setSwap({ target: id, parked: null });
      const stopped = old ? old.stop() : Promise.resolve();
      if (oldId !== null) pool.drop(oldId);
      const s = pool.add(cam);
      legacyLive.current = { key: idKeyRef.current, id };
      setSmooth(id);
      setSessions({ ...pool.map });
      await settleWithin(stopped, SWAP_STOP_WAIT_MS, run);
      if (!run.alive()) return;
      s.start();
      await firstFrame(s, rootRef.current, run);
    } finally {
      if (run.alive()) setSwap(null);
    }
  };

  runRef.current = (id, run) => {
    const pool = poolRef.current;
    if (!pool) return Promise.resolve();
    return stills ? moveLiveTile(pool, id, run) : swapDecoder(pool, id, run);
  };

  // The highlight resting on a tile (see SwapScheduler); re-armed once the smooth tile is known.
  const smoothKnown = smoothId !== null;
  useEffect(() => {
    swapper.highlight(props.active ? highlightId : null);
  }, [props.active, highlightId, smoothKnown]);
  useEffect(() => () => swapper.cancel(), []);

  const firstId = tiles.length ? tiles[0].id : null;
  /** Legacy: the live tile, under the shared video. */
  const liveId = stills && smoothId !== null && tiles.some((c) => c.id === smoothId) ? smoothId : firstId;
  const stillKey = stills ? tiles.filter((c) => c.id !== liveId).map((c) => c.id).join(',') : '';
  // Still tiles follow new snapshots only while multi-view is on top, and catch up when it is again.
  useEffect(() => {
    if (!stills || !props.active) return;
    const off = snapshots.subscribe(() => setTick((n) => n + 1));
    setTick((n) => n + 1);
    return off;
  }, [stills, props.active, snapshots]);
  // A layout effect: the ticker subscription always pairs with its cleanup.
  useLayoutEffect(() => {
    if (!props.active || !stillKey) return;
    const ids = stillKey.split(',').map(Number);
    const go = () => { snapshots.refresh(ids).catch(() => {}); };
    go();
    // Asked every second on the shared ticker; the cache fetches each camera only when it is due
    // (STILL_REFRESH_MS), so a still updates exactly when its SNAPSHOT badge says.
    return onSecond(go);
  }, [props.active, stillKey, snapshots]);

  const focusId = tiles.some((c) => c.id === focusedId) ? focusedId : firstId;
  leadRef.current = focusId;
  /** The tile under the shared video: follows focus where several videos play; legacy: the live tile. */
  const videoId = multi === true ? focusId : stills ? liveId : firstId;
  const videoIndex = tiles.map((c) => c.id).indexOf(videoId as number);
  const videoSession = videoId !== null ? sessions[videoId] : undefined;

  // Capability unknown (modern build): the first tile without the shared video tries its own
  // <video> once its stream has pictures; whether that shows a picture decides, for good.
  // A failed probe leaves that tile on a canvas, and a track a <video> has played must never be
  // grabbed (it kills webOS 5): so its session restarts once for a fresh track. The answer is
  // stored, so this happens once per TV.
  const probeCam = multi === null ? tiles.filter((c) => c.id !== videoId)[0] : undefined;
  const probeId = probeCam ? probeCam.id : null;
  const probeSession = probeId !== null ? sessions[probeId] : undefined;
  const probeReady = !!probeSession && probeSession.state === 'live' && !!probeSession.stream;
  useEffect(() => {
    if (!props.active || multi !== null || probeId === null || !probeSession || !probeReady || !gridRef.current) return;
    // Unfocused, the probe video holds no stream (LiveVideo): a probe now would wrongly say "no".
    if (!focusRef.current) return;
    const el = gridRef.current.querySelector('[data-camera-id="' + probeId + '"] video') as HTMLVideoElement | null;
    if (!el) return;
    const s = probeSession;
    let cancelled = false;
    // Losing focus mid-probe abandons it (nothing stored); it runs again once focus is back.
    const abandoned = () => cancelled || !focusRef.current;
    recordProbe(el, PROBE_MS, abandoned).then((ok) => {
      if (abandoned()) return;
      if (!ok) {
        // stop() drops the stream at once, so the canvas this tile gets next has nothing to draw
        // until start() brings a fresh track.
        s.stop()
          .catch(() => {})
          .then(() => {
            if (sessionsRef.current[probeId] === s) s.start();
          });
      }
      setMulti(ok);
    });
    return () => { cancelled = true; };
  }, [props.active, multi, probeId, probeSession, probeReady, focusTurns]);

  const mediaOf = (id: number): Media => {
    if (id === videoId) return 'none';
    if (stills) return 'still';
    if (multi === true || (multi === null && id === probeId)) return 'video';
    return 'canvas';
  };

  return (
    <div class="mv" data-labels={labelsVisible ? 'visible' : 'hidden'} ref={rootRef}>
      <div class="mv-grid" ref={gridRef}>
        {tiles.map((cam, i) => (
          <Tile
            key={cam.id}
            cam={cam}
            rect={rects[i]}
            autoFocus={i === 0}
            session={sessions[cam.id]}
            media={mediaOf(cam.id)}
            still={stills ? snapshots.get(cam.id) : null}
            stillFailed={stills && snapshots.hasFailed(cam.id)}
            snapshots={snapshots}
            running={props.active}
            drawing={props.active}
            labelsVisible={labelsVisible}
            lift={labelsVisible ? liftAbove(rects[i], 1080 - MV_BAR_HEIGHT) : 0}
            swapping={!!swap && swap.target === cam.id}
            parked={!!swap && swap.parked === cam.id}
            drawRef={drawRef}
            onFocused={(id) => {
              setFocusedId(id);
              setHighlightId(id);
            }}
            onBlurred={(id) => setHighlightId((h) => (h === id ? null : h))}
            onOk={() => router.push({ name: 'live', cameraId: cam.id })}
          />
        ))}
      </div>
      {videoSession && videoIndex >= 0 && (
        <LiveVideo session={videoSession} muted class="mv-video" style={px(rects[videoIndex])} />
      )}
      <div class={'mv-bar' + (labelsVisible ? '' : ' is-hidden')}>
        <Button id="mv-choose" label="Choose cameras" onOk={() => router.push({ name: 'multiviewPicker' })} onFocusChange={setBarFocused} />
        <p class="mv-note">{stills ? MULTIVIEW_STILLS_NOTE : MULTIVIEW_NOTE}</p>
      </div>
    </div>
  );
}

function Tile(props: {
  cam: Camera;
  rect: Rect;
  autoFocus: boolean;
  session: LiveSession | undefined;
  media: Media;
  /** Still path: the camera's latest snapshot (object URL), if any yet. */
  still: string | null;
  /** Still path: the last snapshot request failed. */
  stillFailed: boolean;
  /** Still path: when the picture next updates (the SNAPSHOT badge). */
  snapshots: Pick<SnapshotCache, 'nextRefreshAt' | 'hasFailed'>;
  /** The screen is on top: the badge counts down. */
  running: boolean;
  drawing: boolean;
  labelsVisible: boolean;
  /** The bar shows over this tile's bottom: its badge and signal rise by this much (px). */
  lift: number;
  /** Getting the smooth slot: says MSG_MAKING_SMOOTH (never auto-hidden) until its first frame. */
  swapping: boolean;
  /** The old smooth tile, stopped until the target has its first frame: says Connecting…. */
  parked: boolean;
  drawRef: { current: CreateCanvasTile };
  onFocused: (id: number) => void;
  onBlurred: (id: number) => void;
  onOk: () => void;
}) {
  const { cam, session } = props;
  // Immediate: a tile holds live video, so it never squashes (and never animates).
  const { ref, focused } = useFocusable('mv-tile-' + cam.id, { autoFocus: props.autoFocus, onOk: props.onOk, immediate: true });
  useEffect(() => {
    if (focused) props.onFocused(cam.id);
    else props.onBlurred(cam.id);
  }, [focused]);

  const isStill = props.media === 'still';
  const state = session ? session.state : 'connecting';
  const reason = session ? session.reason : undefined;
  const busy = props.swapping || props.parked;
  return (
    <div
      class={'mv-tile' + (focused ? ' focused' : '') + (props.lift > 0 ? ' lifted' : '')}
      data-camera-id={String(cam.id)}
      style={tileStyle(props.rect, props.lift)}
      ref={(el: HTMLDivElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}
    >
      {session && props.media === 'video' && <LiveVideo session={session} muted class="mv-media" />}
      {props.media === 'canvas' && <TileCanvas session={session} running={props.drawing} drawRef={props.drawRef} />}
      {isStill && props.still && <img class="mv-media" src={props.still} alt="" />}
      {isStill && !cam.privacyCover && <SnapshotBadge cameraId={cam.id} info={cacheBadge(props.snapshots)} running={props.running} />}
      <div class={'mv-name' + (props.labelsVisible ? '' : ' is-hidden')}>{cam.name}</div>
      <SignalBadge signal={cam.signal} showLabel class={'mv-signal' + (props.labelsVisible ? '' : ' is-hidden')} />
      {cam.privacyCover && <div class="mv-status mv-unavailable">Privacy Cover is Closed</div>}
      {!cam.privacyCover && isStill && !props.still && (
        <div class="mv-status">{props.stillFailed ? 'No picture right now' : 'Waiting for a picture…'}</div>
      )}
      {props.swapping && <div class="mv-status mv-swap" role="status">{MSG_MAKING_SMOOTH}</div>}
      {!cam.privacyCover && !isStill && !props.swapping && (props.parked || state === 'connecting' || state === 'reconnecting') && (
        <div class="mv-status">{props.parked || state === 'connecting' ? 'Connecting…' : 'Reconnecting…'}</div>
      )}
      {!cam.privacyCover && !isStill && !busy && state === 'unavailable' && reason && (
        <div class="mv-status mv-unavailable">{LIVE_MESSAGES[reason]}</div>
      )}
    </div>
  );
}

function stopDrawer(d: TileDrawer | null): void {
  if (d) Promise.resolve(d.stop()).catch(() => {});
}

/** A canvas that, while `running`, draws the session's current video track (restarting with each new stream). */
function TileCanvas(props: { session: LiveSession | undefined; running: boolean; drawRef: { current: CreateCanvasTile } }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const { session, running } = props;

  useEffect(() => {
    const canvas = ref.current;
    if (!running || !session || !canvas) return;
    let drawer: TileDrawer | null = null;
    let current: MediaStream | null = null;
    const sync = () => {
      const stream = session.stream;
      if (stream === current) return;
      current = stream;
      stopDrawer(drawer);
      drawer = null;
      const track = stream ? stream.getVideoTracks()[0] : undefined;
      if (track) {
        drawer = props.drawRef.current(track, canvas);
        drawer.start();
      }
    };
    sync();
    const off = session.onChange(sync);
    return () => {
      off();
      stopDrawer(drawer);
    };
  }, [session, running]);

  return <canvas class="mv-media" ref={ref} width={960} height={540} />;
}
