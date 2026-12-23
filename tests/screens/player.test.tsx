// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { Player, seekTarget, formatClock, MSG_STILL_LOADING, PLAYER_HINT, MSG_PLAY_ERROR } from '../../src/screens/Player';
import { rememberEvents, AI_LABEL } from '../../src/screens/eventInfo';
import { RingHttpError } from '../../src/ring/types';
import type { RingEvent } from '../../src/ring/types';
import { DESCRIPTION_MAX } from '../../src/ring/events';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Router } from '../../src/ui/router';
import { afterExit, afterPress } from '../motionHelpers';

afterEach(cleanup);
beforeEach(() => {
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
  (HTMLMediaElement.prototype as any).load = vi.fn();
});

describe('seekTarget / formatClock', () => {
  it('clamps to [0, duration]', () => {
    expect(seekTarget(5, -10, 60)).toBe(0);
    expect(seekTarget(55, 10, 60)).toBe(60);
    expect(seekTarget(30, 10, 60)).toBe(40);
    expect(seekTarget(30, 10, NaN)).toBe(40);
  });
  it('formats', () => {
    expect(formatClock(65)).toBe('1:05');
    expect(formatClock(3725)).toBe('1:02:05');
    expect(formatClock(NaN)).toBe('0:00');
  });
});

function setup(url: string | null | Error, active = true, over: Partial<RingEvent> = {}) {
  rememberEvents([{ id: 'ev9', cameraId: 1, cameraName: 'Front door', kind: 'ding', person: false, createdAt: new Date(2026, 9, 23, 14, 5), hasRecording: true, ...over }]);
  const request = vi.fn(async () => {
    if (url instanceof Error) throw url;
    if (url === null) throw new RingHttpError(404, null);
    return { url };
  });
  const ctx = { client: { request }, cameras: [], locations: [], snapshots: {} } as unknown as AppContextValue;
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack initial={{ name: 'player', eventId: 'ev9' }} render={(route, a) => <Player active={a && active} eventId={(route as any).eventId} />} />
    </AppContext.Provider>,
  );
  return { r, request };
}
const flush = async () => { await act(async () => { await new Promise((res) => setTimeout(res, 0)); }); };
const key = async (code: number) => { await act(async () => { fireEvent.keyDown(document, { keyCode: code }); }); };

function video(r: ReturnType<typeof render>) {
  const v = r.container.querySelector('video') as HTMLVideoElement;
  let t = 30;
  Object.defineProperty(v, 'duration', { configurable: true, get: () => 60 });
  Object.defineProperty(v, 'currentTime', { configurable: true, get: () => t, set: (x) => { t = x; } });
  Object.defineProperty(v, 'paused', { configurable: true, get: () => false });
  // fully loaded unless a test says otherwise
  Object.defineProperty(v, 'buffered', { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 60 }) });
  return { v, time: () => t };
}

