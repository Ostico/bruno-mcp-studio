/**
 * The order of the pre-request script and the OAuth2 token request: the script runs first,
 * and what it sets is what the token request and the request itself are made of. Read off
 * what `fetch`, `ws` and gRPC are given; all three are fakes.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
import { EventEmitter } from 'node:events';
import { promises as fs } from 'fs';
import { join } from 'path';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { TestRunner } from '../../../src/bruno/test-runner';
import { type Fmt, type Kind, brunoItem, cleanUp, collection, oauth2Auth, seed } from '../../helpers/bruno-files';

const filestore = require('@usebruno/filestore');

// No `addresses`: with them the executor uses undici's own `fetch`, which the fake does not replace.
jest.mock('../../../src/bruno/url-validator', () => ({
  ...jest.requireActual('../../../src/bruno/url-validator'),
  validateUrl: jest.fn(async (url: string) => ({ valid: true, normalisedUrl: url })),
}));

/** The handshakes a WebSocket run made. */
const dials: Array<{ url: string; headers: Record<string, string> }> = [];

class FakeSocket extends EventEmitter {
  constructor(url: string, _protocols: string[], options: { headers?: Record<string, string> }) {
    super();
    dials.push({ url, headers: options.headers ?? {} });
    setImmediate(() => {
      this.emit('open');
      setImmediate(() => setImmediate(() => this.emit('close')));
    });
  }
  send(): void { /* the message is not looked at here */ }
  close(): void { setImmediate(() => this.emit('close')); }
  terminate(): void { /* nothing to drop */ }
}
jest.mock('ws', () => ({ WebSocket: FakeSocket }));

/** The gRPC calls a run made. */
const grpcCalls: Array<{ metadata: Record<string, string> }> = [];

class FakeMetadata {
  private readonly map: Record<string, string> = {};
  set(name: string, value: string): void {
    this.map[name] = value;
  }
  getMap(): Record<string, string> { return this.map; }
}
jest.mock('@grpc/grpc-js', () => {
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
      grpcCalls.push({ metadata: metadata.getMap() });
      setImmediate(() => callback(null, { text: 'ok' }));
      return new FakeCall();
    }
    close(): void { /* nothing is open */ }
  }
  return {
    Client: FakeClient,
    Metadata: FakeMetadata,
    credentials: { createSsl: jest.fn(() => ({})), createInsecure: jest.fn(() => ({})) },
    status: { OK: 0, UNKNOWN: 2, DEADLINE_EXCEEDED: 4 },
    experimental: { registerResolver: jest.fn() },
  };
});

interface Sent { url: string; headers: Headers; body: string | undefined; method: string }
const tokenCalls: Sent[] = [];
const apiCalls: Sent[] = [];
let tokenAnswer: (call: Sent) => unknown;
let apiAnswer: (call: Sent) => Response;

const respond = (status: number, body: string, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } });

(global as any).fetch = jest.fn(async (url: string | URL, init: any = {}) => {
  const call: Sent = {
    url: String(url),
    headers: new Headers(init.headers),
    body: init.body === undefined || init.body === null ? undefined : String(init.body),
    method: init.method ?? 'GET',
  };
  if (call.url.startsWith('https://idp.test/')) {
    tokenCalls.push(call);
    return respond(200, JSON.stringify(tokenAnswer(call)));
  }
  apiCalls.push(call);
  return apiAnswer(call);
});

const REFUSED = () => ({ error: 'invalid_client' });

beforeEach(() => {
  for (const list of [tokenCalls, apiCalls, dials, grpcCalls]) list.length = 0;
  tokenAnswer = () => ({ access_token: 'ACCESS-TOK' });
  apiAnswer = () => respond(200, '{"ok":true}');
});
afterAll(cleanUp);

/** Each way to the wire, and for http each way to read the file. */
const KINDS: Array<[Kind, Fmt]> = [['http', 'bru'], ['http', 'yml'], ['ws', 'bru'], ['grpc', 'yml']];
/** Each way to the wire once. */
const WIRES: Array<[Kind, Fmt]> = [['http', 'bru'], ['ws', 'bru'], ['grpc', 'yml']];

