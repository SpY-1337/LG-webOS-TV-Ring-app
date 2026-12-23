/**
 * One shared 1 s timer for on-screen countdowns. Each subscriber re-renders only itself, so a grid
 * of badges costs one timer and no grid-wide re-render (webOS 5). Runs only while someone listens.
 */
let listeners: Array<() => void> = [];
let timer: ReturnType<typeof setInterval> | null = null;

export function onSecond(cb: () => void): () => void {
  listeners.push(cb);
  if (timer === null) {
    timer = setInterval(() => {
      listeners.slice().forEach((l) => {
        try {
          l();
        } catch (e) {
          // one listener's failure must not stop the others
        }
      });
    }, 1000);
  }
  return () => {
    listeners = listeners.filter((l) => l !== cb);
    if (!listeners.length && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** Tests: how many subscribers there are. */
export function tickerCount(): number {
  return listeners.length;
}
