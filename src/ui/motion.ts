// Motion level and the JS side of the motion tokens in motion.css (keep the two in step).

import { isLegacy } from '../platform/flavor';

export type MotionLevel = 'full' | 'reduced';

/**
 * `reduced` on the legacy build (webOS 5 / Chromium 68, a weak GPU that is already decoding live
 * video): 60% durations, no cascades, nothing moves in multi-view. `full` everywhere else.
 */
export function motionLevel(): MotionLevel {
  return isLegacy() ? 'reduced' : 'full';
}

/** Puts the level on <html data-motion> so motion.css can pick its token set. */
export function applyMotion(): void {
  document.documentElement.dataset.motion = motionLevel();
}

const scaled = (ms: number) => (motionLevel() === 'reduced' ? Math.round(ms * 0.6) : ms);

/** --t-enter: a screen's entrance. */
export const enterMs = () => scaled(200);
/** --t-exit: how long a leaving screen stays mounted before it unmounts. */
export const exitMs = () => scaled(150);
/** --t-press: the squash on OK before the action runs. */
export const pressMs = () => scaled(90);
/**
 * --t-zoom: one camera zoom glide. Not the 60% rule: webOS 5's video plane needs a real glide to
 * follow a zoom (200 ms linear there, see motion.css), so legacy has its own value.
 */
export const zoomMs = () => (motionLevel() === 'reduced' ? 200 : 250);

/** Only the first this-many items of a list cascade in; the rest just appear with the screen. */
export const CASCADE_MAX = 10;

/** Class and style for the `i`th item of a cascading list (`animation-delay: --i × --stagger`). */
export function cascade(i: number): { class: string; style: { '--i': string } | undefined } {
  return i < CASCADE_MAX ? { class: 'cascade', style: { '--i': String(i) } } : { class: '', style: undefined };
}