const CC = {
  grantType: 'client_credentials', accessTokenUrl: 'https://idp.test/token', clientId: 'my-client', clientSecret: 'my-secret',
  scope: 'read', credentialsPlacement: 'body', tokenSource: 'access_token', tokenPlacement: 'header', tokenHeaderPrefix: 'Bearer',
  autoFetchToken: true, autoRefreshToken: false,
};
const NO_AUTH = { mode: 'none' };

interface Parts {
  name?: string; seq?: number; script?: string; after?: string; tests?: string;
  /** Over the client credentials above; `auth` replaces the whole block. */
  oauth2?: Record<string, unknown>; auth?: Record<string, unknown>;
  headers?: Record<string, string>; request?: Record<string, unknown>;
}

async function add(root: string, fmt: Fmt, kind: Kind, parts: Parts = {}): Promise<void> {
  const { name = 'First', seq = 1, script, after, tests = '', oauth2, auth, headers = {}, request } = parts;
  const item = brunoItem(kind, auth ?? oauth2Auth({ ...CC, ...oauth2 }), {
    headers: Object.entries(headers).map(([key, value]) => ({ name: key, value, enabled: true })),
    script: { ...(script ? { req: script } : {}), ...(after ? { res: after } : {}) },
    tests,
    ...request,
  });
  await seed(root, fmt, { ...item, name, seq }, name.toLowerCase());
}

async function only(fmt: Fmt, kind: Kind, parts: Parts): Promise<string> {
  const root = await collection(fmt);
  await add(root, fmt, kind, parts);
  return root;
}

const run = async (root: string, variables: Record<string, string> = {}, more: Record<string, unknown> = {}): Promise<any> =>
  RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, variables, ...more } as any);
const results = (result: any): any[] => result.groups.flatMap((group: any) => group.results);
const form = (call: Sent | undefined) => Object.fromEntries(new URLSearchParams(call?.body ?? ''));

/** The headers of every request of a kind that went out, names in lower case, the values of one name in a list. */
function wire(kind: Kind): Array<Record<string, string[]>> {
  const sent = {
    http: () => apiCalls.map(({ headers }) => [...headers]),
    ws: () => dials.map(({ headers }) => Object.entries(headers)),
    grpc: () => grpcCalls.map(({ metadata }) => Object.entries(metadata)),
  }[kind as 'http' | 'ws' | 'grpc']();
  return sent.map((entries) => {
    const byName: Record<string, string[]> = {};
    for (const [name, value] of entries) (byName[name.toLowerCase()] ??= []).push(value);
    return byName;
  });
}
const authorizations = (kind: Kind) => wire(kind).map((headers) => headers.authorization);

