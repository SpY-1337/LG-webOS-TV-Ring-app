/** A fake browser WebSocket constructor: records every send, and lets a test play the server. */

export class FakeWebSocketBase {
  url: string;
  readyState = 0;
  /** Every send() call, in order, including any made while not open (a real socket would throw or drop). */
  sent: string[] = [];
  /** send() calls made while the socket was not open. */
  sentWhileNotOpen = 0;
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  onopen: ((e: any) => void) | null = null;
  onmessage: ((e: any) => void) | null = null;
  onclose: ((e: any) => void) | null = null;
  onerror: ((e: any) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }
  send(data: string) {
    if (this.readyState !== 1) this.sentWhileNotOpen++;
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closeCalls.push({ code, reason });
    if (this.readyState < 2) this.readyState = 2;
  }

  /** Every message sent, parsed. */
  messages(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }
  /** Methods of every message sent. */
  methods(): string[] {
    return this.messages().map((m) => m.method);
  }
  /** Test helper: the handshake completes. */
  open() {
    this.readyState = 1;
    if (this.onopen) this.onopen({});
  }
  /** Test helper: the server sends `msg` (an object is JSON-encoded, a string is sent as-is). */
  receive(msg: unknown) {
    const data = typeof msg === 'string' ? msg : JSON.stringify(msg);
    if (this.onmessage) this.onmessage({ data });
  }
  /** Test helper: the connection drops (or the server closes it). */
  serverClose(code = 1006) {
    this.readyState = 3;
    if (this.onclose) this.onclose({ code, reason: '', wasClean: code === 1000 });
  }
  /** Test helper: the socket reports an error. */
  fail() {
    if (this.onerror) this.onerror({});
  }
}

export type FakeWebSocketCtor = (new (url: string) => FakeWebSocketBase) & { instances: FakeWebSocketBase[] };

export function makeFakeWebSocketCtor(): FakeWebSocketCtor {
  const instances: FakeWebSocketBase[] = [];
  class Fake extends FakeWebSocketBase {
    constructor(url: string) {
      super(url);
      instances.push(this);
    }
  }
  (Fake as any).instances = instances;
  return Fake as unknown as FakeWebSocketCtor;
}
