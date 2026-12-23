/**
 * The doorbell bar app's window is an overlay above another app (appinfo defaultWindowType
 * "overlay"). It is drawn on screen and has the keys, but the TV reports its page as hidden and
 * unfocused the whole time, because it is not the foreground app (live-bar spike: over Prime,
 * document.hidden stayed true). The real DoorbellBar closes at once on a hidden page, and the
 * router keeps a hidden page's notice inactive (no keys).
 *
 * This window exists only while it is drawn (it is closed on Watch, Back, the 30 s timer or an
 * early close), so it says so: visible and focused. Returns whether it took.
 */
export function forceVisible(doc: Document = document): boolean {
  try {
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false });
  } catch (e) {
    // a non-configurable property: checked below
  }
  try {
    Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => 'visible' });
  } catch (e) {
    // as above
  }
  try {
    doc.hasFocus = () => true;
  } catch (e) {
    // a frozen document
  }
  return doc.hidden === false && doc.visibilityState === 'visible' && doc.hasFocus() === true;
}
