/**
 * Luna calls from the page, through webOS's PalmServiceBridge (both webOS 5 and webOS 22+ web apps
 * have it). Used for the app's own bundled services (Hue, alerts).
 */

/** Sends one request to `method` of a bound service; `onReply` gets every answer. Returns a cancel function. */
export type LunaCall = (method: string, params: object, onReply: (r: any) => void) => () => void;

/** Bridges in flight: the platform drops the callback if its bridge object is collected. */
const inFlight: unknown[] = [];

/** Whether this page can make Luna calls at all (false in a desktop browser and in tests). */
export function hasLuna(): boolean {
  return typeof (window as any).PalmServiceBridge === 'function';
}

/**
 * One request to a full `luna://…` uri. With `subscribe: true` in `params`, `onReply` gets every
 * answer until the returned function cancels it. Off the TV it answers NO_LUNA (asynchronously).
 */
export function lunaCall(uri: string, params: object, onReply: (r: any) => void): () => void {
  const PSB = (window as any).PalmServiceBridge;
  if (typeof PSB !== 'function') {
    setTimeout(() => onReply({ returnValue: false, errorCode: 'NO_LUNA', errorText: 'not running on a TV' }), 0);
    return () => {};
  }
  const b = new PSB();
  inFlight.push(b);
  const release = () => {
    const i = inFlight.indexOf(b);
    if (i >= 0) inFlight.splice(i, 1);
  };
  const subscribed = !!(params as any).subscribe;
  b.onservicecallback = (msg: string) => {
    let r: any;
    try {
      r = JSON.parse(msg);
    } catch (e) {
      r = { returnValue: false, errorCode: 'BAD_REPLY' };
    }
    if (!subscribed) release();
    onReply(r);
  };
  b.call(uri, JSON.stringify(params));
  return () => {
    release();
    try {
      b.cancel();
    } catch (e) {
      // already finished
    }
  };
}

/** A LunaCall bound to one service, e.g. serviceCall('luna://com.family.ringtv.hue/'). */
export function serviceCall(base: string): LunaCall {
  return (method, params, onReply) => lunaCall(base + method, params, onReply);
}

/**
 * One answer from `method`, or a TIMEOUT answer ({ returnValue: false, errorCode: 'TIMEOUT' }) after
 * `timeoutMs`. Never rejects: the caller reads returnValue.
 */
export function lunaOnce(call: LunaCall, method: string, params: object, timeoutMs: number): Promise<any> {
  return new Promise((resolve) => {
    let done = false;
    let cancel: () => void = () => {};
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cancel();
      resolve({ returnValue: false, errorCode: 'TIMEOUT', errorText: 'the service did not answer' });
    }, timeoutMs);
    cancel = call(method, params, (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r || { returnValue: false, errorCode: 'BAD_REPLY' });
    });
  });
}