describe('variables that the pre-request script sets', () => {
  it.each(KINDS)('fill the token request and the token prefix of the same %s request (.%s)', async (kind, fmt) => {
    const root = await only(fmt, kind, {
      script: [
        'bru.setVar("idp", "https://idp.test/scripted");', 'bru.setVar("id", "s-id");', 'bru.setVar("secret", "s-secret");',
        'bru.setVar("scope", "s-scope");', 'bru.setVar("pw", "s-pw");', 'bru.setVar("aud", "s-aud");', 'bru.setVar("prefix", "DPoP");',
      ].join('\n'),
      oauth2: {
        grantType: 'password', username: 'ada', password: '{{pw}}', accessTokenUrl: '{{idp}}', clientId: '{{id}}',
        clientSecret: '{{secret}}', scope: '{{scope}}', tokenHeaderPrefix: '{{prefix}}',
        additionalParameters: { token: [{ name: 'audience', value: '{{aud}}', enabled: true, sendIn: 'body' }] },
      },
    });
    const result = await run(root);

    expect(tokenCalls.map(({ url }) => url)).toEqual(['https://idp.test/scripted']);
    expect(form(tokenCalls[0])).toEqual({
      grant_type: 'password', username: 'ada', password: 's-pw', client_id: 's-id', client_secret: 's-secret', scope: 's-scope', audience: 's-aud',
    });
    expect(authorizations(kind)).toEqual([['DPoP ACCESS-TOK']]);
    expect(results(result)[0].error).toBeUndefined();
  });

  it('win over a value the run was given', async () => {
    const root = await only('bru', 'http', { script: 'bru.setVar("secret", "new");', oauth2: { clientSecret: '{{secret}}' } });
    await run(root, { secret: 'old' });

    expect(tokenCalls.map((call) => form(call).client_secret)).toEqual(['new']);
  });

  it.each<Fmt>(['bru', 'yml'])('fill the auth that the request inherits, also when the script is the collection\'s own (.%s)', async (fmt) => {
    const root = await collection(fmt);
    const model = {
      meta: { name: 'Root', seq: 1 }, docs: '',
      request: {
        auth: oauth2Auth({ ...CC, clientSecret: '{{secret}}' }), headers: [], vars: { req: [], res: [] }, tests: '',
        script: { req: 'bru.setVar("secret", "from-root");' },
      },
    };
    await fs.writeFile(
      join(root, fmt === 'bru' ? 'collection.bru' : 'opencollection.yml'),
      filestore.stringifyCollection(model, { name: 'Sample', version: '1', type: 'collection', opencollection: '1.0.0' }, { format: fmt }),
    );
    await add(root, fmt, 'http', { auth: { mode: 'inherit' } });
    await run(root);

    expect(tokenCalls.map((call) => form(call).client_secret)).toEqual(['from-root']);
    expect(authorizations('http')).toEqual([['Bearer ACCESS-TOK']]);
  });
});

describe('a request without a pre-request script', () => {
  it.each(WIRES)('gets its token and sends it on %s (.%s)', async (kind, fmt) => {
    await run(await only(fmt, kind, { oauth2: { clientSecret: '{{secret}}' } }), { secret: 'given' });

    expect(tokenCalls.map((call) => form(call).client_secret)).toEqual(['given']);
    expect(authorizations(kind)).toEqual([['Bearer ACCESS-TOK']]);
  });
});

describe('a script that does not let the request go', () => {
  it.each(WIRES.flatMap(([kind, fmt]) => [
    [kind, fmt, 'throws', 'throw new Error("no session");'] as const,
    [kind, fmt, 'skips', 'bru.runner.skipRequest();'] as const,
  ]))('%s (.%s) that %s: no token is asked for, and the result is that of a request without oauth2', async (kind, fmt, _how, script) => {
    const outcome = async (auth?: Record<string, unknown>) => {
      const [{ duration_ms: _time, path: _path, ...rest }] = results(await run(await only(fmt, kind, { script, auth })));
      return rest;
    };
    const plain = await outcome(NO_AUTH);
    const withOauth2 = await outcome();

    expect(tokenCalls).toHaveLength(0);
    expect(wire(kind)).toHaveLength(0);
    expect(withOauth2).toEqual(plain);
    expect(plain).toMatchObject(script.startsWith('throw')
      ? { status: 0, error: expect.stringContaining('no session') }
      : { status: 0, skipped: true, skipReason: 'script' });
  });

  it('throws where the token request would fail too: the error is the script\'s', async () => {
    tokenAnswer = REFUSED;
    const [result] = results(await run(await only('bru', 'http', { script: 'throw new Error("no session");' })));

    expect(result.error).toContain('no session');
    expect(result.error).not.toContain('invalid_client');
  });
});

describe('a token that cannot be had', () => {
  it.each(WIRES)('%s (.%s): the request is refused, and what its script set stays for the next one', async (kind, fmt) => {
    tokenAnswer = REFUSED;
    const root = await only(fmt, kind, { script: 'bru.setVar("left", "by-first");' });
    await add(root, fmt, 'http', { name: 'Second', seq: 2, auth: NO_AUTH, headers: { 'X-Left': '{{left}}' } });
    const [first, second] = results(await run(root));

    expect(first).toMatchObject({ status: 0, error: expect.stringContaining('invalid_client') });
    expect(first.error).toContain('was not sent');
    if (kind !== 'http') expect(wire(kind)).toHaveLength(0);
    expect(wire('http').map((headers) => headers['x-left'])).toEqual([['by-first']]);
    expect(second.status).toBe(200);
  });

  it.each([
    ['the file has an Authorization header', { headers: { Authorization: 'File value' }, script: 'req.setHeader("X-Other", "1");' }],
    ['the script removes the header', { script: 'req.deleteHeader("Authorization");' }],
    ['the script replaces the headers with others', { script: 'req.setHeaders({ "X-Other": "1" });' }],
  ])('still refuses the request when %s', async (_when, parts) => {
    tokenAnswer = REFUSED;
    const [result] = results(await run(await only('bru', 'http', parts)));

    expect(apiCalls).toHaveLength(0);
    expect(result).toMatchObject({ status: 0, error: expect.stringContaining('invalid_client') });
  });
});

