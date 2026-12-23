import { createContext } from 'preact';
import type { ComponentChildren, RefObject } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { toRemoteKey } from '../../platform/keys';
import { pickNext } from './spatial';
import { pressMs } from '../motion';

type BackHandler = () => boolean | void;
interface Entry { id: string; el: () => HTMLElement | null; onOk: () => (() => void) | undefined; immediate: boolean }
interface Holder { current: BackHandler }

/**
 * Stable for the provider's lifetime: a focus move or an active change re-renders only the items
 * whose own `focused` flips (via subscribe), not every focusable on the screen. With hundreds of
 * History rows on webOS 5 a full re-render took most of a second.
 */
interface Ctx {
  isFocused(id: string): boolean;
  subscribe(l: () => void): () => void;
  register(entry: Entry, autoFocus: boolean): () => void;
  focus(id: string): void;
  ok(id: string): void;
  addBack(h: Holder): () => void;
}

const FocusContext = createContext<Ctx | null>(null);

/** Elements mid-squash; a re-render that rewrites `class` (e.g. a click that also focuses) keeps `.pressed`. */
const pressing = new WeakSet<HTMLElement>();

function isEditable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true || el.getAttribute('contenteditable') === 'true';
}

function scrollIntoView(el: HTMLElement): void {
  const anyEl = el as any;
  if (typeof anyEl.scrollIntoViewIfNeeded === 'function') anyEl.scrollIntoViewIfNeeded(false);
  else if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/**
 * One FocusProvider per screen. Only a provider with `active` (the top screen) reacts to keys and
 * shows the focus ring; inactive providers remember their focus for when they become top again.
 * `onBack` runs when no useBackHandler in this provider is registered.
 */
export function FocusProvider(props: { active?: boolean; onBack?: () => void; children?: ComponentChildren }) {
  const active = props.active !== false;
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const entries = useRef<Entry[]>([]);
  const backs = useRef<Holder[]>([]);
  const focusedRef = useRef<string | null>(null);
  /** An OK squash is under way (see press). */
  const squashing = useRef(false);
  const activeRef = useRef(active);
  const onBackRef = useRef(props.onBack);
  activeRef.current = active;
  onBackRef.current = props.onBack;

  const listeners = useRef<(() => void)[]>([]);
  const notify = () => listeners.current.slice().forEach((l) => l());
  const setFocus = (id: string | null) => {
    focusedRef.current = id;
    setFocusedId(id);
    notify();
  };
  /**
   * OK (or a pointer click) on `e`. Anticipation: the item squashes (`.pressed`) for --t-press,
   * then its action runs, if this screen is still active and the item still there. Another OK
   * during the squash is swallowed: before the delay, the first action (say, opening a screen)
   * had already taken effect by the time a second key arrived, so it could never run twice. A
   * text field (`immediate`) opens the TV keyboard at once. Returns false when there is nothing to run.
   */
  const press = (e: Entry): boolean => {
    const cb = e.onOk();
    if (!cb) return false;
    if (e.immediate) {
      cb();
      return true;
    }
    if (squashing.current) return true;
    squashing.current = true;
    const el = e.el();
    if (el) {
      pressing.add(el);
      el.classList.add('pressed');
    }
    setTimeout(() => {
      squashing.current = false;
      if (el) {
        pressing.delete(el);
        el.classList.remove('pressed');
      }
      if (!activeRef.current || entries.current.indexOf(e) < 0) return;
      const now = e.onOk(); // the latest handler: state may have moved on during the squash
      if (now) now();
    }, pressMs());
    return true;
  };
  const ensureFocus = () => {
    const list = entries.current;
    if (!list.length) return setFocus(null);
    if (!focusedRef.current || !list.some((e) => e.id === focusedRef.current)) setFocus(list[0].id);
  };

  const ctx = useMemo<Ctx>(() => ({
    isFocused: (id) => activeRef.current && focusedRef.current === id,
    subscribe(l) {
      listeners.current.push(l);
      return () => { listeners.current = listeners.current.filter((x) => x !== l); };
    },
    register(entry, autoFocus) {
      entries.current.push(entry);
      if (activeRef.current && (autoFocus || !entries.current.some((e) => e.id === focusedRef.current && e !== entry))) {
        setFocus(entry.id);
      }
      return () => {
        entries.current = entries.current.filter((e) => e !== entry);
        if (focusedRef.current === entry.id) {
          focusedRef.current = null;
          if (activeRef.current) ensureFocus(); else setFocus(null);
        }
      };
    },
    focus(id) { if (activeRef.current) setFocus(id); },
    ok(id) {
      if (!activeRef.current) return;
      const e = entries.current.find((x) => x.id === id);
      if (e) press(e);
    },
    addBack(h) {
      backs.current.push(h);
      return () => { backs.current = backs.current.filter((b) => b !== h); };
    },
  }), []);

  // Items re-read isFocused when the screen turns active or inactive (the ring shows only while active).
  useLayoutEffect(() => { notify(); }, [active]);
  // Becoming active: make sure something valid is focused.
  useEffect(() => { if (active) ensureFocus(); }, [active]);

  // Keep the focused element visible.
  useEffect(() => {
    if (!active || !focusedId) return;
    const e = entries.current.find((x) => x.id === focusedId);
    const el = e && e.el();
    if (el) scrollIntoView(el);
  }, [active, focusedId]);

  useEffect(() => {
    if (!active) return;
    const onKey = (ev: KeyboardEvent) => {
      // Turned inactive (say, popped and now leaving) but this listener is not removed until the
      // effect cleanup runs after the next paint: a quick second Back must not reach this screen.
      if (!activeRef.current) return;
      if (ev.isComposing || ev.keyCode === 229) return;
      const k = toRemoteKey(ev);
      if (!k) return;
      if (isEditable(ev.target)) {
        // Let the field keep its native caret/delete/submit behaviour.
        if (k === 'left' || k === 'right' || k === 'ok') return;
        if (k === 'back' && (ev.key === 'Backspace' || ev.keyCode === 8)) return;
      }
      if (k === 'left' || k === 'right' || k === 'up' || k === 'down') {
        ev.preventDefault();
        const cur = entries.current.find((e) => e.id === focusedRef.current);
        const curEl = cur && cur.el();
        if (!cur || !curEl || !curEl.isConnected) {
          const first = entries.current.find((e) => { const el = e.el(); return !!el && el.isConnected; });
          if (first) setFocus(first.id);
          return;
        }
        const from = curEl.getBoundingClientRect();
        const cands: { id: string; rect: { left: number; top: number; width: number; height: number } }[] = [];
        for (const e of entries.current) {
          const el = e.el();
          if (e === cur || !el) continue;
          const r = el.getBoundingClientRect();
          cands.push({ id: e.id, rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
        }
        const next = pickNext({ left: from.left, top: from.top, width: from.width, height: from.height }, cands, k);
        if (next) setFocus(next);
      } else if (k === 'ok') {
        const e = entries.current.find((x) => x.id === focusedRef.current);
        if (e && press(e)) ev.preventDefault();
      } else if (k === 'back') {
        const top = backs.current[backs.current.length - 1];
        if (top) {
          // Latest registered handler wins; returning false leaves Back unhandled.
          if (top.current() !== false) ev.preventDefault();
        } else if (onBackRef.current) {
          ev.preventDefault();
          onBackRef.current();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [active]);

  return <FocusContext.Provider value={ctx}>{props.children}</FocusContext.Provider>;
}

export function useFocusable(
  id: string,
  /** `immediate`: OK runs at once, with no press squash (a text field opening the TV keyboard). */
  opts: { onOk?: () => void; autoFocus?: boolean; immediate?: boolean } = {},
): { ref: RefObject<HTMLElement>; focused: boolean } {
  const ctx = useContext(FocusContext);
  const ref = useRef<HTMLElement | null>(null);
  const okRef = useRef(opts.onOk);
  okRef.current = opts.onOk;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const autoFocus = !!opts.autoFocus;
  const immediate = !!opts.immediate;

  useEffect(() => {
    const c = ctxRef.current;
    if (!c) return;
    const unregister = c.register({ id, el: () => ref.current, onOk: () => okRef.current, immediate }, autoFocus);
    const el = ref.current;
    const onEnter = () => { if (ctxRef.current) ctxRef.current.focus(id); };
    const onClick = () => {
      const x = ctxRef.current;
      if (x) { x.focus(id); x.ok(id); }
    };
    if (el) {
      el.addEventListener('mouseenter', onEnter);
      el.addEventListener('mouseover', onEnter);
      el.addEventListener('click', onClick);
    }
    return () => {
      unregister();
      if (el) {
        el.removeEventListener('mouseenter', onEnter);
        el.removeEventListener('mouseover', onEnter);
        el.removeEventListener('click', onClick);
      }
    };
  }, [id, !!ctx]);

  const [focused, setFocused] = useState(() => !!ctx && ctx.isFocused(id));
  useLayoutEffect(() => {
    if (!ctx) return undefined;
    const update = () => setFocused(ctx.isFocused(id));
    update();
    return ctx.subscribe(update);
  }, [ctx, id]);
  // Layout effect: the classes are right before the browser paints (no one-frame ring flicker).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (focused) el.classList.add('focused'); else el.classList.remove('focused');
    if (pressing.has(el)) el.classList.add('pressed');
  }, [focused]);

  return { ref: ref as RefObject<HTMLElement>, focused };
}

/** Register a Back handler for the enclosing screen. Return false to leave Back unhandled. */
export function useBackHandler(cb: BackHandler): void {
  const ctx = useContext(FocusContext);
  const holder = useRef<Holder>({ current: cb });
  holder.current.current = cb;
  useEffect(() => (ctx ? ctx.addBack(holder.current) : undefined), [!!ctx]);
}

/**
 * The enclosing screen's focus, to move it from code: `focus(id)` (only while the screen is active)
 * and `isFocused(id)`. Null outside a FocusProvider.
 */
export function useFocusControl(): { focus(id: string): void; isFocused(id: string): boolean } | null {
  const ctx = useContext(FocusContext);
  return ctx ? { focus: ctx.focus, isFocused: ctx.isFocused } : null;
}
