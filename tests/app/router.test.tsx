// @vitest-environment jsdom
import { render, render as rtlRender, cleanup, act, fireEvent } from '@testing-library/preact';
import { useEffect } from 'preact/hooks';
import { afterEach, vi } from 'vitest';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import { useFocusable } from '../../src/ui/focus/FocusProvider';
import { afterPress } from '../motionHelpers';

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
function setHidden(h: boolean) {
  hidden = h;
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}

afterEach(() => {
  cleanup();
  hidden = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const key = (keyCode: number, k: string) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: k });
  Object.defineProperty(e, 'keyCode', { value: keyCode });
  act(() => { document.dispatchEvent(e); });
  return e;
};
const back = () => key(461, 'GoBack');
const enter = () => key(13, 'Enter');

let router: Router;

function Probe(props: { route: Route; active: boolean }) {
  router = useRouter();
  return <div data-testid={props.route.name} data-active={String(props.active)} />;
}

/** A live screen the way later tasks build them: the session runs only while `active`. */
interface SessionStub { start: () => void; stop: () => void }
function FakeLive(props: { active: boolean; session: SessionStub }) {
  router = useRouter();
  useEffect(() => {
    if (!props.active) return undefined;
    props.session.start();
    return () => props.session.stop();
  }, [props.active]);
  return <div data-testid="live" data-active={String(props.active)} />;
}

function stack(initial: Route, session?: SessionStub) {
  return render(
    <ScreenStack
      initial={initial}
      render={(route, active) =>
        route.name === 'live' && session ? <FakeLive active={active} session={session} /> : <Probe route={route} active={active} />
      }
    />,
  );
}

const activeOf = (r: ReturnType<typeof render>, id: string) => r.getByTestId(id).getAttribute('data-active');