describe('an Authorization header that the script sets', () => {
  const SETTERS = {
    http: 'req.setHeader("authorization", "Script own");',
    ws: 'req.setHeaders({ "AUTHORIZATION": "Script own" });',
    grpc: 'req.setHeader("Authorization", "Script own");',
  };

  it.each(WIRES)('%s (.%s): goes out when the token request fails, with a warning', async (kind, fmt) => {
    tokenAnswer = REFUSED;
    const [result] = results(await run(await only(fmt, kind, { script: SETTERS[kind as 'http'] })));

    expect(tokenCalls).toHaveLength(1);
    expect(authorizations(kind)).toEqual([['Script own']]);
    expect(result.error).toBeUndefined();
    expect((result.warnings ?? []).join('\n')).toContain('invalid_client');
  });

  it('goes out when the auth has no token URL, and when the script also set a variable', async () => {
    const root = await only('yml', 'http', {
      oauth2: { accessTokenUrl: '' }, script: 'bru.setVar("own", "Script own");\nreq.setHeader("Authorization", bru.getVar("own"));',
    });
    const [result] = results(await run(root));

    expect(authorizations('http')).toEqual([['Script own']]);
    expect(result.error).toBeUndefined();
    expect((result.warnings ?? []).join('\n')).toContain('no access token URL');
  });

  it.each(WIRES)('%s (.%s): is the one sent when the token request succeeds', async (kind, fmt) => {
    const [result] = results(await run(await only(fmt, kind, { script: SETTERS[kind as 'http'] })));

    expect(authorizations(kind)).toEqual([['Script own']]);
    expect(result.error).toBeUndefined();
  });
});

describe('a script that changes the headers in another way', () => {
  it.each(WIRES)('%s (.%s): the token goes on the request whose headers it replaced', async (kind, fmt) => {
    await run(await only(fmt, kind, { headers: { 'X-Old': '1' }, script: 'req.setHeaders({ "X-New": "1" });' }));

    expect(wire(kind)).toHaveLength(1);
    expect(wire(kind)[0]).toMatchObject({ authorization: ['Bearer ACCESS-TOK'], 'x-new': ['1'] });
    expect(wire(kind)[0]).not.toHaveProperty('x-old');
  });

  it.each(WIRES)('%s (.%s): the request goes without the header it removed', async (kind, fmt) => {
    const [result] = results(await run(await only(fmt, kind, { script: 'req.deleteHeader("authorization");\nreq.setHeader("X-Ran", "1");' })));

    expect(wire(kind)).toHaveLength(1);
    expect(wire(kind)[0]).toMatchObject({ 'x-ran': ['1'] });
    expect(wire(kind)[0]).not.toHaveProperty('authorization');
    expect(result.error).toBeUndefined();
  });

  it('the token still replaces an Authorization header of the file', async () => {
    await run(await only('bru', 'http', { headers: { Authorization: 'File value' }, script: 'req.setHeader("X-Other", "1");' }));

    expect(authorizations('http')).toEqual([['Bearer ACCESS-TOK']]);
  });
});

