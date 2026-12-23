import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { useApp } from '../app/AppContext';
import { getRecordingUrl } from '../ring/events';
import { toRemoteKey } from '../platform/keys';
import { Button } from '../ui/Button';
import { Icon } from '../ui/Icon';
import { useFocusable } from '../ui/focus/FocusProvider';
import { useDialogOpen, useRouter } from '../ui/router';
import { ZoomLayer } from '../ui/zoom/ZoomLayer';
import { useZoomKeys } from '../ui/zoom/useZoomKeys';
import { AI_LABEL, findEvent } from './eventInfo';
import { eventLabel, formatEventTime } from './History';

export const SEEK_SECONDS = 10;
export const MSG_NO_RECORDING = 'No recording available for this event.';
export const MSG_PLAYER_FAILED = 'Could not load the recording.';
/** The TV could not play the recording it was given. */
export const MSG_PLAY_ERROR = "This recording couldn't be played.";
export const PLAYER_HINT = 'Left and Right skip 10 seconds. OK pauses.';
/** On the hint's line at 1×: how to zoom (camera zoom spec). */
export const PLAYER_ZOOM_HINT = 'CH +/− to zoom';
/** The whole hint while zoomed: the arrows pan instead of skipping. */
export const PLAYER_HINT_ZOOMED = 'Arrows move the picture. OK pauses. CH +/− to zoom.';
/** Shown under the hint after a skip was refused, until the whole recording has loaded. */
export const MSG_STILL_LOADING = 'Still loading…';

/** True once the whole recording is buffered. */
function fullyBuffered(v: HTMLVideoElement): boolean {
  const b = v.buffered;
  return !!b && b.length > 0 && isFinite(v.duration) && b.end(b.length - 1) >= v.duration - 0.5;
}

/**
 * Whether a skip may be applied now. Both TVs (webOS 5 and webOS 23) freeze the picture for good
 * when currentTime is set while the TV is still downloading the recording (measured on both);
 * once everything is buffered, skips work.
 */
function canSeek(v: HTMLVideoElement): boolean {
  return fullyBuffered(v);
}

/** Where a seek of `delta` seconds from `current` lands, kept inside [0, duration]. */
export function seekTarget(current: number, delta: number, duration: number): number {
  let t = Math.max(0, current + delta);
  if (isFinite(duration) && duration >= 0) t = Math.min(duration, t);
  return t;
}

/** `1:05`, or `1:02:05` from an hour up. */
export function formatClock(seconds: number): string {
  const s = isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const two = (n: number) => (n < 10 ? '0' : '') + n;
  return h > 0 ? h + ':' + two(m) + ':' + two(ss) : m + ':' + two(ss);
}

type Load = { kind: 'loading' } | { kind: 'ready'; url: string } | { kind: 'none' } | { kind: 'failed' } | { kind: 'error' };

function startPlaying(v: HTMLVideoElement): void {
  const p: Promise<void> | undefined = v.play();
  if (p && p.catch) p.catch(() => {});
}

