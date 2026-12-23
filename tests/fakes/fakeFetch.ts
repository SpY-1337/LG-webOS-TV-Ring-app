/** A fake `fetch` that records every request and answers from a handler. */

export interface RecordedRequest {
  url: string;
  method: string;
  /** Header names lower-cased. */
  headers: Record<string, string>;
  /** The JSON body, parsed; undefined when there was none. */
  body: any;
  /** The abort signal passed to fetch, if any. */
  signal?: AbortSignal;
}

export interface FakeReply {
  status: number;
  /** Objects are sent as JSON; strings as-is; Blobs as binary. */
  body?: unknown;
}

export type Handler = (req: RecordedRequest) => FakeReply | Promise<FakeReply>;

export interface FakeFetch {
  fetch: (input: string, init?: RequestInit) => Promise<any>;
  requests: RecordedRequest[];
  /** Requests whose URL starts with the given prefix. */
  to(prefix: string): RecordedRequest[];
}

export function createFakeFetch(handler: Handler): FakeFetch {
  const requests: RecordedRequest[] = [];
  const fetchFn = async (input: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    const raw = (init.headers || {}) as Record<string, string>;
    for (const k of Object.keys(raw)) headers[k.toLowerCase()] = String(raw[k]);
    const req: RecordedRequest = {
      url: String(input),
      method: init.method || 'GET',
      headers,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init.signal || undefined,
    };
    requests.push(req);
    const reply = await handler(req);
    return fakeResponse(reply);
  };
  return {
    fetch: fetchFn,
    requests,
    to: (prefix) => requests.filter((r) => r.url.startsWith(prefix)),
  };
}

function fakeResponse(reply: FakeReply) {
  const { status, body } = reply;
  const isBlob = typeof Blob !== 'undefined' && body instanceof Blob;
  const text = body === undefined || isBlob ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => JSON.parse(text),
    blob: async () => (isBlob ? (body as Blob) : new Blob([text])),
  };
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets pending promise callbacks run. */
export function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}