describe('ScreenStack', () => {
  it('pushing live over dashboard makes dashboard inactive; pop restores it', () => {
    const r = stack({ name: 'dashboard' });
    expect(activeOf(r, 'dashboard')).toBe('true');
    act(() => router.push({ name: 'live', cameraId: 7 }));
    expect(activeOf(r, 'dashboard')).toBe('false');
    expect(activeOf(r, 'live')).toBe('true');
    act(() => router.pop());
    expect(activeOf(r, 'dashboard')).toBe('true');
    expect(r.queryByTestId('live')).toBeNull();
  });

  it('keeps covered screens mounted but hidden', () => {
    const r = stack({ name: 'history' });
    act(() => router.push({ name: 'player', eventId: 'e1' }));
    const covered = r.getByTestId('history').closest('.screen') as HTMLElement;
    expect(covered.className).toContain('screen-covered');
    expect((r.getByTestId('player').closest('.screen') as HTMLElement).className).not.toContain('screen-covered');
  });

  it('replace swaps the top screen; reset leaves only the given route', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'multiview' }));
    act(() => router.replace({ name: 'multiviewPicker' }));
    expect(r.queryByTestId('multiview')).toBeNull();
    expect(activeOf(r, 'multiviewPicker')).toBe('true');
    expect(activeOf(r, 'dashboard')).toBe('false');
    act(() => router.reset({ name: 'login' }));
    expect(r.queryByTestId('dashboard')).toBeNull();
    expect(r.queryByTestId('multiviewPicker')).toBeNull();
    expect(activeOf(r, 'login')).toBe('true');
  });

  it('pop on the last screen does nothing', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.pop());
    expect(activeOf(r, 'dashboard')).toBe('true');
  });

  // Review Focus 4: Home pressed during live view.
  it('hiding the app stops the live session once; showing it again restarts it', () => {
    const session = { start: vi.fn(), stop: vi.fn() };
    const r = stack({ name: 'live', cameraId: 1 }, session);
    expect(session.start).toHaveBeenCalledTimes(1);

    setHidden(true);
    expect(activeOf(r, 'live')).toBe('false');
    expect(session.stop).toHaveBeenCalledTimes(1);
    setHidden(true); // a repeated event must not stop it twice
    expect(session.stop).toHaveBeenCalledTimes(1);

    setHidden(false);
    expect(activeOf(r, 'live')).toBe('true');
    expect(session.start).toHaveBeenCalledTimes(2);
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it('webOSRelaunch after hiding makes the top screen active again', () => {
    const session = { start: vi.fn(), stop: vi.fn() };
    const r = stack({ name: 'live', cameraId: 1 }, session);
    setHidden(true);
    hidden = false;
    act(() => { document.dispatchEvent(new Event('webOSRelaunch')); });
    expect(activeOf(r, 'live')).toBe('true');
    expect(session.start).toHaveBeenCalledTimes(2);
  });

  it('a covered live screen stops its session and restarts it when uncovered', () => {
    const session = { start: vi.fn(), stop: vi.fn() };
    const r = stack({ name: 'live', cameraId: 1 }, session);
    act(() => router.push({ name: 'doorbell', cameraId: 2 }));
    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(activeOf(r, 'live')).toBe('false');
    setHidden(true);
    setHidden(false); // still covered: stays stopped
    expect(session.start).toHaveBeenCalledTimes(1);
    act(() => router.pop());
    expect(session.start).toHaveBeenCalledTimes(2);
  });

  it('a screen opened while the app is hidden starts inactive', () => {
    hidden = true;
    const r = stack({ name: 'dashboard' });
    expect(activeOf(r, 'dashboard')).toBe('false');
  });

  describe('Back', () => {
    let close: ReturnType<typeof vi.fn>;
    beforeEach(() => {
      close = vi.fn();
      vi.spyOn(window, 'close').mockImplementation(close as any);
    });
    afterEach(() => vi.restoreAllMocks());

    // Task 19: a popped screen plays its exit (--t-exit) before it unmounts; it is inactive at once.
    it('pops a pushed screen', () => {
      vi.useFakeTimers();
      const r = stack({ name: 'dashboard' });
      act(() => router.push({ name: 'settings' }));
      expect(back().defaultPrevented).toBe(true);
      expect(activeOf(r, 'settings')).toBe('false');
      expect(activeOf(r, 'dashboard')).toBe('true');
      act(() => { vi.advanceTimersByTime(150); });
      expect(r.queryByTestId('settings')).toBeNull();
      expect(activeOf(r, 'dashboard')).toBe('true');
    });

    it('on the bottom screen asks "Exit Ring?"; Yes closes the app', async () => {
      const r = stack({ name: 'dashboard' });
      back();
      expect(r.getByText('Exit Ring?')).toBeTruthy();
      fireEvent.click(r.getByText('Yes'));
      await afterPress(); // Task 19: the press squash comes first
      expect(close).toHaveBeenCalledTimes(1);
      expect(r.queryByText('Exit Ring?')).toBeNull();
    });

    it('No, or Back again, dismisses the question without closing', async () => {
      const r = stack({ name: 'dashboard' });
      back();
      fireEvent.click(r.getByText('No'));
      await afterPress(); // Task 19: the press squash comes first
      expect(r.queryByText('Exit Ring?')).toBeNull();
      back();
      expect(r.getByText('Exit Ring?')).toBeTruthy();
      back();
      await act(async () => {});
      expect(r.queryByText('Exit Ring?')).toBeNull();
      expect(close).not.toHaveBeenCalled();
    });

    it('No is focused first, and the screen underneath ignores keys while the question is shown', async () => {
      const ok = vi.fn();
      function Screen() {
        const { ref } = useFocusable('thing', { onOk: ok, autoFocus: true });
        return <button ref={(el: HTMLButtonElement | null) => { (ref as any).current = el; }}>thing</button>;
      }
      const r = render(<ScreenStack initial={{ name: 'dashboard' }} render={() => <Screen />} />);
      back();
      expect(r.getByText('No').className).toContain('focused');
      enter();
      await afterPress(); // Task 19: the press squash comes first
      expect(ok).not.toHaveBeenCalled();
      expect(r.queryByText('Exit Ring?')).toBeNull();
      expect(close).not.toHaveBeenCalled();
      enter();
      await afterPress();
      expect(ok).toHaveBeenCalledTimes(1);
    });
  });
});