/** Plays one recording. The <video> exists only while this screen is the active one. */
export function Player(props: { active: boolean; eventId: string }) {
  const { client } = useApp();
  const router = useRouter();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [pos, setPos] = useState({ time: 0, duration: 0 });
  const [playing, setPlaying] = useState(true);
  /** A skip was refused because the recording is still loading. */
  const [skipWait, setSkipWait] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const event = findEvent(props.eventId);

  // Ring's recording links are signed and expire, so each time the screen is on top again (after
  // the doorbell pop-up, or Home and back) it asks for a fresh one.
  useEffect(() => {
    if (!props.active) return;
    let live = true;
    setLoad({ kind: 'loading' });
    getRecordingUrl(client, props.eventId).then(
      (url) => { if (live) setLoad(url ? { kind: 'ready', url } : { kind: 'none' }); },
      () => { if (live) setLoad({ kind: 'failed' }); },
    );
    return () => { live = false; };
  }, [client, props.eventId, props.active]);

  /** The TV could not play it (bad or expired link, unsupported file). Not for a video being let go. */
  const onVideoError = (ev: Event) => {
    if (videoRef.current && ev.currentTarget === videoRef.current) setLoad({ kind: 'error' });
  };

  const sync = () => {
    const v = videoRef.current;
    if (!v) return;
    setPos({ time: v.currentTime || 0, duration: v.duration || 0 });
    if (canSeek(v)) setSkipWait(false);
  };
  const toggle = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) startPlaying(v); else v.pause();
  };
  const seek = (delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    if (!canSeek(v)) {
      setSkipWait(true);
      return;
    }
    v.currentTime = seekTarget(v.currentTime || 0, delta, v.duration);
    sync();
  };
  // A modal (the doorbell bar) has the keys: they must not seek or pause the recording underneath.
  const dialogOpen = useDialogOpen();
  const ready = load.kind === 'ready';
  /**
   * Zoom while the recording shows. Its keys come first: zoomed, the arrows pan instead of skipping
   * and Back steps out; OK still pauses. A new visit to the screen starts at the whole picture.
   */
  const zk = useZoomKeys({ enabled: props.active && ready && !dialogOpen, barVisible: false, mode: 'player', onZoom: () => {} });
  const latest = useRef({ toggle, seek, dialogOpen });
  latest.current = { toggle, seek, dialogOpen };

  useEffect(() => {
    if (!props.active) return;
    const onKey = (ev: KeyboardEvent) => {
      const k = toRemoteKey(ev);
      if (latest.current.dialogOpen) return;
      if (k === 'left' || k === 'rewind') latest.current.seek(-SEEK_SECONDS);
      else if (k === 'right' || k === 'forward') latest.current.seek(SEEK_SECONDS);
      else if (k === 'play' || k === 'pause' || k === 'playPause') {
        const v = videoRef.current;
        if (!v) return;
        if (k === 'play') startPlaying(v);
        else if (k === 'pause') v.pause();
        else latest.current.toggle();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [props.active]);

  // Leaving the screen frees the decoder (webOS plays one video at a time).
  // The ref must be stable: a new function per render would be called with null on every update.
  const videoEl = useCallback((el: HTMLVideoElement | null) => {
    if (el) { videoRef.current = el; return; }
    const old = videoRef.current;
    videoRef.current = null;
    if (old) { old.pause(); old.removeAttribute('src'); old.load(); }
  }, []);

  // Immediate: Play/Pause on the video surface acts on the key press itself.
  const { ref } = useFocusable('player-surface', { autoFocus: true, onOk: toggle, immediate: true });
  const pct = pos.duration > 0 ? Math.min(100, (pos.time / pos.duration) * 100) : 0;

  return (
    <div class="player">
      <div class="player-head">
        <span class="player-title">{event ? event.cameraName : 'Recording'}</span>
        {event && <span class="player-sub">{eventLabel(event)}, {formatEventTime(event.createdAt)}</span>}
      </div>
      {/* Ring's text, as a text node only (never HTML); already bounded at ingress. */}
      {event && event.description && (
        <p class="player-desc"><span class="player-ai">{AI_LABEL}</span> <span class="player-desc-text">{event.description}</span></p>
      )}
      <div class="player-stage" ref={(el: HTMLDivElement | null) => { (ref as { current: HTMLElement | null }).current = el; }}>
        {load.kind === 'loading' && <p class="player-msg">Loading recording…</p>}
        {load.kind === 'none' && <p class="player-msg">{MSG_NO_RECORDING}</p>}
        {load.kind === 'failed' && <p class="player-msg">{MSG_PLAYER_FAILED}</p>}
        {load.kind === 'error' && (
          <div class="player-error">
            <p class="player-msg">{MSG_PLAY_ERROR}</p>
            <Button id="player-back" label="Back" primary autoFocus onOk={() => router.pop()} />
          </div>
        )}
        {/* No still on the zoom map: the camera's live snapshot may show another scene than the recording. */}
        {load.kind === 'ready' && props.active && (
          <ZoomLayer zoom={zk.zoom} showChrome={zk.chromeVisible} layerRef={zk.layerRef}>
            <video
              class="player-video"
              src={load.url}
              autoPlay
              ref={videoEl}
              onLoadedMetadata={sync}
              onDurationChange={sync}
              onTimeUpdate={sync}
              onProgress={sync}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onError={onVideoError}
            />
          </ZoomLayer>
        )}
        {ready && !playing && <Icon name="play" class="player-paused" />}
      </div>
      {ready && (
        <div class="player-bar">
          <div class="player-track"><div class="player-fill" style={{ width: pct + '%' }} /></div>
          <span class="player-time">{formatClock(pos.time)} / {formatClock(pos.duration)}</span>
        </div>
      )}
      {ready && (
        <p class="player-hint">
          {zk.zoom.level > 1 ? PLAYER_HINT_ZOOMED : PLAYER_HINT}
          {zk.zoom.level <= 1 && <span class="player-zoom-hint">{PLAYER_ZOOM_HINT}</span>}
          {skipWait && <span class="player-loading">{MSG_STILL_LOADING}</span>}
        </p>
      )}
    </div>
  );
}