describe('what the scripts of a request read', () => {
  const vars = { req: [{ name: 'trace', value: '{{$guid}}', enabled: true }], res: [] };

  it.each<Fmt>(['bru', 'yml'])('generated values are the ones sent (.%s)', async (fmt) => {
    await run(await only(fmt, 'http', {
      headers: { 'X-Nonce': '{{$guid}}', 'X-Trace': '{{trace}}' },
      oauth2: { scope: '{{trace}}' },
      request: { vars, body: { mode: 'json', json: '{"id":"{{$guid}}","n":"{{$randomInt}}"}' } },
      script: 'const body = req.getBody();\n'
        + 'req.setHeader("X-Read", JSON.stringify([typeof body === "string" ? JSON.parse(body) : body, req.getHeader("X-Nonce"), bru.getVar("trace")]));',
    }));

    const { headers, body } = apiCalls[0]!;
    const [readBody, nonce, trace] = JSON.parse(headers.get('x-read')!);
    expect(readBody.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(body!)).toEqual(readBody);
    expect(headers.get('x-nonce')).toBe(nonce);
    expect(headers.get('x-trace')).toBe(trace);
    expect(form(tokenCalls[0]).scope).toBe(trace);
    expect(headers.get('authorization')).toBe('Bearer ACCESS-TOK');
  });

  it.each<[Kind, Fmt]>([['ws', 'bru'], ['grpc', 'yml']])('a generated variable is the one sent on %s (.%s)', async (kind, fmt) => {
    await run(await only(fmt, kind, {
      headers: { 'X-Trace': '{{trace}}' }, oauth2: { scope: '{{trace}}' }, request: { vars }, script: 'req.setHeader("X-Read", req.getHeader("X-Trace"));',
    }));

    const [sent] = wire(kind);
    expect(sent!['x-read']![0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent!['x-trace']).toEqual(sent!['x-read']);
    expect(form(tokenCalls[0]).scope).toBe(sent!['x-read']![0]);
  });

  it('there is no token yet before the request, and after it the header that was sent', async () => {
    const root = await only('bru', 'http', {
      script: 'req.setHeader("X-Saw", JSON.stringify([req.getHeader("Authorization") || null, Object.keys(req.getHeaders()).filter((name) => /^authorization$/i.test(name))]));',
      after: 'bru.setVar("afterwards", req.getHeader("Authorization"));',
      tests: 'test("sent", function () { expect(req.getHeader("Authorization")).to.equal("Bearer ACCESS-TOK"); });',
    });
    const result = await run(root, {}, { captureVariables: ['afterwards'] });

    expect(JSON.parse(apiCalls[0]!.headers.get('x-saw')!)).toEqual([null, []]);
    expect(authorizations('http')).toEqual([['Bearer ACCESS-TOK']]);
    expect(result.groups[0].capturedVariables).toEqual({ afterwards: 'Bearer ACCESS-TOK' });
    expect(results(result)[0].tests).toEqual([expect.objectContaining({ status: 'pass' })]);
  });
});

describe('the token requests of a group', () => {
  const OWN_SECRET = { clientSecret: '{{secret}}' };

  it('are one for the same credentials, with or without a script, and one more for another secret', async () => {
    tokenAnswer = (call) => ({ access_token: `TOK-${form(call).client_secret}` });
    const root = await only('bru', 'http', { oauth2: OWN_SECRET });
    await add(root, 'bru', 'http', { name: 'Second', seq: 2, oauth2: OWN_SECRET, script: 'bru.setVar("other", "1");' });
    await add(root, 'bru', 'ws', { name: 'Third', seq: 3, oauth2: OWN_SECRET, script: 'bru.setVar("secret", "two");' });
    await add(root, 'bru', 'http', { name: 'Fourth', seq: 4, oauth2: OWN_SECRET, script: 'bru.setVar("secret", "two");' });
    await run(root, { secret: 'one' });

    expect(tokenCalls.map((call) => form(call).client_secret)).toEqual(['one', 'two']);
    expect(authorizations('http')).toEqual([['Bearer TOK-one'], ['Bearer TOK-one'], ['Bearer TOK-two']]);
    expect(authorizations('ws')).toEqual([['Bearer TOK-two']]);
  });

  it('a token fetched after a script serves a request that has autoFetchToken off', async () => {
    const root = await only('bru', 'http', { oauth2: OWN_SECRET, script: 'bru.setVar("secret", "scripted");' });
    await add(root, 'bru', 'http', { name: 'Second', seq: 2, oauth2: { ...OWN_SECRET, autoFetchToken: false }, script: 'bru.setVar("other", "1");' });
    await run(root);

    expect(tokenCalls).toHaveLength(1);
    expect(authorizations('http')).toEqual([['Bearer ACCESS-TOK'], ['Bearer ACCESS-TOK']]);
  });
});

describe('what the caller is told', () => {
  it.each(WIRES)('%s (.%s): neither the token nor the secret that the script set', async (kind, fmt) => {
    const parts = { script: 'bru.setVar("secret", "S3CRET-SCRIPT");', oauth2: { clientSecret: '{{secret}}' } };
    const sent = await run(await only(fmt, kind, parts));
    expect(tokenCalls.map((call) => form(call).client_secret)).toEqual(['S3CRET-SCRIPT']);
    expect(authorizations(kind)).toEqual([['Bearer ACCESS-TOK']]);

    tokenAnswer = REFUSED;
    const refused = await run(await only(fmt, kind, parts));
    expect(results(refused)[0].error).toContain('invalid_client');

    expect(JSON.stringify([sent, refused])).not.toMatch(/ACCESS-TOK|S3CRET-SCRIPT/);
  });

  it('each warning about the auth once, whether or not the script sets a variable', async () => {
    for (const script of ['const none = 1;', 'bru.setVar("other", "1");']) {
      const root = await only('bru', 'http', { script, oauth2: { tokenPlacement: 'url', tokenQueryKey: 'tkn' } });
      const [result] = results(await run(root));
      expect(result.warnings).toEqual([expect.stringContaining('the file puts it in the URL')]);
    }
  });

  it('that the token prefix has a variable without a value', async () => {
    const root = await only('bru', 'http', { script: 'const none = 1;', oauth2: { tokenHeaderPrefix: '{{prefix}}' } });
    const [result] = results(await run(root));

    expect(result.warnings).toEqual(['unresolved variable: {{prefix}}']);
  });
});

it('the token of a request with a script does not follow a redirect to another host', async () => {
  apiAnswer = ({ url }) => (url.startsWith('https://api.test/') ? respond(302, '', { location: 'https://elsewhere.test/x' }) : respond(200, '{}'));
  await run(await only('bru', 'http', { script: 'bru.setVar("other", "1");' }));

  expect(apiCalls.map(({ url }) => new URL(url).host)).toEqual(['api.test', 'elsewhere.test']);
  expect(authorizations('http')).toEqual([['Bearer ACCESS-TOK'], undefined]);
});

describe('an Authorization header that is in the file and that the script only copied', () => {
  const COPIES: Array<[string, string]> = [
    ['with all the others', 'req.setHeaders({ ...req.getHeaders(), "X-New": "1" });'],
    ['by name, without its spaces', 'req.setHeader("authorization", " " + req.getHeader("Authorization"));'],
    ['after taking it off', 'const all = req.getHeaders(); req.deleteHeader("Authorization"); req.setHeaders(all);'],
  ];

  it.each(WIRES.flatMap(([kind, fmt]) => COPIES.map(([how, script]) => [kind, how, fmt, script] as const)))(
    'does not replace the token of a %s request (%s)', async (kind, _, fmt, script) => {
      await run(await only(fmt, kind, { headers: { Authorization: 'File value' }, script }));

      expect(authorizations(kind)).toEqual([['Bearer ACCESS-TOK']]);
    },
  );

  it.each(WIRES)('does not let a %s request out when there is no token (.%s)', async (kind, fmt) => {
    tokenAnswer = REFUSED;
    const [first] = results(await run(await only(fmt, kind, { headers: { Authorization: 'File value' }, script: COPIES[0][1] })));

    expect(wire(kind)).toEqual([]);
    expect(first).toMatchObject({ status: 0, error: expect.stringContaining('invalid_client') });
  });

  it.each([['a token', { access_token: 'ACCESS-TOK' }], ['no token', REFUSED()]])(
    'gives way to one of the script in another letter case, with %s', async (_, answer) => {
      tokenAnswer = () => answer;
      await run(await only('bru', 'http', {
        headers: { Authorization: 'File value' }, script: 'req.setHeaders({ ...req.getHeaders(), AUTHORIZATION: "Mine" });',
      }));

      expect(authorizations('http')).toEqual([['Mine']]);
    },
  );

  it('keeps the credential of another auth type', async () => {
    await run(await only('bru', 'http', { auth: { mode: 'bearer', bearer: { token: 'mine' } }, script: COPIES[0][1] }));

    expect(authorizations('http')).toEqual([['Bearer mine']]);
  });
});

describe('what is said about a token that the script made unnecessary', () => {
  it.each(WIRES)('a token that no header can hold does not stop a %s request with a header of its own (.%s)', async (kind, fmt) => {
    tokenAnswer = () => ({ access_token: 'TOK\u20ac' });
    await run(await only(fmt, kind, { script: 'req.setHeader("Authorization", "Mine");' }));

    expect(authorizations(kind)).toEqual([['Mine']]);
  });

  it.each(['req.setHeader("Authorization", "Mine");', 'req.deleteHeader("Authorization");'])(
    'no warning says that it was sent, after %s', async (script) => {
      const [first] = results(await run(await only('bru', 'http', { script, oauth2: { tokenPlacement: 'url' } })));

      expect(tokenCalls).toHaveLength(1);
      expect(first.warnings).toBeUndefined();
    },
  );
});

it('names a variable without a value once, also when a header and the token prefix both use it', async () => {
  const [first] = results(await run(await only('bru', 'http', {
    script: 'bru.setVar("other", "1");', headers: { 'X-P': '{{p}}' }, oauth2: { tokenHeaderPrefix: '{{p}}' },
  })));

  expect(first.warnings.filter((warning: string) => warning.includes('{{p}}'))).toHaveLength(1);
});

it.each([
  ['no token', REFUSED(), 'bru.setVar("other", "1");'],
  ['a token that no header can hold', { access_token: 'TOK\u20ac' }, 'bru.setVar("other", "1");'],
  ['such a token and no script', { access_token: 'TOK\u20ac' }, undefined],
])('a request refused for %s has no warning about how its body was sent', async (_, answer, script) => {
  tokenAnswer = () => answer;
  const [first] = results(await run(await only('bru', 'http', {
    script, request: { method: 'POST', body: { mode: 'json', json: '{ no' } },
  })));

  expect(first.error).toContain('was not sent');
  expect(first.warnings).toBeUndefined();
});

describe('what a pre-request script leaves as it is for auth of another kind', () => {
  it('a generated credential that it read is the one sent', async () => {
    await run(await only('bru', 'http', {
      auth: { mode: 'bearer', bearer: { token: '{{$guid}}' } }, script: 'req.setHeader("X-Read", req.getHeader("Authorization"));',
    }));

    const read = apiCalls[0]!.headers.get('x-read');
    expect(read).toMatch(/^Bearer [0-9a-f-]{36}$/);
    expect(authorizations('http')).toEqual([[read]]);
  });

  it('an API key header does not follow a redirect to another origin', async () => {
    apiAnswer = ({ url }) => (url.startsWith('https://other.test/')
      ? respond(200, '{}')
      : respond(302, '', { location: 'https://other.test/next' }));
    await run(await only('bru', 'http', {
      auth: { mode: 'apikey', apikey: { key: 'X-Key', value: 'k-1', placement: 'header' } }, script: 'req.setHeader("X-Own", "1");',
    }));

    expect(wire('http').map((headers) => [headers['x-key'], headers['x-own']])).toEqual([[['k-1'], ['1']], [undefined, ['1']]]);
  });
});

it('a request without a script that gets no token is refused for that, before its files are read', async () => {
  tokenAnswer = REFUSED;
  const [first] = results(await run(await only('bru', 'http', {
    request: {
      method: 'POST',
      body: { mode: 'multipartForm', multipartForm: [{ name: 'f', type: 'file', value: ['missing.bin'], enabled: true }] },
    },
  })));

  expect(first.error).toContain('invalid_client');
});
