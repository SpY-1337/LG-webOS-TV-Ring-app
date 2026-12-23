import { Component, createContext } from 'preact';
import type { ComponentChildren } from 'preact';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { isVisible, onVisibilityChange } from '../platform/lifecycle';
import { FocusProvider } from './focus/FocusProvider';
import { ConfirmDialog } from './ConfirmDialog';
import { enterMs, exitMs } from './motion';

export type Route =
  | { name: 'login' }
  | { name: 'twoFactor'; prompt: string }
  | { name: 'dashboard' }
  | { name: 'live'; cameraId: number }
  | { name: 'cameraInfo'; cameraId: number }
  | { name: 'multiview' }
  | { name: 'multiviewPicker' }
  | { name: 'multiviewChoice' }
  | { name: 'shuffleSetup' }
  | { name: 'shuffle' }
  | { name: 'history'; cameraId?: number }
  | { name: 'player'; eventId: string }
  | { name: 'doorbell'; cameraId: number; cameraName?: string }
  | { name: 'settings' }
  | { name: 'hue' }
  | { name: 'agree' }
  | { name: 'legal'; doc: 'terms' | 'privacy' };

export interface Router {
  /** Opens `r` on top; the screen underneath stays mounted but becomes inactive. */
  push(r: Route): void;
  /** Closes the top screen (never the last one). */
  pop(): void;
  /** Swaps the top screen for `r`. */
  replace(r: Route): void;
  /** Closes every screen and opens `r`. */
  reset(r: Route): void;
  /** Asks a Yes/No question over the top screen; resolves true for Yes. */
  confirm(message: string): Promise<boolean>;
  /** Closes an open Yes/No question as No (nothing happens if none is open). */
  dismissConfirm(): void;
  /**
   * Shows `node` in the notice slot over the top screen (the doorbell bar). Like the Yes/No
   * question it takes the keys and holds auto-hide, while the screens stay `active` (their streams
   * keep playing). A notice already open is updated in place; otherwise a fresh one drops in.
   */
  showNotice(node: ComponentChildren): void;
  /** Closes the open notice; it slides away for --t-exit (at once if a video screen opens). */
  closeNotice(): void;
}

/**
 * Renders one screen. `active` is true only for the top screen while the app is visible; a
 * screen must stop its streams when `active` turns false and restart them when it turns true.
 */
export type RenderScreen = (route: Route, active: boolean) => ComponentChildren;

const RouterContext = createContext<Router | null>(null);
const TopRouteContext = createContext<(() => Route) | null>(null);
/** A Yes/No question (router.confirm) or a notice (router.showNotice) is open: it has the keys. */
const DialogOpenContext = createContext(false);
/** A notice (router.showNotice) is open over the screens. */
const NoticeOpenContext = createContext(false);

/**
 * True while a Yes/No question or a notice is open: a modal has the keys, so a screen's own key
 * listeners must ignore keys, and auto-hiding overlays hold. It reaches every screen even though
 * ScreenBody does not re-render for it (context updates go straight to the components that read it).
 */
export function useDialogOpen(): boolean {
  return useContext(DialogOpenContext);
}

/** True while a notice (router.showNotice, e.g. the doorbell bar) is open. */
export function useNoticeOpen(): boolean {
  return useContext(NoticeOpenContext);
}

/** Returns a function giving the route currently on top of the stack (always the latest). */
export function useTopRoute(): () => Route {
  const t = useContext(TopRouteContext);
  if (!t) throw new Error('useTopRoute must be used inside a ScreenStack');
  return t;
}

export function useRouter(): Router {
  const r = useContext(RouterContext);
  if (!r) throw new Error('useRouter must be used inside a ScreenStack');
  return r;
}

interface Entry {
  key: number;
  route: Route;
}
interface Question {
  message: string;
  resolve: (yes: boolean) => void;
}
interface Notice {
  key: number;
  node: ComponentChildren;
}

let nextKey = 1;
const entry = (route: Route): Entry => ({ key: nextKey++, route });

/**
 * Screens that show live or recorded video never animate: no entrance, and they unmount the moment
 * they close (a moving video layer costs the old TV's GPU frames, and its decoder must be freed).
 */
