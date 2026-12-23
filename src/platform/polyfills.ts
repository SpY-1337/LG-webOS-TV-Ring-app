/**
 * Runtime polyfills for Chromium 68 (webOS 5). esbuild lowers syntax only, so APIs that newer
 * libraries call must be provided here. Imported first by main.tsx, before Preact runs.
 */

/**
 * Preact 11 schedules every re-render with queueMicrotask. Chromium 68 (webOS 5) lacks it, and
 * webOS 23's native one (Chromium 94) drops a callback queued while the app is in the background:
 * it never runs, not even once the app is shown again (Promise reactions do run; measured on the
 * TV). A state change in the background (say, a luna reply) then left Preact's render queue
 * waiting forever, so after Home and a relaunch the screens never re-rendered and ignored every
 * key and click. So this Promise-based one always replaces the native one.
 */
window.queueMicrotask = function queueMicrotask(cb: VoidFunction): void {
  Promise.resolve()
    .then(cb)
    .catch((e) =>
      setTimeout(() => {
        throw e;
      }, 0),
    );
};

export {};
