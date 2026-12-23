import { useRef } from 'preact/hooks';
import type { Route } from './router';
import { isLegacy } from '../platform/flavor';

/** Full-screen video screens: no glow (the video covers everything), so it costs nothing. */
const COVERED: Route['name'][] = ['live', 'doorbell', 'player'];
/** Multi-view and shuffle only show the glow in the gaps between tiles. */
const GAPS: Route['name'][] = ['multiview', 'shuffle'];

/**
 * Task 28 flag: the glow behind multi-view and shuffle on the legacy flavor. Off: on the webOS 5 TV
 * the renderer (WebAppMgr) restarted during Shuffle with the glow on, and a 60-minute Shuffle soak
 * of the same build with it off was clean (soak-glow-legacy.md). The modern flavor keeps it.
 */
export const GLOW_OPTIONS = { onLegacyVideo: false };

/** Whether a glow is drawn in route `name`'s screen. */
export function glowShown(name: Route['name'], legacy: boolean, opts: { onLegacyVideo: boolean } = GLOW_OPTIONS): boolean {
  if (COVERED.indexOf(name) >= 0) return false;
  if (GAPS.indexOf(name) >= 0 && legacy && !opts.onLegacyVideo) return false;
  return true;
}

export const GLOW_CYCLE_MS = 45000;
/** The one clock every glow is locked to. */
const APP_START = Date.now();

/** animation-delay (ms, negative) that starts a glow mounted at `now` in step with every other glow. */
export function glowDelayMs(now: number = Date.now(), appStart: number = APP_START): number {
  return -((now - appStart) % GLOW_CYCLE_MS);
}

/**
 * The ScreenStack `behind` for the app: a glow inside every visible screen that shows one. A covered
 * screen has none (hidden layers would still animate); it gets a fresh, phase-locked one when it is
 * revealed again.
 */
export const glowBehind = (route: Route, covered: boolean) =>
  !covered && glowShown(route.name, isLegacy()) ? <CornerGlow /> : null;

/**
 * A slow Ring-blue brightness pulse in the top-left and bottom-right corners, behind a screen's
 * content. Each screen has its own, phase-locked to the app clock, so a screen entering over another
 * shows the glow at exactly the same brightness. Pre-made dithered images; only opacity moves.
 */
export function CornerGlow() {
  const delay = useRef<string | undefined>(undefined);
  if (delay.current === undefined) delay.current = glowDelayMs() + 'ms';
  const style = { animationDelay: delay.current };
  return (
    <div class="glow" aria-hidden="true">
      <div class="glow-c glow-tl" style={style} />
      <div class="glow-c glow-br" style={style} />
    </div>
  );
}
