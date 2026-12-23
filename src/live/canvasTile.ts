/** The part of ImageCapture (Chromium 59+) that a canvas tile needs; not in TypeScript's DOM lib. */
interface FrameGrabber {
  grabFrame(): Promise<ImageBitmap>;
}
declare const ImageCapture: { new (track: MediaStreamTrack): FrameGrabber } | undefined;

const RETRY_MS = 100;

/**
 * Draws a live video track into a <canvas>, frame by frame, without a <video> element. Used by
 * multi-view on a modern TV whose probe found it plays only one <video> at a time (a few fps).
 * Not used on the legacy build: on webOS 5 drawing these frames leaked renderer memory on every
 * visit and restarted the app (Task 17b), so its other tiles are still pictures instead.
 */
export class CanvasTile {
  framesDrawn = 0;

  private track: MediaStreamTrack;
  private canvas: HTMLCanvasElement;
  private width: number;
  private height: number;
  private running = false;
  private done: Promise<void> = Promise.resolve();

  constructor(track: MediaStreamTrack, canvas: HTMLCanvasElement, options: { width?: number; height?: number } = {}) {
    this.track = track;
    this.canvas = canvas;
    this.width = options.width || 960;
    this.height = options.height || 540;
  }

  start(): void {
    if (this.running || typeof ImageCapture !== 'function') return;
    const ctx = this.canvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    this.running = true;
    this.canvas.width = this.width;
    this.canvas.height = this.height;
    this.done = this.loop(new ImageCapture(this.track), ctx);
  }

  /** Resolves once no grab is in flight any more (the track is then free for a <video>). */
  stop(): Promise<void> {
    this.running = false;
    return this.done;
  }

  private async loop(capture: FrameGrabber, ctx: CanvasRenderingContext2D): Promise<void> {
    while (this.running && this.track.readyState === 'live') {
      let bitmap: ImageBitmap;
      try {
        bitmap = await capture.grabFrame();
      } catch (e) {
        await new Promise<void>((r) => setTimeout(r, RETRY_MS));
        continue;
      }
      let drawFailed = false;
      try {
        if (this.running) {
          ctx.drawImage(bitmap, 0, 0, this.width, this.height);
          this.framesDrawn++;
        }
      } catch (e) {
        drawFailed = true;
      } finally {
        if (bitmap && typeof bitmap.close === 'function') bitmap.close();
      }
      // A failed draw is handled like a failed grab: wait a little and keep going.
      if (drawFailed) await new Promise<void>((r) => setTimeout(r, RETRY_MS));
    }
  }
}
