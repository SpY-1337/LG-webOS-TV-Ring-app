// @vitest-environment jsdom
import { render, fireEvent, cleanup, act } from '@testing-library/preact';
import { render as preactRender } from 'preact';
import { afterEach, vi } from 'vitest';
import { FocusProvider, useFocusable, useBackHandler } from '../../src/ui/focus/FocusProvider';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function stubRect(el: Element, top: number) {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ left: 0, top, width: 100, height: 50, right: 100, bottom: top + 50, x: 0, y: top } as DOMRect);
}

function Item({ id, onOk, top, autoFocus }: { id: string; onOk?: () => void; top: number; autoFocus?: boolean }) {
  const { ref, focused } = useFocusable(id, { onOk, autoFocus });
  return (
    <button
      data-testid={id}
      class={focused ? 'focused' : ''}
      ref={(el: HTMLButtonElement | null) => {
        if (el) stubRect(el, top);
        (ref as any).current = el;
      }}
    />
  );
}

function Back({ cb }: { cb: () => boolean | void }) {
  useBackHandler(cb);
  return null;
}

function List({ ok = vi.fn(), active = true, back }: { ok?: () => void; active?: boolean; back?: () => boolean | void }) {
  return (
    <FocusProvider active={active}>
      <Item id="a" top={0} autoFocus onOk={ok} />
      <Item id="b" top={100} onOk={ok} />
      <Item id="c" top={200} />
      {back && <Back cb={back} />}
    </FocusProvider>
  );
}

const key = (opts: KeyboardEventInit & { keyCode?: number }, target: EventTarget = document) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...opts });
  if (opts.keyCode) Object.defineProperty(e, 'keyCode', { value: opts.keyCode });
  act(() => { target.dispatchEvent(e); });
  return e;
};

