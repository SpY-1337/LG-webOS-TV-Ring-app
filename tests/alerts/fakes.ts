// Fakes for the alerts service tests: Ring's token endpoint (as Node's https module), the disk (as
// Node's fs module) and webos-service.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { EventEmitter } from 'node:events';

declare const Buffer: any;

/** Loads a service module through Node's own require (CommonJS, exactly as on the TV). */
export const requireAlerts: (name: string) => any = (name) => createRequire(import.meta.url)('../../services/ringtv-alerts/' + name);

export interface SeenPost { options: any; body: any; respond(status: number, body?: unknown): void; fail(): void }

/**
 * A fake https module. Each request waits until the test answers it (`posts[i].respond`), unless
 * `auto` answers for it.
 */
export function fakeHttps(auto?: (body: any, n: number) => { status: number; body?: unknown } | null) {
  const posts: SeenPost[] = [];
  const mod = {
    posts,
    request(options: any, cb: (res: any) => void) {
      const req: any = new EventEmitter();
      let body = '';
      req.setTimeout = () => req;
      req.abort = () => {};
      req.end = (b: string) => {
        body = b || '';
        const seen: SeenPost = {
          options,
          body: JSON.parse(body),
          respond(status, resBody) {
            const res: any = new EventEmitter();
            res.statusCode = status;
            cb(res);
            if (resBody !== undefined) res.emit('data', Buffer.from(typeof resBody === 'string' ? resBody : JSON.stringify(resBody)));
            res.emit('end');
          },
          fail() { req.emit('error', new Error('socket hang up')); },
        };
        posts.push(seen);
        const a = auto && auto(seen.body, posts.length);
        if (a) setTimeout(() => seen.respond(a.status, a.body), 0);
      };
      return req;
    },
  };
  return mod;
}

/** A fake disk for store.js: files in a Map, every operation in `ops` (in order). */
export function fakeFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial));
  const open = new Map<number, { path: string; data: string; write: boolean }>();
  let fdSeq = 3;
  const ops: string[] = [];
  const fail: { write?: boolean; rename?: boolean; unlink?: boolean; read?: boolean } = {};
  const enoent = (p: string) => Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
  const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' });
  const fs = {
    readFileSync(p: string) {
      ops.push('read ' + p);
      if (fail.read) throw eio();
      if (!files.has(p)) throw enoent(p);
      return files.get(p);
    },
    openSync(p: string, flags: string, mode?: number) {
      ops.push('open ' + p + ' ' + (mode === undefined ? flags : mode.toString(8)));
      const write = flags === 'w';
      if (write && fail.write) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      const fd = fdSeq++;
      open.set(fd, { path: p, data: '', write });
      return fd;
    },
    writeSync(fd: number, data: string) { ops.push('write'); open.get(fd)!.data += data; },
    fsyncSync() { ops.push('fsync'); },
    closeSync(fd: number) { ops.push('close'); const f = open.get(fd)!; if (f.write) files.set(f.path, f.data); open.delete(fd); },
    renameSync(a: string, b: string) {
      ops.push('rename ' + a + ' -> ' + b);
      if (fail.rename) throw eio();
      files.set(b, files.get(a) as string);
      files.delete(a);
    },
    unlinkSync(p: string) {
      ops.push('unlink ' + p);
      if (fail.unlink) throw eio();
      if (!files.has(p)) throw enoent(p);
      files.delete(p);
    },
  };
  return { fs, files, ops, fail };
}

/**
 * webos-service stand-in: methods only, plus an activity manager that counts open activities.
 * `call(method, payload, extra)` calls one of its own methods (the test helper). The service's own
 * Luna calls (`call('luna://…', params, cb)`) reach a fake DB8 of its own (`db`), and any other
 * `luna://` target answers { returnValue: true } and is recorded in `luna`.
 */
export class FakeService {
  methods: Record<string, (m: any) => void> = {};
  cancels: Record<string, (m: any) => void> = {};
  active = 0;
  created: string[] = [];
  luna: Array<{ uri: string; params: any }> = [];
  private ownDb: ReturnType<typeof fakeDb8> | null = null;
  /** Activities this fake made (create), still open. */
  private open = new Set<unknown>();
  /** Every complete(activity, options): activities from elsewhere (an incoming $activity) too. */
  completed: Array<{ activity: any; options: any }> = [];
  private amSeq = 0;
  activityManager = {
    create: (id: string, cb: (a: unknown) => void) => {
      const a = { id, activityId: 'fake-' + ++this.amSeq };
      this.active++;
      this.created.push(id);
      this.open.add(a);
      cb(a);
    },
    // webos-service: complete(activity, [options], [cb]).
    complete: (a: unknown, options?: any, cb?: () => void) => {
      if (typeof options === 'function') { cb = options; options = {}; }
      this.completed.push({ activity: a, options: options || {} });
      if (this.open.delete(a)) this.active--;
      if (cb) cb();
    },
  };
  constructor(public name: string) {}
  get db() {
    if (!this.ownDb) this.ownDb = fakeDb8();
    return this.ownDb;
  }
  register(name: string, fn: (m: any) => void, cancel?: (m: any) => void) {
    this.methods[name] = fn;
    if (cancel) this.cancels[name] = cancel;
  }
  call(name: string, payload: any = {}, extra: any = {}): any {
    if (typeof name === 'string' && name.indexOf('luna://') === 0 && typeof extra === 'function') {
      const cb = extra as (m: any) => void;
      if (name.indexOf('luna://com.webos.service.db/') === 0) {
        this.db.call(name.slice('luna://com.webos.service.db/'.length), payload).then(
          (p) => cb({ payload: p }),
          (e) => cb({ payload: { returnValue: false, errorCode: e.errorCode, errorText: 'db: fake error' } }),
        );
      } else {
        this.luna.push({ uri: name, params: payload });
        // No doorbell bar app on this fake TV: the service's bar route stays off (barRoute.test.ts
        // covers it), and no test here opens a real loopback port.
        const answer = name.indexOf('/getAppLoadStatus') > 0 ? { returnValue: true, exist: false } : { returnValue: true };
        setTimeout(() => cb({ payload: answer }), 0);
      }
      return undefined;
    }
    return new Promise<any>((resolve) => {
      this.methods[name]({ payload, sender: 'com.family.ringtv', ...extra, respond: (r: any) => resolve(r) });
    });
  }
  /**
   * Opens a subscription to `name` as the page would: every answer goes to `onReply`. Returns
   * cancel(), which runs the method's cancel handler (as the bus does when the page closes).
   */
  subscribe(name: string, payload: any, onReply: (r: any) => void, extra: Record<string, unknown> = {}) {
    const m = { payload: { subscribe: true, ...payload }, sender: 'com.family.ringtv', isSubscription: true, uniqueToken: 'sub-' + Math.random().toString(36).slice(2), ...extra, respond: (r: any) => onReply(r) };
    this.methods[name](m);
    return () => { if (this.cancels[name]) this.cancels[name](m); };
  }
}

