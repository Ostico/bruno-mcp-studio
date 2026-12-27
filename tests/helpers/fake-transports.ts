/**
 * Fakes for `fetch`, `ws` and `@grpc/grpc-js` that record what a run sends.
 * Each one refuses the header values the real client refuses, with a message
 * that repeats the value, so a leak through an error is visible.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'node:events';

export interface Sent { url: string; headers: Headers; body: string }

export const wire = {
  tokenCalls: [] as Sent[],
  apiCalls: [] as Sent[],
  dials: [] as Array<{ url: string; headers: Record<string, string> }>,
  grpcCalls: [] as Array<Record<string, string>>,
  tokenAnswer: { access_token: 'ACCESS-TOK' } as Record<string, unknown>,
};

export function resetWire(): void {
  for (const list of [wire.tokenCalls, wire.apiCalls, wire.dials, wire.grpcCalls]) list.length = 0;
  wire.tokenAnswer = { access_token: 'ACCESS-TOK' };
}

const respond = (body: string): Response => ({
  ok: true, status: 200, statusText: '', headers: new Headers({ 'content-type': 'application/json' }),
  text: async () => body,
}) as unknown as Response;

export async function fakeFetch(url: string | URL, init: any = {}): Promise<Response> {
  const call: Sent = { url: String(url), headers: new Headers(init.headers), body: String(init.body ?? '') };
  if (call.url.startsWith('https://idp.test/')) {
    wire.tokenCalls.push(call);
    return respond(JSON.stringify(wire.tokenAnswer));
  }
  wire.apiCalls.push(call);
  return respond('{"ok":true}');
}

class FakeSocket extends EventEmitter {
  constructor(url: string, _protocols: string[], options: { headers?: Record<string, string> }) {
    super();
    const headers = options.headers ?? {};
    for (const value of Object.values(headers)) {
      if (/[^\t\x20-\x7e\x80-\xff]/.test(value)) throw new TypeError(`Invalid character in header content "${value}"`);
    }
    wire.dials.push({ url, headers });
    setImmediate(() => {
      this.emit('open');
      setImmediate(() => setImmediate(() => this.emit('close')));
    });
  }
  send(): void { /* the payload does not matter here */ }
  close(): void { setImmediate(() => this.emit('close')); }
  terminate(): void { /* nothing to drop */ }
}
export const fakeWs = { WebSocket: FakeSocket };

class FakeMetadata {
  private readonly map: Record<string, string> = {};
  set(name: string, value: string): void {
    if (!/^[ -~]*$/.test(value)) throw new Error(`Metadata string value "${value}" contains illegal characters`);
    this.map[name.toLowerCase()] = value;
  }
  getMap(): Record<string, string> { return this.map; }
}
class FakeCall {
  on(event: string, handler: (status: unknown) => void): this {
    if (event === 'status') setImmediate(() => handler({ code: 0, details: 'OK', metadata: new FakeMetadata() }));
    return this;
  }
}
class FakeClient {
  makeUnaryRequest(
    _path: string, _ser: unknown, _de: unknown, _payload: unknown, metadata: FakeMetadata, _options: unknown,
    callback: (error: unknown, value: unknown) => void,
  ): FakeCall {
    wire.grpcCalls.push(metadata.getMap());
    setImmediate(() => callback(null, { text: 'ok' }));
    return new FakeCall();
  }
  close(): void { /* nothing is open */ }
}
export const fakeGrpc = {
  Client: FakeClient,
  Metadata: FakeMetadata,
  credentials: { createSsl: () => ({}), createInsecure: () => ({}) },
  status: { OK: 0, UNKNOWN: 2, DEADLINE_EXCEEDED: 4 },
  experimental: { registerResolver: () => undefined },
};

/** How many requests left for the API, on any transport. */
export const sentCount = (): number => wire.apiCalls.length + wire.dials.length + wire.grpcCalls.length;

/** The `Authorization` values that left, on any transport. */
export const authorizations = (): unknown[] => [
  ...wire.apiCalls.map(({ headers }) => headers.get('authorization')),
  ...wire.dials.map(({ headers }) => headers.Authorization),
  ...wire.grpcCalls.map((metadata) => metadata.authorization),
];