describe('Player', () => {
  it('shows the header and plays the url', async () => {
    const { r } = setup('https://x/v.mp4');
    await flush();
    expect(r.container.textContent).toContain('Front door');
    expect(r.container.textContent).toContain('Doorbell');
    expect(r.container.querySelector('video')!.getAttribute('src')).toBe('https://x/v.mp4');
  });

  it('seeks 10 s with arrows and rewind/forward, clamped', async () => {
    const { r } = setup('https://x/v.mp4');
    await flush();
    const { time } = video(r);
    await key(39); expect(time()).toBe(40);
    await key(417); expect(time()).toBe(50);
    await key(39); expect(time()).toBe(60);
    await key(39); expect(time()).toBe(60);
    await key(37); expect(time()).toBe(50);
    await key(412); expect(time()).toBe(40);
    for (let i = 0; i < 5; i++) await key(37);
    expect(time()).toBe(0);
  });

  it('OK, Play, Pause and PlayPause toggle', async () => {
    const { r } = setup('https://x/v.mp4');
    await flush();
    video(r); // reports playing
    const play = (HTMLMediaElement.prototype as any).play as ReturnType<typeof vi.fn>;
    const pause = (HTMLMediaElement.prototype as any).pause as ReturnType<typeof vi.fn>;
    play.mockClear();
    await key(13); expect(pause).toHaveBeenCalledTimes(1);
    await key(10252); expect(pause).toHaveBeenCalledTimes(2);
    await key(19); expect(pause).toHaveBeenCalledTimes(3);
    await key(415); expect(play).toHaveBeenCalledTimes(1);
  });

  it('shows elapsed / total', async () => {
    const { r } = setup('https://x/v.mp4');
    await flush();
    const { v } = video(r);
    await act(async () => { fireEvent(v, new Event('timeupdate')); });
    expect(r.container.textContent).toContain('0:30 / 1:00');
    // Re-rendering must not detach the source (a per-render ref callback once did).
    expect(r.container.querySelector('video')!.getAttribute('src')).toBe('https://x/v.mp4');
    expect(((HTMLMediaElement.prototype as any).load as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('null url shows the message and no video', async () => {
    const { r } = setup(null);
    await flush();
    expect(r.container.textContent).toContain('No recording available for this event.');
    expect(r.container.querySelector('video')).toBeNull();
  });

  it('other failures show a message', async () => {
    const { r } = setup(new Error('offline'));
    await flush();
    expect(r.container.textContent).toContain('Could not load the recording.');
  });

  it('has no video while inactive', async () => {
    const { r } = setup('https://x/v.mp4', false);
    await flush();
    expect(r.container.querySelector('video')).toBeNull();
  });
});

// Measured on both TVs (webOS 5 and webOS 23): setting currentTime while the TV is still
// downloading the recording freezes the picture for good (seeking never ends). Once the whole file
// is buffered, seeks work. So the player skips only when the recording has fully loaded.
for (const flavor of ['legacy', 'modern']) {
  describe('Player while the recording loads (' + flavor + ' build)', () => {
    beforeEach(() => { (globalThis as any).__FLAVOR__ = flavor; });
    afterEach(() => { delete (globalThis as any).__FLAVOR__; });

    function buffer(v: HTMLVideoElement, end: number) {
      Object.defineProperty(v, 'buffered', { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => end }) });
    }

    const loadingLine = (r: ReturnType<typeof render>) => r.container.querySelector('.player-loading');

    it('does not seek while the recording is still loading; the hint stays and "Still loading…" appears', async () => {
      const { r } = setup('https://x/v.mp4');
      await flush();
      const { v, time } = video(r);
      buffer(v, 45);
      expect(r.container.textContent).toContain(PLAYER_HINT);
      expect(loadingLine(r)).toBeNull();
      await key(39); expect(time()).toBe(30);
      await key(37); expect(time()).toBe(30);
      await key(417); expect(time()).toBe(30);
      expect(r.container.textContent).toContain(PLAYER_HINT);
      expect(loadingLine(r)!.textContent).toBe(MSG_STILL_LOADING);
    });

    it('a progress event alone does not show "Still loading…"; only a refused skip does', async () => {
      const { r } = setup('https://x/v.mp4');
      await flush();
      const { v } = video(r);
      buffer(v, 45);
      await act(async () => { fireEvent(v, new Event('progress')); });
      expect(loadingLine(r)).toBeNull();
      expect(r.container.textContent).toContain(PLAYER_HINT);
    });

    it('seeks once the whole recording is buffered, and "Still loading…" goes while the hint stays', async () => {
      const { r } = setup('https://x/v.mp4');
      await flush();
      const { v, time } = video(r);
      buffer(v, 45);
      await key(39); expect(time()).toBe(30);
      expect(loadingLine(r)).not.toBeNull();
      buffer(v, 60);
      await act(async () => { fireEvent(v, new Event('progress')); });
      expect(loadingLine(r)).toBeNull();
      expect(r.container.textContent).not.toContain(MSG_STILL_LOADING);
      expect(r.container.textContent).toContain(PLAYER_HINT);
      await key(39); expect(time()).toBe(40);
      await key(37); expect(time()).toBe(30);
      expect(loadingLine(r)).toBeNull();
    });
  });
}

// Final review, finding 6: a recording the TV cannot play says so (with Back), and since Ring's
// recording links are signed and expire, the Player asks for a fresh one each time it is back on
// top (after the doorbell pop-up or Home).
// Ring's AI description under the sub-title: the same label, the full (bounded) text. Synthetic text only.
describe('Player: Ring AI description', () => {
  it('shows the label and the full bounded text under the sub-title', async () => {
    const long = Array.from({ length: DESCRIPTION_MAX - 1 }, (_, i) => (i % 10 === 9 ? ' ' : 'w')).join('') + '…';
    const { r } = setup('https://x/v.mp4', true, { description: long });
    await flush();
    const desc = r.container.querySelector('.player-desc')!;
    expect(desc).not.toBeNull();
    expect(desc.querySelector('.player-ai')!.textContent).toBe(AI_LABEL);
    expect(desc.querySelector('.player-desc-text')!.textContent).toBe(long);
    // Under the sub-title: after the head that holds it.
    const head = r.container.querySelector('.player-head')!;
    expect(head.querySelector('.player-sub')).not.toBeNull();
    expect(head.nextElementSibling).toBe(desc);
  });

  it('shows markup as the literal characters', async () => {
    const { r } = setup('https://x/v.mp4', true, { description: '<b>x</b>' });
    await flush();
    const text = r.container.querySelector('.player-desc-text')!;
    expect(text.textContent).toBe('<b>x</b>');
    expect(text.querySelector('b')).toBeNull();
  });

  for (const none of [undefined, null, '']) {
    it('shows nothing without a description (' + JSON.stringify(none) + ')', async () => {
      const { r } = setup('https://x/v.mp4', true, { description: none as string | null | undefined });
      await flush();
      expect(r.container.querySelector('.player-desc')).toBeNull();
      expect(r.container.textContent).not.toContain(AI_LABEL);
      expect(r.container.textContent).not.toMatch(/null|undefined/);
    });
  }

  it('is capped at 3 lines without line-clamp (app.css)', () => {
    const el = document.createElement('style');
    el.textContent = readFileSync('src/ui/app.css', 'utf8');
    document.head.appendChild(el);
    try {
      const find = (sel: string): CSSStyleDeclaration => {
        let found: CSSStyleDeclaration | null = null;
        for (const r of Array.prototype.slice.call((el.sheet as CSSStyleSheet).cssRules) as CSSStyleRule[]) {
          if (r.selectorText === sel) found = r.style;
        }
        if (!found) throw new Error('no rule for ' + sel);
        return found;
      };
      const d = find('.player-desc');
      expect(d.getPropertyValue('overflow')).toBe('hidden');
      expect(parseFloat(d.getPropertyValue('max-height'))).toBe(3 * parseFloat(d.getPropertyValue('line-height')));
      expect(parseInt(d.getPropertyValue('font-size'), 10)).toBeGreaterThanOrEqual(28);
      expect(find('.player-ai').getPropertyValue('color')).toBe('var(--accent)');
    } finally {
      el.remove();
    }
  });
});

describe('Player errors and fresh links', () => {
  function setup2() {
    rememberEvents([{ id: 'ev9', cameraId: 1, cameraName: 'Front door', kind: 'ding', person: false, createdAt: new Date(2026, 9, 23, 14, 5), hasRecording: true }]);
    let n = 0;
    const request = vi.fn(async () => ({ url: 'https://x/v' + ++n + '.mp4' }));
    const ctx = { client: { request }, cameras: [], locations: [], snapshots: {} } as unknown as AppContextValue;
    let router!: Router;
    const Grab = () => { router = useRouter(); return null; };
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack
          initial={{ name: 'history' }}
          render={(route, a) => (route.name === 'player' ? <Player active={a} eventId={route.eventId} /> : <div data-testid="history" />)}
        >
          <Grab />
        </ScreenStack>
      </AppContext.Provider>,
    );
    return { r, request, router: () => router };
  }

  it('a recording that cannot be played says so, and Back returns to the list', async () => {
    const { r, router } = setup2();
    act(() => router().push({ name: 'player', eventId: 'ev9' }));
    await flush();
    const v = r.container.querySelector('video') as HTMLVideoElement;
    await act(async () => { fireEvent(v, new Event('error')); });
    expect(r.container.textContent).toContain(MSG_PLAY_ERROR);
    expect(r.container.querySelector('video')).toBeNull();
    const back = r.container.querySelector('#player-back') as HTMLElement;
    expect(back.textContent).toBe('Back');
    expect(back.classList.contains('focused')).toBe(true);
    await key(13);
    await afterPress();
    await afterExit();
    expect(r.container.querySelector('.player')).toBeNull();
  });

  it('asks Ring for a fresh recording link each time the screen is back on top', async () => {
    const { r, request, router } = setup2();
    act(() => router().push({ name: 'player', eventId: 'ev9' }));
    await flush();
    expect(r.container.querySelector('video')!.getAttribute('src')).toBe('https://x/v1.mp4');
    act(() => router().push({ name: 'doorbell', cameraId: 1 }));
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    act(() => router().pop());
    await flush();
    expect(request).toHaveBeenCalledTimes(2);
    expect(r.container.querySelector('.player video')!.getAttribute('src')).toBe('https://x/v2.mp4');
  });
});