describe('screen motion', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  const screenOf = (r: ReturnType<typeof render>, id: string) => r.getByTestId(id).closest('.screen') as HTMLElement;
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it('the first screen enters, and the enter class goes after --t-enter', () => {
    const r = stack({ name: 'dashboard' });
    expect(screenOf(r, 'dashboard').className).toContain('screen-enter');
    tick(199);
    expect(screenOf(r, 'dashboard').className).toContain('screen-enter');
    tick(1);
    expect(screenOf(r, 'dashboard').className).not.toContain('screen-enter');
  });

  it('a pushed screen enters over the old one, which stays painted (but inactive) until the entrance ends', () => {
    const r = stack({ name: 'dashboard' });
    tick(200);
    act(() => router.push({ name: 'settings' }));
    expect(screenOf(r, 'settings').className).toContain('screen-enter');
    expect(activeOf(r, 'settings')).toBe('true');
    expect(activeOf(r, 'dashboard')).toBe('false');
    expect(screenOf(r, 'dashboard').className).not.toContain('screen-covered');
    tick(200);
    expect(screenOf(r, 'settings').className).not.toContain('screen-enter');
    expect(screenOf(r, 'dashboard').className).toContain('screen-covered');
  });

  it('pop: the leaving screen turns inactive at once, plays its exit, and unmounts after --t-exit', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'settings' }));
    tick(200);
    act(() => router.pop());
    const leaving = screenOf(r, 'settings');
    expect(leaving.className).toContain('screen-exit');
    expect(leaving.getAttribute('aria-hidden')).toBe('true');
    expect(activeOf(r, 'settings')).toBe('false');
    expect(activeOf(r, 'dashboard')).toBe('true');
    expect(screenOf(r, 'dashboard').className).not.toContain('screen-covered');
    tick(149);
    expect(r.queryByTestId('settings')).not.toBeNull();
    tick(1);
    expect(r.queryByTestId('settings')).toBeNull();
  });

  it('the new top screen takes keys at once while the old one is still leaving', () => {
    const okDash = vi.fn();
    const okSet = vi.fn();
    function Thing(props: { id: string; ok: () => void }) {
      router = useRouter();
      const { ref } = useFocusable(props.id, { onOk: props.ok, autoFocus: true });
      return <button data-testid={props.id} ref={(el: HTMLButtonElement | null) => { (ref as any).current = el; }}>{props.id}</button>;
    }
    const r = render(
      <ScreenStack
        initial={{ name: 'dashboard' }}
        render={(route) => (route.name === 'dashboard' ? <Thing id="dash" ok={okDash} /> : <Thing id="set" ok={okSet} />)}
      />,
    );
    act(() => router.push({ name: 'settings' }));
    tick(200);
    act(() => router.pop());
    expect(r.queryByTestId('set')).not.toBeNull(); // still leaving
    enter();
    tick(90); // the OK press squash
    expect(okDash).toHaveBeenCalledTimes(1);
    expect(okSet).not.toHaveBeenCalled();
  });

  it('a leaving screen keeps its instance (it is not remounted for its exit)', () => {
    let mounts = 0;
    function Counted() {
      router = useRouter();
      useEffect(() => { mounts++; }, []);
      return <div data-testid="counted" />;
    }
    const r = render(<ScreenStack initial={{ name: 'dashboard' }} render={(route, active) => (route.name === 'settings' ? <Counted /> : <Probe route={route} active={active} />)} />);
    act(() => router.push({ name: 'settings' }));
    expect(mounts).toBe(1);
    act(() => router.pop());
    expect(r.queryByTestId('counted')).not.toBeNull();
    expect(mounts).toBe(1);
  });

  it("the stack's motion timers never re-render a screen's content", () => {
    const renders: { [name: string]: number } = {};
    const render = (route: Route, active: boolean) => {
      renders[route.name] = (renders[route.name] || 0) + 1;
      return <Probe route={route} active={active} />;
    };
    const r = rtlRender(<ScreenStack initial={{ name: 'dashboard' }} render={render} />);
    tick(200);
    act(() => router.push({ name: 'settings' }));
    const afterPush = { ...renders };
    tick(200); // the entrance ends: the dashboard gets covered, nothing is re-rendered
    expect(renders).toEqual(afterPush);
    act(() => router.pop());
    const afterPop = { ...renders };
    tick(150); // the exit ends and the settings screen unmounts
    expect(renders).toEqual(afterPop);
    expect(r.queryByTestId('settings')).toBeNull();
  });

  it('replace: the old top exits while the new one enters', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'settings' }));
    tick(200);
    act(() => router.replace({ name: 'history' }));
    expect(screenOf(r, 'settings').className).toContain('screen-exit');
    expect(screenOf(r, 'history').className).toContain('screen-enter');
    expect(activeOf(r, 'history')).toBe('true');
    tick(150);
    expect(r.queryByTestId('settings')).toBeNull();
  });

  it('reset drops every screen at once and the new one enters', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'settings' }));
    act(() => router.reset({ name: 'login' }));
    expect(r.queryByTestId('settings')).toBeNull();
    expect(r.queryByTestId('dashboard')).toBeNull();
    expect(screenOf(r, 'login').className).toContain('screen-enter');
  });

  it('screens with live or recorded video never animate: no entrance, and they unmount at once', () => {
    for (const route of [
      { name: 'live', cameraId: 1 },
      { name: 'multiview' },
      { name: 'doorbell', cameraId: 1 },
      { name: 'player', eventId: 'e' },
    ] as Route[]) {
      const r = stack({ name: 'dashboard' });
      tick(200);
      act(() => router.push(route));
      expect(screenOf(r, route.name).className).not.toContain('screen-enter');
      expect(screenOf(r, 'dashboard').className).toContain('screen-covered');
      act(() => router.pop());
      expect(r.queryByTestId(route.name)).toBeNull();
      cleanup();
    }
  });

  // Task 19b: a leaving screen (.screen-exit, z-index 1) must never paint over a video screen.
  it('pushing a video screen while another is leaving drops the leaving one at once (doorbell pop-up)', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'settings' }));
    tick(200);
    act(() => router.pop());
    expect(screenOf(r, 'settings').className).toContain('screen-exit');
    act(() => router.push({ name: 'doorbell', cameraId: 1 }));
    expect(r.queryByTestId('settings')).toBeNull();
    expect(r.container.querySelector('.screen-exit')).toBeNull();
    expect(activeOf(r, 'doorbell')).toBe('true');
  });

  it('replacing a screen with a video screen drops the old one at once, with no exit over the video', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'settings' }));
    tick(200);
    act(() => router.replace({ name: 'live', cameraId: 1 }));
    expect(r.queryByTestId('settings')).toBeNull();
    expect(r.container.querySelector('.screen-exit')).toBeNull();
    expect(activeOf(r, 'live')).toBe('true');
  });

  it('pushing a non-video screen still lets the leaving one finish its exit', () => {
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'settings' }));
    tick(200);
    act(() => router.pop());
    act(() => router.push({ name: 'history' }));
    expect(screenOf(r, 'settings').className).toContain('screen-exit');
    tick(150);
    expect(r.queryByTestId('settings')).toBeNull();
  });

  it('reduced motion (legacy build): the exit lasts 90 ms', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const r = stack({ name: 'dashboard' });
    act(() => router.push({ name: 'settings' }));
    act(() => router.pop());
    tick(89);
    expect(r.queryByTestId('settings')).not.toBeNull();
    tick(1);
    expect(r.queryByTestId('settings')).toBeNull();
  });
});
