// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach } from 'vitest';
import { MultiViewChoice } from '../../src/screens/MultiViewChoice';
import { ShuffleSetup } from '../../src/screens/ShuffleSetup';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import { loadShufflePrefs, SHUFFLE_PREFS_KEY } from '../../src/live/shuffle';
import { afterExit, afterPress } from '../motionHelpers';

afterEach(() => { cleanup(); localStorage.clear(); });
beforeEach(() => { localStorage.clear(); });

// The tick is an icon-font glyph (private use area) inside the button.
const label = (e: Element) => (e.textContent || '').replace(/[-]/g, '').trim();

// jsdom has no layout: give every button a rect from where the screen lays it out, so the real
// spatial navigation runs.
function layout(root: Element) {
  const place = (el: Element, left: number, top: number) => {
    (el as HTMLElement).getBoundingClientRect = () =>
      ({ left, top, width: 200, height: 60, right: left + 200, bottom: top + 60, x: left, y: top, toJSON() { return {}; } }) as DOMRect;
  };
  root.querySelectorAll('.choice-opt').forEach((el, i) => place(el, 100 + i * 400, 100));
  const rows = root.querySelectorAll('.set-opts');
  rows.forEach((row, ri) => row.querySelectorAll('.set-opt').forEach((el, i) => place(el, 100 + i * 300, 100 + ri * 100)));
  const start = root.querySelector('#shuffle-start');
  if (start) place(start, 100, 100 + rows.length * 100);
}

function setup() {
  let router!: Router;
  const Grab = () => { router = useRouter(); return null; };
  const r = render(
    <ScreenStack
      initial={{ name: 'dashboard' }}
      render={(route: Route, active: boolean) => {
        if (route.name === 'multiviewChoice') return <MultiViewChoice active={active} />;
        if (route.name === 'shuffleSetup') return <ShuffleSetup active={active} />;
        return <div class="stub">{route.name}</div>;
      }}
    >
      <Grab />
    </ScreenStack>,
  );
  act(() => router.push({ name: 'multiviewChoice' }));
  const key = (code: number) => act(() => { fireEvent.keyDown(document, { keyCode: code }); });
  const stack = () =>
    Array.from(r.container.querySelectorAll('[data-route]:not(.screen-exit)')).map((e) => e.getAttribute('data-route'));
  const relayout = () => layout(r.container);
  relayout();
  const focused = () => r.container.querySelector('.focused') as HTMLElement | null;
  const text = () => label(focused()!);
  return { r, key, stack, relayout, focused, text };
}

describe('MultiViewChoice', () => {
  it('shows the exact title, options and hints', () => {
    const { r } = setup();
    expect(r.container.querySelector('.choice-title')!.textContent).toBe('How do you want to watch?');
    expect(Array.from(r.container.querySelectorAll('.choice-name')).map((e) => e.textContent)).toEqual(['Choose cameras', 'Shuffle']);
    expect(Array.from(r.container.querySelectorAll('.choice-hint')).map((e) => e.textContent)).toEqual([
      'The same cameras every time',
      'Goes through all your cameras by itself',
    ]);
  });

  it('Choose cameras replaces the question with Multi-view; Back then lands on the Dashboard', async () => {
    const { key, stack } = setup();
    expect(stack()).toEqual(['dashboard', 'multiviewChoice']);
    key(13); // Choose cameras has the focus
    await afterPress();
    expect(stack()).toEqual(['dashboard', 'multiview']);
    key(461);
    await afterExit();
    expect(stack()).toEqual(['dashboard']);
  });

  it('Shuffle pushes the setup; Back returns to the question, and Back again to the Dashboard', async () => {
    const { key, stack, relayout } = setup();
    key(39);
    key(13);
    await afterPress();
    expect(stack()).toEqual(['dashboard', 'multiviewChoice', 'shuffleSetup']);
    relayout();
    key(461);
    await afterExit();
    expect(stack()).toEqual(['dashboard', 'multiviewChoice']);
    key(461);
    await afterExit();
    expect(stack()).toEqual(['dashboard']);
  });
});

describe('ShuffleSetup', () => {
  const toSetup = async (s: ReturnType<typeof setup>) => {
    s.key(39);
    s.key(13);
    await afterPress();
    s.relayout();
  };
  const ticked = (r: ReturnType<typeof render>): string[] =>
    Array.from(r.container.querySelectorAll('[data-route="shuffleSetup"] .set-opt-on')).map((e) => label(e as Element));

  it('shows the exact labels and values', async () => {
    const s = setup();
    await toSetup(s);
    const c = s.r.container;
    expect(c.querySelector('.set-title')!.textContent).toBe('Shuffle');
    expect(Array.from(c.querySelectorAll('.set-head')).map((e) => e.textContent)).toEqual(['Layout', 'Change every']);
    expect(Array.from(c.querySelectorAll('.set-opt')).map(label)).toEqual([
      'One camera', 'Four squares', 'One big, three small', '30 seconds', '1 minute', '2 minutes', '5 minutes',
    ]);
    expect(c.querySelector('#shuffle-start')!.textContent).toBe('Start');
  });

  it('ticks the default choices and focuses Start', async () => {
    const s = setup();
    await toSetup(s);
    expect(ticked(s.r)).toEqual(['Four squares', '1 minute']);
    expect(s.focused()!.id).toBe('shuffle-start');
  });

  it('pre-selects remembered prefs', async () => {
    localStorage.setItem(SHUFFLE_PREFS_KEY, JSON.stringify({ layout: 'bigSmall', everyMs: 300000 }));
    const s = setup();
    await toSetup(s);
    expect(ticked(s.r)).toEqual(['One big, three small', '5 minutes']);
  });

  it('selecting One camera then 2 minutes saves at once', async () => {
    const s = setup();
    await toSetup(s);
    s.key(38); // Start -> timing row (30 seconds, nearest the left edge)
    s.key(38); // -> layout row
    expect(s.text()).toBe('One camera');
    s.key(13);
    await afterPress();
    expect(loadShufflePrefs()).toEqual({ layout: 'one', everyMs: 60000 });
    s.key(40);
    expect(s.text()).toBe('30 seconds');
    s.key(39);
    s.key(39);
    expect(s.text()).toBe('2 minutes');
    s.key(13);
    await afterPress();
    expect(loadShufflePrefs()).toEqual({ layout: 'one', everyMs: 120000 });
    expect(ticked(s.r)).toEqual(['One camera', '2 minutes']);
  });

  it('Start leaves the stack as dashboard, shuffle', async () => {
    const s = setup();
    await toSetup(s);
    s.key(13); // Start
    await afterPress();
    await afterExit();
    expect(s.stack()).toEqual(['dashboard', 'shuffle']);
    expect(s.r.container.querySelectorAll('[data-route]').length).toBe(2); // nothing left mounted
    s.key(461);
    await afterExit();
    expect(s.stack()).toEqual(['dashboard']);
  });

  it('Back from setup goes to the question', async () => {
    const s = setup();
    await toSetup(s);
    s.key(461);
    await afterExit();
    expect(s.stack()).toEqual(['dashboard', 'multiviewChoice']);
  });
});