describe('FocusProvider', () => {
  it('autoFocus focuses first item', () => {
    const { getByTestId } = render(<List />);
    expect(getByTestId('a').className).toBe('focused');
  });
  it('ArrowDown moves focus and prevents default; stays at the end', () => {
    const { getByTestId } = render(<List />);
    expect(key({ key: 'ArrowDown', keyCode: 40 }).defaultPrevented).toBe(true);
    expect(getByTestId('b').className).toBe('focused');
    key({ keyCode: 40 });
    key({ keyCode: 40 });
    expect(getByTestId('c').className).toBe('focused');
    key({ keyCode: 38 });
    expect(getByTestId('b').className).toBe('focused');
  });
  // Task 19: OK first squashes the item for --t-press (90 ms), then runs its action.
  it('Enter calls onOk of focused item', () => {
    vi.useFakeTimers();
    const ok = vi.fn();
    render(<List ok={ok} />);
    expect(key({ keyCode: 13 }).defaultPrevented).toBe(true);
    act(() => { vi.advanceTimersByTime(90); });
    expect(ok).toHaveBeenCalledTimes(1);
  });
  it('keyCode 461 calls back handler', () => {
    const back = vi.fn();
    render(<List back={back} />);
    expect(key({ keyCode: 461 }).defaultPrevented).toBe(true);
    expect(back).toHaveBeenCalledTimes(1);
  });
  it('mouseenter focuses, click is OK', () => {
    const ok = vi.fn();
    const { getByTestId } = render(<List ok={ok} />);
    fireEvent.mouseEnter(getByTestId('b'));
    expect(getByTestId('b').className).toBe('focused');
    vi.useFakeTimers();
    fireEvent.click(getByTestId('b'));
    act(() => { vi.advanceTimersByTime(90); });
    expect(ok).toHaveBeenCalledTimes(1);
  });

  // Task 19: a leaving screen turns inactive while it plays its exit; on webOS 5 re-rendering
  // every History row for that (or for each arrow press) took most of a second.
  it('a focus move or an active change re-renders only the items whose focus flips', () => {
    const renders: { [id: string]: number } = {};
    function Counted({ id, top }: { id: string; top: number }) {
      const { ref, focused } = useFocusable(id, { autoFocus: id === 'r0' });
      renders[id] = (renders[id] || 0) + 1;
      return <button data-testid={id} class={focused ? 'focused' : ''} ref={(el: HTMLButtonElement | null) => { if (el) stubRect(el, top); (ref as any).current = el; }} />;
    }
    const ids = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'];
    const kids = ids.map((id, i) => <Counted key={id} id={id} top={i * 100} />); // unchanged children, as in a screen
    const ui = (active: boolean) => <FocusProvider active={active}>{kids}</FocusProvider>;
    const r = render(ui(true));
    expect(r.getByTestId('r0').className).toBe('focused');
    const before = { ...renders };
    key({ keyCode: 40 });
    expect(r.getByTestId('r1').className).toBe('focused');
    const moved = ids.filter((id) => renders[id] !== before[id]);
    expect(moved).toEqual(['r0', 'r1']);
    const before2 = { ...renders };
    r.rerender(ui(false));
    expect(r.getByTestId('r1').className).toBe('');
    expect(ids.filter((id) => renders[id] !== before2[id])).toEqual(['r1']);
  });

  describe('OK press (anticipation)', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

    it('adds .pressed at once, runs the action after 90 ms, then drops .pressed', () => {
      const ok = vi.fn();
      const { getByTestId } = render(<List ok={ok} />);
      key({ keyCode: 13 });
      expect(getByTestId('a').classList.contains('pressed')).toBe(true);
      tick(89);
      expect(ok).not.toHaveBeenCalled();
      tick(1);
      expect(ok).toHaveBeenCalledTimes(1);
      expect(getByTestId('a').classList.contains('pressed')).toBe(false);
    });

    it('a pointer click squashes the same way', () => {
      const ok = vi.fn();
      const { getByTestId } = render(<List ok={ok} />);
      fireEvent.click(getByTestId('b'));
      expect(getByTestId('b').classList.contains('pressed')).toBe(true);
      expect(ok).not.toHaveBeenCalled();
      tick(90);
      expect(ok).toHaveBeenCalledTimes(1);
    });

    it('a second OK during the squash is swallowed (an action never runs twice by accident)', () => {
      const ok = vi.fn();
      render(<List ok={ok} />);
      key({ keyCode: 13 });
      tick(30);
      expect(key({ keyCode: 13 }).defaultPrevented).toBe(true);
      tick(90);
      expect(ok).toHaveBeenCalledTimes(1);
      key({ keyCode: 13 }); // after the squash, OK works again
      tick(90);
      expect(ok).toHaveBeenCalledTimes(2);
    });

    it('no action if the screen stops being active during the squash', () => {
      const ok = vi.fn();
      const r = render(<List ok={ok} />);
      key({ keyCode: 13 });
      r.rerender(<List ok={ok} active={false} />);
      tick(90);
      expect(ok).not.toHaveBeenCalled();
    });

    it('nothing to run: no squash and the key is left alone', () => {
      const { getByTestId } = render(<List />);
      key({ keyCode: 40 });
      key({ keyCode: 40 }); // c has no onOk
      expect(key({ keyCode: 13 }).defaultPrevented).toBe(false);
      expect(getByTestId('c').classList.contains('pressed')).toBe(false);
    });

    it('reduced motion (legacy build): the squash lasts 54 ms', () => {
      vi.stubGlobal('__FLAVOR__', 'legacy');
      const ok = vi.fn();
      render(<List ok={ok} />);
      key({ keyCode: 13 });
      tick(53);
      expect(ok).not.toHaveBeenCalled();
      tick(1);
      expect(ok).toHaveBeenCalledTimes(1);
    });

    it('an immediate item (a text field opening the keyboard) runs at once', () => {
      const ok = vi.fn();
      function Now() {
        const { ref } = useFocusable('now', { onOk: ok, autoFocus: true, immediate: true });
        return <button data-testid="now" ref={(el: HTMLButtonElement | null) => { (ref as any).current = el; }} />;
      }
      const { getByTestId } = render(<FocusProvider><Now /></FocusProvider>);
      key({ keyCode: 13 });
      expect(ok).toHaveBeenCalledTimes(1);
      expect(getByTestId('now').classList.contains('pressed')).toBe(false);
    });
  });
  it('inactive provider ignores keys', () => {
    const back = vi.fn();
    const { getByTestId } = render(<List active={false} back={back} />);
    key({ keyCode: 40 });
    key({ keyCode: 461 });
    expect(back).not.toHaveBeenCalled();
    expect(getByTestId('a').className).toBe('');
  });
  // Task 19b. A screen that has just turned inactive (Back popped it; it is now leaving) still has
  // its keydown listener until its effect cleanup runs, which Preact defers to after the next paint.
  // A second Back in that window must not pop again. This test renders with Preact's own render()
  // (no act()), so nothing flushes effects: the inactive re-render is synchronous, the old listener
  // is provably still attached (the 'still listening' check), and the key is sent straight after.
  it('a provider that has just turned inactive ignores keys even before its effects are cleaned up', () => {
    const onBack = vi.fn();
    const ok = vi.fn();
    const box = document.createElement('div');
    document.body.appendChild(box);
    const tree = (active: boolean) => (
      <FocusProvider active={active} onBack={onBack}>
        <Item id="a" top={0} autoFocus onOk={ok} />
        <Item id="b" top={100} />
      </FocusProvider>
    );
    try {
      act(() => { preactRender(tree(true), box); });
      // Still listening: a Back now reaches onBack.
      const send = (keyCode: number) => {
        const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
        Object.defineProperty(e, 'keyCode', { value: keyCode });
        document.dispatchEvent(e);
        return e;
      };
      send(461);
      expect(onBack).toHaveBeenCalledTimes(1);
      // Turn inactive synchronously; the listener added while active has not been removed yet.
      preactRender(tree(false), box);
      const b = send(461);
      const down = send(40);
      expect(onBack).toHaveBeenCalledTimes(1);
      expect(b.defaultPrevented).toBe(false);
      expect(down.defaultPrevented).toBe(false);
    } finally {
      act(() => { preactRender(null, box); });
      box.remove();
    }
  });
  it('focus recovers when the focused item unmounts', () => {
    function Dyn({ show }: { show: boolean }) {
      return (
        <FocusProvider>
          <Item id="a" top={0} autoFocus />
          {show && <Item id="b" top={100} />}
        </FocusProvider>
      );
    }
    const { getByTestId, rerender } = render(<Dyn show />);
    key({ keyCode: 40 });
    expect(getByTestId('b').className).toBe('focused');
    rerender(<Dyn show={false} />);
    expect(getByTestId('a').className).toBe('focused');
  });
  it('latest back handler wins; false return leaves it unhandled', () => {
    const first = vi.fn();
    const second = vi.fn(() => false);
    render(
      <FocusProvider>
        <Back cb={first} />
        <Back cb={second} />
      </FocusProvider>,
    );
    expect(key({ keyCode: 461 }).defaultPrevented).toBe(false);
    expect(second).toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });

  describe('text inputs', () => {
    function Input({ ok }: { ok: () => void }) {
      const { ref, focused } = useFocusable('field', { onOk: ok, autoFocus: true });
      return <input data-testid="field" class={focused ? 'focused' : ''} ref={(el: HTMLInputElement | null) => { if (el) stubRect(el, 0); (ref as any).current = el; }} />;
    }
    function Field({ ok, back }: { ok: () => void; back: () => void }) {
      return (
        <FocusProvider>
          <Input ok={ok} />
          <Item id="next" top={100} />
          <Back cb={back} />
        </FocusProvider>
      );
    }
    const setup = () => {
      const ok = vi.fn();
      const back = vi.fn();
      const r = render(<Field ok={ok} back={back} />);
      return { ok, back, input: r.getByTestId('field'), next: r.getByTestId('next') };
    };

    it('leaves Left/Right/Backspace/Enter to the field', () => {
      const { ok, back, input } = setup();
      for (const o of [{ key: 'ArrowLeft', keyCode: 37 }, { key: 'ArrowRight', keyCode: 39 }, { key: 'Backspace', keyCode: 8 }, { key: 'Enter', keyCode: 13 }]) {
        expect(key(o, input).defaultPrevented).toBe(false);
      }
      expect(ok).not.toHaveBeenCalled();
      expect(back).not.toHaveBeenCalled();
      expect(input.className).toBe('focused');
    });
    it('ArrowDown still moves focus', () => {
      const { input, next } = setup();
      expect(key({ key: 'ArrowDown', keyCode: 40 }, input).defaultPrevented).toBe(true);
      expect(next.className).toBe('focused');
    });
    it('keyCode 461 and Escape still mean Back', () => {
      const { back, input } = setup();
      key({ keyCode: 461 }, input);
      key({ key: 'Escape', keyCode: 27 }, input);
      expect(back).toHaveBeenCalledTimes(2);
    });
    it('ignores IME composition events', () => {
      const { ok, back, input, next } = setup();
      expect(key({ key: 'Process', keyCode: 229 }, input).defaultPrevented).toBe(false);
      expect(key({ key: 'ArrowDown', keyCode: 40, isComposing: true }, input).defaultPrevented).toBe(false);
      expect(key({ key: 'Enter', keyCode: 13, isComposing: true }, input).defaultPrevented).toBe(false);
      expect(ok).not.toHaveBeenCalled();
      expect(back).not.toHaveBeenCalled();
      expect(next.className).toBe('');
    });
  });
});
