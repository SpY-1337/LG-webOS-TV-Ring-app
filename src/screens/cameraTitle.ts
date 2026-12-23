import type { Camera } from '../ring/types';

/**
 * The camera page's title, kept apart from the page so Live View (its button's label) and the page
 * share it without importing each other. The refresh note is shared the same way (Live View's Light).
 */

/** The page's title (and its button's label in Live View) for a shared camera: nothing on it can be changed. */
export const PAGE_TITLE = 'Camera info';
/** The same for an owned camera: some of its settings can be changed there. */
export const PAGE_TITLE_EDIT = 'Camera settings';

/**
 * Ring accepted a change but the devices reload after it failed: the value Ring accepted shows, with
 * this. On the camera page also under the title when the reload on entry failed (cached values shown).
 */
export const MSG_REFRESH_FAILED = "Couldn't refresh just now";

/** The page's title, and the Live View button's label, for this camera. */
export function pageTitle(c: Camera): string {
  return c.shared ? PAGE_TITLE : PAGE_TITLE_EDIT;
}