/**
 * A fake DB8 (luna://com.webos.service.db) as lunaDb's call(method, params): putKind, put, merge,
 * find (where name =), del (ids or query) and delKind, each answered a turn later, as on the TV.
 * Like the TV's DB8 (lgtv, storeCheck): a put of an existing _id needs its current _rev
 * (-3960 without one), and the answer carries { id, rev }. Records are kept as JSON text, so no
 * object is shared with the caller. `fail[method]` makes that method answer an error (`failTimes`
 * for the next n calls only); `lose.put`
 * applies the next put but answers TIMEOUT (an answer lost on the way).
 */
export function fakeDb8() {
  const kinds = new Map<string, any>();
  const records = new Map<string, string>(); // _id -> JSON of the stored object
  const ops: string[] = [];
  const fail: Record<string, number | string | undefined> = {};
  const lose: { put?: boolean } = {};
  /** failTimes[method] = n: the next n calls of that method answer -986 (then it works again). */
  const failTimes: Record<string, number> = {};
  let seq = 0;
  let rev = 100;
  const nextId = () => 'J' + String(++seq).padStart(14, '0');
  const all = () => Array.from(records.values()).map((t) => JSON.parse(t));
  const match = (o: any, q: any) => o._kind === q.from && (q.where || []).every((w: any) => w.op === '=' && o[w.prop] === w.val);
  function answer(method: string, params: any): any {
    if (fail[method] !== undefined) throw { errorCode: fail[method] };
    if (failTimes[method] > 0) { failTimes[method]--; throw { errorCode: -986 }; }
    switch (method) {
      case 'putKind':
        kinds.set(params.id, params);
        return { returnValue: true };
      case 'delKind':
        kinds.delete(params.id);
        for (const o of all()) if (o._kind === params.id) records.delete(o._id);
        return { returnValue: true };
      case 'put': {
        const results = params.objects.map((o: any) => {
          if (!kinds.has(o._kind)) throw { errorCode: -3970 };
          const id = o._id || nextId();
          if (records.has(id)) {
            const was = JSON.parse(records.get(id) as string);
            if (o._rev === undefined) throw { errorCode: -3960 };
            if (o._rev !== was._rev) throw { errorCode: -3961 };
          }
          const r = ++rev;
          records.set(id, JSON.stringify({ ...o, _id: id, _rev: r }));
          return { id, rev: r };
        });
        if (lose.put) { lose.put = false; throw { errorCode: 'TIMEOUT' }; }
        return { returnValue: true, results };
      }
      case 'merge': {
        const results = params.objects.map((o: any) => {
          const was = JSON.parse(records.get(o._id) as string);
          const r = ++rev;
          records.set(o._id, JSON.stringify({ ...was, ...o, _rev: r }));
          return { id: o._id, rev: r };
        });
        return { returnValue: true, results };
      }
      case 'find':
        return { returnValue: true, results: all().filter((o) => match(o, params.query)) };
      case 'del': {
        const ids: string[] = params.ids || all().filter((o) => match(o, params.query)).map((o) => o._id);
        ids.forEach((id) => records.delete(id));
        return { returnValue: true, results: ids.map((id) => ({ id })) };
      }
      default:
        throw { errorCode: -1 };
    }
  }
  const call = (method: string, params: any) => new Promise<any>((resolve, reject) => {
    ops.push(method);
    setTimeout(() => {
      try { resolve(answer(method, JSON.parse(JSON.stringify(params)))); } catch (e) { reject(e); }
    }, 0);
  });
  /** The stored records of a kind whose name is `name`. */
  const named = (kind: string, name: string) => all().filter((o) => o._kind === kind && o.name === name);
  return { call, kinds, records, ops, fail, lose, failTimes, named };
}

/** FakeService whose webos-service `call(uri, params, cb)` reaches a fake DB8 (the test helper `call(method)` still works). */
export class DbService extends FakeService {
  static db: ReturnType<typeof fakeDb8> | null = null;
  call(name: string, payload: any = {}, extra: any = {}): any {
    if (typeof name === 'string' && name.indexOf('luna://com.webos.service.db/') === 0) {
      const db = DbService.db as ReturnType<typeof fakeDb8>;
      db.call(name.slice('luna://com.webos.service.db/'.length), payload).then(
        (p) => extra({ payload: p }),
        (e) => extra({ payload: { returnValue: false, errorCode: e.errorCode, errorText: 'db: fake error' } }),
      );
      return undefined;
    }
    return super.call(name, payload, extra);
  }
}