const VIDEO_ROUTES: Route['name'][] = ['live', 'multiview', 'shuffle', 'doorbell', 'player'];
const animates = (r: Route) => VIDEO_ROUTES.indexOf(r.name) < 0;

/**
 * A screen's content. It re-renders only when its route, `active` or the render function change,
 * not when the stack's own motion state (entering/leaving timers, the Yes/No question) changes:
 * re-rendering every mounted screen for those cost frames mid-animation on the TVs.
 */
class ScreenBody extends Component<{ route: Route; active: boolean; render: RenderScreen }> {
  shouldComponentUpdate(next: { route: Route; active: boolean; render: RenderScreen }) {
    const p = this.props;
    return next.route !== p.route || next.active !== p.active || next.render !== p.render;
  }
  render() {
    return this.props.render(this.props.route, this.props.active);
  }
}

/**
 * The screen stack. Every screen stays mounted (so it keeps its scroll and focus) and gets its
 * own FocusProvider; only the top one, while the app is visible, is active. Back pops; on the
 * bottom screen it asks "Exit Ring?".
 */
export function ScreenStack(props: {
  initial: Route;
  render: RenderScreen;
  /** Drawn inside each screen, behind its content (the corner glow); null for none. `covered`: hidden under another screen. */
  behind?: (route: Route, covered: boolean) => ComponentChildren;
  children?: ComponentChildren;
}) {
  const [stack, setStack] = useState<Entry[]>(() => [entry(props.initial)]);
  const [visible, setVisible] = useState(isVisible);
  const [question, setQuestionState] = useState<Question | null>(null);
  const questionRef = useRef<Question | null>(null);
  const setQuestion = (q: Question | null) => {
    questionRef.current = q;
    setQuestionState(q);
  };
  /** Closes the open question (if any) with `yes`. */
  const answer = (yes: boolean) => {
    const q = questionRef.current;
    if (!q) return;
    setQuestion(null);
    q.resolve(yes);
  };

  // The notice slot: the open notice, or one sliding away (no keys) for --t-exit.
  const [notice, setNoticeState] = useState<Notice | null>(null);
  const noticeRef = useRef<Notice | null>(null);
  const [leavingNotice, setLeavingNotice] = useState<Notice | null>(null);
  const setNotice = (n: Notice | null) => {
    noticeRef.current = n;
    setNoticeState(n);
  };

  useEffect(() => {
    setVisible(isVisible()); // may have changed before this effect subscribed
    return onVisibilityChange(setVisible);
  }, []);

  /** Always the latest stack, updated the moment a push/pop/replace/reset is requested. */
  const stackRef = useRef<Entry[]>(stack);
  const update = (f: (s: Entry[]) => Entry[]) => {
    stackRef.current = f(stackRef.current);
    setStack(stackRef.current);
  };

  // Motion: keys of screens playing their entrance, and closed screens playing their exit. A
  // leaving screen is already off the stack (inactive, no keys); it only stays mounted for --t-exit.
  const [entering, setEntering] = useState<number[]>(() => (animates(props.initial) ? [stack[0].key] : []));
  const [leaving, setLeaving] = useState<Entry[]>([]);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const later = (ms: number, f: () => void) => {
    const t = setTimeout(() => {
      timers.current = timers.current.filter((x) => x !== t);
      f();
    }, ms);
    timers.current.push(t);
  };
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const enter = (e: Entry) => {
    if (!animates(e.route)) return;
    setEntering((k) => k.concat([e.key]));
    later(enterMs(), () => setEntering((k) => k.filter((x) => x !== e.key)));
  };
  const leave = (e: Entry | undefined) => {
    if (!e || !animates(e.route)) return;
    setEntering((k) => k.filter((x) => x !== e.key));
    setLeaving((l) => l.concat([e]));
    later(exitMs(), () => setLeaving((l) => l.filter((x) => x !== e)));
  };
  useEffect(() => {
    if (entering.length) later(enterMs(), () => setEntering((k) => k.filter((x) => x !== stack[0].key)));
  }, []);

  /**
   * A video screen coming in drops every leaving screen at once: a leaving screen is painted above
   * the stack (.screen-exit), so it would otherwise fade out over the new video.
   */
  const dropLeavingFor = (r: Route) => {
    if (!animates(r)) {
      setLeaving([]);
      setLeavingNotice(null);
    }
  };
  const closeNotice = () => {
    const n = noticeRef.current;
    if (!n) return;
    setNotice(null);
    if (!isVisible()) return;
    setLeavingNotice(n);
    later(exitMs(), () => setLeavingNotice((l) => (l === n ? null : l)));
  };

  const router = useMemo<Router>(() => {
    return {
      push(r) {
        const e = entry(r);
        update((s) => s.concat([e]));
        dropLeavingFor(r);
        enter(e);
      },
      pop() {
        const s = stackRef.current;
        if (s.length <= 1) return;
        const top = s[s.length - 1];
        update((x) => x.slice(0, -1));
        leave(top);
      },
      replace(r) {
        const e = entry(r);
        const s = stackRef.current;
        const top = s[s.length - 1];
        update((x) => x.slice(0, -1).concat([e]));
        if (animates(r)) leave(top);
        dropLeavingFor(r);
        enter(e);
      },
      reset(r) {
        answer(false);
        setNotice(null);
        setLeavingNotice(null);
        const e = entry(r);
        update(() => [e]);
        setLeaving([]);
        setEntering([]);
        enter(e);
      },
      confirm(message) {
        answer(false);
        return new Promise<boolean>((resolve) => setQuestion({ message, resolve }));
      },
      dismissConfirm() {
        answer(false);
      },
      showNotice(node) {
        const open = noticeRef.current;
        setLeavingNotice(null);
        setNotice({ key: open ? open.key : nextKey++, node });
      },
      closeNotice,
    };
  }, []);

  const askExit = () => {
    router.confirm('Exit Ring?').then((yes) => {
      if (yes) window.close();
    });
  };

  const shownNotice = notice || leavingNotice;
  const depth = stack.length;
  const getTop = useCallback(() => {
    const s = stackRef.current;
    return s[s.length - 1].route;
  }, []);
  // The screen under an entering one stays painted until the entrance ends.
  const topEntering = entering.indexOf(stack[depth - 1].key) >= 0;
  const screen = (e: Entry, top: boolean, covered: boolean, exiting: boolean) => {
    const active = top && visible;
    const cls =
      'screen' +
      (covered ? ' screen-covered' : '') +
      (entering.indexOf(e.key) >= 0 ? ' screen-enter' : '') +
      (exiting ? ' screen-exit' : '');
    return (
      <div key={e.key} class={cls} data-route={e.route.name} aria-hidden={top ? undefined : 'true'}>
        {props.behind && props.behind(e.route, covered)}
        <FocusProvider active={active && !question && !notice} onBack={depth > 1 ? router.pop : askExit}>
          <ScreenBody route={e.route} active={active} render={props.render} />
        </FocusProvider>
      </div>
    );
  };
  return (
    <RouterContext.Provider value={router}>
      <TopRouteContext.Provider value={getTop}>
      <DialogOpenContext.Provider value={!!question || !!notice}>
      <NoticeOpenContext.Provider value={!!notice}>
      {/* One keyed list, so a screen moving from the stack to `leaving` keeps its instance. */}
      {stack
        .map((e, i) => screen(e, i === depth - 1, i < depth - 1 && !(topEntering && i === depth - 2), false))
        .concat(leaving.map((e) => screen(e, false, false, true)))}
      {shownNotice && (
        <div key={shownNotice.key} class={'notice' + (notice ? '' : ' is-leaving')}>
          <FocusProvider active={!!notice && visible && !question} onBack={closeNotice}>
            {shownNotice.node}
          </FocusProvider>
        </div>
      )}
      {question && <ConfirmDialog message={question.message} active={visible} onAnswer={answer} />}
      {props.children}
      </NoticeOpenContext.Provider>
      </DialogOpenContext.Provider>
      </TopRouteContext.Provider>
    </RouterContext.Provider>
  );
}
