import { afterEach, beforeEach, vi } from 'vitest';
import { CanvasTile } from '../../src/live/canvasTile';

interface Pending { resolve: (b: any) => void; reject: (e: unknown) => void }

let grabs: Pending[];
let captures: unknown[];

class FakeImageCapture {
  constructor(track: unknown) {
    captures.push(track);
  }
  grabFrame(): Promise<any> {
    return new Promise((resolve, reject) => grabs.push({ resolve, reject }));
  }
}

const bitmap = () => ({ close: vi.fn() });
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function fakeCanvas() {
  const ctx = { drawImage: vi.fn() };
  const canvas = { width: 0, height: 0, getContext: vi.fn(() => ctx) };
  return { canvas: canvas as unknown as HTMLCanvasElement, ctx };
}

const liveTrack = () => ({ kind: 'video', readyState: 'live' }) as unknown as MediaStreamTrack;

beforeEach(() => {
  grabs = [];
  captures = [];
  (globalThis as any).ImageCapture = FakeImageCapture;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  delete (globalThis as any).ImageCapture;
  vi.useRealTimers();
});

describe('CanvasTile', () => {
  it('draws each grabbed frame scaled to 960x540, closes it and counts it', async () => {
    const track = liveTrack();
    const { canvas, ctx } = fakeCanvas();
    const tile = new CanvasTile(track, canvas);
    tile.start();
    expect(canvas.width).toBe(960);
    expect(canvas.height).toBe(540);
    expect(captures).toEqual([track]);
    expect(grabs).toHaveLength(1);
    const b1 = bitmap();
    grabs[0].resolve(b1);
    await flush();
    expect(ctx.drawImage).toHaveBeenCalledWith(b1, 0, 0, 960, 540);
    expect(b1.close).toHaveBeenCalled();
    expect(tile.framesDrawn).toBe(1);
    expect(grabs).toHaveLength(2);
    grabs[1].resolve(bitmap());
    await flush();
    expect(tile.framesDrawn).toBe(2);
    tile.stop();
  });

  it('honours a custom size', async () => {
    const { canvas, ctx } = fakeCanvas();
    const tile = new CanvasTile(liveTrack(), canvas, { width: 480, height: 270 });
    tile.start();
    expect(canvas.width).toBe(480);
    const b = bitmap();
    grabs[0].resolve(b);
    await flush();
    expect(ctx.drawImage).toHaveBeenCalledWith(b, 0, 0, 480, 270);
    tile.stop();
  });

  it('waits 100 ms after a failed grab before trying again', async () => {
    const { canvas } = fakeCanvas();
    const tile = new CanvasTile(liveTrack(), canvas);
    tile.start();
    grabs[0].reject(new Error('InvalidStateError'));
    await flush();
    expect(grabs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(grabs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(grabs).toHaveLength(2);
    expect(tile.framesDrawn).toBe(0);
    tile.stop();
  });

  it('a drawImage error closes the frame, waits 100 ms and keeps drawing', async () => {
    const { canvas, ctx } = fakeCanvas();
    ctx.drawImage.mockImplementationOnce(() => { throw new Error('draw failed'); });
    const tile = new CanvasTile(liveTrack(), canvas);
    tile.start();
    const b1 = bitmap();
    grabs[0].resolve(b1);
    await flush();
    expect(b1.close).toHaveBeenCalled();
    expect(tile.framesDrawn).toBe(0);
    expect(grabs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100);
    await flush();
    expect(grabs).toHaveLength(2);
    grabs[1].resolve(bitmap());
    await flush();
    expect(tile.framesDrawn).toBe(1);
    let stopped = false;
    tile.stop().then(() => { stopped = true; });
    grabs[2].resolve(bitmap());
    await flush();
    expect(stopped).toBe(true);
  });

  it('stop() ends the loop; a frame that arrives afterwards is closed, not drawn', async () => {
    const { canvas, ctx } = fakeCanvas();
    const tile = new CanvasTile(liveTrack(), canvas);
    tile.start();
    tile.stop();
    const b = bitmap();
    grabs[0].resolve(b);
    await flush();
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(b.close).toHaveBeenCalled();
    expect(grabs).toHaveLength(1);
    expect(tile.framesDrawn).toBe(0);
  });

  it('stop() resolves only once the in-flight grab has settled', async () => {
    const { canvas } = fakeCanvas();
    const tile = new CanvasTile(liveTrack(), canvas);
    tile.start();
    let stopped = false;
    tile.stop().then(() => { stopped = true; });
    await flush();
    expect(stopped).toBe(false);
    grabs[0].resolve(bitmap());
    await flush();
    expect(stopped).toBe(true);
  });

  it('stops grabbing once the track has ended', async () => {
    const track = liveTrack();
    const { canvas } = fakeCanvas();
    const tile = new CanvasTile(track, canvas);
    tile.start();
    (track as any).readyState = 'ended';
    grabs[0].resolve(bitmap());
    await flush();
    expect(grabs).toHaveLength(1);
    tile.stop();
  });

  it('start() twice runs one loop', async () => {
    const { canvas } = fakeCanvas();
    const tile = new CanvasTile(liveTrack(), canvas);
    tile.start();
    tile.start();
    expect(grabs).toHaveLength(1);
    tile.stop();
  });

  it('does nothing when ImageCapture is missing', () => {
    delete (globalThis as any).ImageCapture;
    const { canvas } = fakeCanvas();
    const tile = new CanvasTile(liveTrack(), canvas);
    expect(() => tile.start()).not.toThrow();
    tile.stop();
    expect(tile.framesDrawn).toBe(0);
  });
});
