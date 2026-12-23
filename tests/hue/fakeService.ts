// Stand-ins for webOS's webos-service module, shared by the Hue service tests.

/** The bare module: methods only (no activity manager). `call` resolves the first answer. */
export class BareService {
  methods: Record<string, { fn: (m: any) => void; cancel?: (m: any) => void }> = {};
  constructor(public name: string) {}
  register(name: string, fn: (m: any) => void, cancel?: (m: any) => void) { this.methods[name] = { fn, cancel }; }
  call(name: string, payload: any, extra: Record<string, unknown> = {}) {
    return new Promise<any>((resolve) => {
      this.methods[name].fn({ payload, uniqueToken: 'tok' + Math.random(), ...extra, respond: (r: any) => resolve(r) });
    });
  }
}

/**
 * With activities: a run holds the service up ('ringtvbreathe-…', counted in `active`) until it
 * really ends; a run's late check ('ringtvlate-…', counted in `lateActive`) holds it up after that.
 */
export class FakeService extends BareService {
  active = 0;
  lateActive = 0;
  private idle: Array<() => void> = [];
  private allIdle: Array<() => void> = [];
  activityManager = {
    create: (id: string, cb: (a: unknown) => void) => { const late = /^ringtvlate-/.test(id); if (late) this.lateActive++; else this.active++; cb({ late }); },
    complete: (a: any, cb?: () => void) => {
      if (a && a.late) this.lateActive--; else this.active--;
      if (cb) cb();
      if (!this.active) this.idle.splice(0).forEach((f) => f());
      if (!this.active && !this.lateActive) this.allIdle.splice(0).forEach((f) => f());
    },
  };
  /** Resolves once no run holds the service up any more (the run has really ended; its late check may go on). */
  whenIdle() { return this.active ? new Promise<void>((r) => this.idle.push(r)) : Promise.resolve(); }
  /** Resolves once nothing holds the service up (runs and their late checks). */
  whenAllIdle() { return this.active || this.lateActive ? new Promise<void>((r) => this.allIdle.push(r)) : Promise.resolve(); }
}
