/**
 * What a run sends for the auth a file holds. `fetch`, `ws` and gRPC are fakes; the files are
 * written by Bruno's packages, or as text where Bruno's writer cannot make them.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'fs';
import { join } from 'path';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { TestRunner } from '../../../src/bruno/test-runner';
import {
  FORMATS, type Fmt, type Kind,
  brunoItem, brunoRoot, brunoText, cleanUp, collection, create, edit, oauth2Auth, read, seed, seedText,
} from '../../helpers/bruno-files';

// No `addresses`: with them the executor pins a connection and uses undici's own
// `fetch`, which the fake below does not replace.
jest.mock('../../../src/bruno/url-validator', () => ({
  ...jest.requireActual('../../../src/bruno/url-validator'),
  validateUrl: jest.fn(async (url: string) => ({ valid: true, normalisedUrl: url })),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

/** The handshakes a WebSocket run made. */
const dials: Array<{ url: string; headers: Record<string, string> }> = [];
/** What each fake socket sent. */
const frames: string[] = [];

class FakeSocket extends EventEmitter {
  constructor(url: string, _protocols: string[], options: { headers?: Record<string, string> }) {
    super();
    dials.push({ url, headers: options.headers ?? {} });
    setImmediate(() => {
      this.emit('open');
      setImmediate(() => setImmediate(() => this.emit('close')));
    });
  }
  send(data: unknown): void { frames.push(String(data)); }
  close(): void { setImmediate(() => this.emit('close')); }
  terminate(): void { /* nothing to drop */ }
}
jest.mock('ws', () => ({ WebSocket: FakeSocket }));

/** The gRPC calls a run made. */
const grpcCalls: Array<{ metadata: Record<string, string>; payload: unknown }> = [];

class FakeMetadata {
  private readonly map: Record<string, string> = {};
  /** Refuses what the real class refuses, with its message, which repeats the value. */
  set(name: string, value: string): void {
    if (!/^[ -~]*$/.test(value)) throw new Error(`Metadata string value "${value}" contains illegal characters`);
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
      _path: string, _ser: unknown, _de: unknown, payload: unknown, metadata: FakeMetadata, _options: unknown,
      callback: (error: unknown, value: unknown) => void,
    ): FakeCall {
      grpcCalls.push({ metadata: metadata.getMap(), payload });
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
let tokenAnswer: (call: Sent) => unknown = () => ({ access_token: 'ACCESS-TOK', id_token: 'ID-TOK' });
let apiAnswer: (call: Sent) => { status?: number; headers?: Record<string, string>; body?: string } = () => ({});

/** The parts of a response the executor reads. */
const respond = (status: number, body: string, headers: Record<string, string> = {}): Response => ({
  ok: status < 400, status, statusText: '', headers: new Headers({ 'content-type': 'application/json', ...headers }),
  text: async () => body,
}) as unknown as Response;

/**
 * A `fetch` that answers the token endpoint and the API. It builds a real
 * `Headers`, so a header value that real `fetch` rejects is rejected here too,
 * with the same message.
 */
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
  const answer = apiAnswer(call);
  return respond(answer.status ?? 200, answer.body ?? '{"ok":true}', answer.headers);
});

beforeEach(() => {
  for (const list of [tokenCalls, apiCalls, dials, frames, grpcCalls]) list.length = 0;
  tokenAnswer = () => ({ access_token: 'ACCESS-TOK', id_token: 'ID-TOK' });
  apiAnswer = () => ({});
});
afterAll(cleanUp);

const run = (root: string, variables?: Record<string, string>): Promise<any> =>
  RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, ...(variables ? { variables } : {}) } as any);
const results = (result: any): any[] => result.groups.flatMap((group: any) => group.results);
/** Everything the run said about its first request. */
const said = (result: any): string => {
  const [first] = results(result);
  return [...(first?.warnings ?? []), first?.error ?? ''].join('\n');
};

/** The `Authorization` a kind put on the wire, or undefined when nothing went out. */
function authorization(kind: Kind): string | undefined {
  if (kind === 'ws') return dials[0]?.headers.Authorization;
  if (kind === 'grpc') return grpcCalls[0]?.metadata.Authorization ?? grpcCalls[0]?.metadata.authorization;
  return apiCalls[0]?.headers.get('authorization') ?? undefined;
}

const CC = {
  grantType: 'client_credentials', accessTokenUrl: 'https://idp.test/token', clientId: 'my-client', clientSecret: 'my-secret',
  scope: 'read', credentialsPlacement: 'body', tokenSource: 'access_token', tokenPlacement: 'header', tokenHeaderPrefix: 'Bearer',
  autoFetchToken: true, autoRefreshToken: false,
};
const oauth2Item = (over: Record<string, unknown> = {}, kind: Kind = 'http') => brunoItem(kind, oauth2Auth({ ...CC, ...over }));
const form = (call: Sent | undefined) => new URLSearchParams(call?.body ?? '');

describe('a run follows the OAuth2 fields of the file', () => {
  describe.each<[Kind, Fmt]>([
    ['http', 'bru'], ['http', 'yml'], ['graphql', 'bru'], ['graphql', 'yml'], ['ws', 'bru'], ['ws', 'yml'], ['grpc', 'bru'], ['grpc', 'yml'],
  ])('a %s request in .%s written by Bruno', (kind, fmt) => {
    it('gets its token', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({}, kind));
      await run(root);

      expect(tokenCalls).toHaveLength(1);
      expect(Object.fromEntries(form(tokenCalls[0]))).toEqual({
        grant_type: 'client_credentials', client_id: 'my-client', client_secret: 'my-secret', scope: 'read',
      });
      expect(authorization(kind)).toBe('Bearer ACCESS-TOK');
    });

    it('sends the token header prefix of the file', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ tokenHeaderPrefix: 'JWT' }, kind));
      await run(root);

      expect(authorization(kind)).toBe('JWT ACCESS-TOK');
    });

    it('sends the id_token when the file names it', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ tokenSource: 'id_token' }, kind));
      await run(root);

      expect(authorization(kind)).toBe('Bearer ID-TOK');
    });

    it('asks for no token when the file turns that off, and says so', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ autoFetchToken: false }, kind));
      const result = await run(root);

      expect(tokenCalls).toHaveLength(0);
      expect([apiCalls, dials, grpcCalls].flat()).toHaveLength(1);
      expect(authorization(kind)).toBeUndefined();
      expect(said(result)).toContain('autoFetchToken');
    });
  });

  describe.each(FORMATS)('.%s', (fmt) => {
    it('the password grant sends the user, whatever Bruno calls the grant in the file', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ grantType: 'password', username: 'ada', password: 'pw' }));
      await run(root);

      expect(Object.fromEntries(form(tokenCalls[0]))).toMatchObject({ grant_type: 'password', username: 'ada', password: 'pw' });
      expect(authorization('http')).toBe('Bearer ACCESS-TOK');
    });

    it('credentials placed in the basic auth header are not in the form', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ credentialsPlacement: 'basic_auth_header' }));
      await run(root);

      expect(tokenCalls[0]?.headers.get('authorization')).toBe(`Basic ${Buffer.from('my-client:my-secret').toString('base64')}`);
      expect(form(tokenCalls[0]).has('client_secret')).toBe(false);
    });

    it('additional parameters of the token request go to the header, the query and the form', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({
        accessTokenUrl: 'https://idp.test/token?tenant=t1',
        additionalParameters: { token: [
          { name: 'X-Extra', value: 'h1', enabled: true, sendIn: 'headers' },
          { name: 'q', value: 'a b&c', enabled: true, sendIn: 'queryparams' },
          { name: 'audience', value: 'https://api.test/?x=1&y=2', enabled: true, sendIn: 'body' },
        ] },
      }));
      await run(root);

      expect(tokenCalls).toHaveLength(1);
      const url = new URL(tokenCalls[0]!.url);
      expect(tokenCalls[0]!.headers.get('x-extra')).toBe('h1');
      // the query the URL already has stays.
      expect(Object.fromEntries(url.searchParams)).toEqual({ tenant: 't1', q: 'a b&c' });
      expect(form(tokenCalls[0]).get('audience')).toBe('https://api.test/?x=1&y=2');
      expect(form(tokenCalls[0]).get('client_secret')).toBe('my-secret');
    });

    it('parameters of the authorization and refresh requests are not sent to get the token', async () => {
      const root = await collection(fmt);
      const only = { value: 'no', enabled: true, sendIn: 'queryparams' };
      await seed(root, fmt, oauth2Item({
        additionalParameters: { refresh: [{ name: 'again', ...only }], token: [{ name: 'yes', ...only, sendIn: 'body' }] },
      }));
      await run(root);

      expect(form(tokenCalls[0]).get('yes')).toBe('no');
      expect(`${tokenCalls[0]!.url}&${tokenCalls[0]!.body}`).not.toContain('again');
    });

    it('variables are replaced in the prefix and in the additional parameters', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({
        tokenHeaderPrefix: '{{prefix}}',
        additionalParameters: { token: [{ name: 'audience', value: '{{aud}}', enabled: true, sendIn: 'body' }] },
      }));
      await run(root, { prefix: 'DPoP', aud: 'orders' });

      expect(form(tokenCalls[0]).get('audience')).toBe('orders');
      expect(authorization('http')).toBe('DPoP ACCESS-TOK');
    });

    it('the error for a parameter that no header can hold names the one of its own request', async () => {
      const named = (name: string) => ({
        additionalParameters: { token: [{ name, value: 'v', enabled: true, sendIn: 'headers' }] },
      });
      const root = await collection(fmt);
      await seed(root, fmt, { ...oauth2Item(named('{{one}}')), name: 'A', seq: 1 }, 'a');
      await seed(root, fmt, { ...oauth2Item(named('{{two}}')), name: 'B', seq: 2 }, 'b');
      const [first, second] = results(await run(root, { one: 'bad name', two: 'bad name' }));

      expect(first.error).toContain('"{{one}}"');
      expect(second.error).toContain('"{{two}}"');
      expect(tokenCalls).toHaveLength(0);
    });

    it('a missing id_token is reported and the access token is not sent in its place', async () => {
      tokenAnswer = () => ({ access_token: 'ACCESS-TOK' });
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ tokenSource: 'id_token' }));
      const result = await run(root);

      expect(authorization('http') ?? '').not.toContain('ACCESS-TOK');
      expect(said(result)).toContain('id_token');
    });

    it('two requests that want different tokens of one answer each get their own', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, { ...oauth2Item({ tokenSource: 'access_token' }), name: 'A', seq: 1 }, 'a');
      await seed(root, fmt, { ...oauth2Item({ tokenSource: 'id_token' }), name: 'B', seq: 2 }, 'b');
      await run(root);

      expect(apiCalls.map((call) => call.headers.get('authorization'))).toEqual(['Bearer ACCESS-TOK', 'Bearer ID-TOK']);
    });

    it('two requests with one credential and different prefixes keep their prefixes', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, { ...oauth2Item({ tokenHeaderPrefix: 'One' }), name: 'A', seq: 1 }, 'a');
      await seed(root, fmt, { ...oauth2Item({ tokenHeaderPrefix: 'Two' }), name: 'B', seq: 2 }, 'b');
      await run(root);

      expect(apiCalls.map((call) => call.headers.get('authorization'))).toEqual(['One ACCESS-TOK', 'Two ACCESS-TOK']);
    });

    it('a token fetched for one audience is not used for another', async () => {
      tokenAnswer = (call) => ({ access_token: `TOK-${form(call).get('audience')}` });
      const root = await collection(fmt);
      const audience = (value: string) => ({
        additionalParameters: { token: [{ name: 'audience', value, enabled: true, sendIn: 'body' }] },
      });
      await seed(root, fmt, { ...oauth2Item(audience('one')), name: 'A', seq: 1 }, 'a');
      await seed(root, fmt, { ...oauth2Item(audience('two')), name: 'B', seq: 2 }, 'b');
      await run(root);

      expect(apiCalls.map((call) => call.headers.get('authorization'))).toEqual(['Bearer TOK-one', 'Bearer TOK-two']);
    });

    it('two requests with the same oauth2 fields share one token request', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, { ...oauth2Item(), name: 'A', seq: 1 }, 'a');
      await seed(root, fmt, { ...oauth2Item(), name: 'B', seq: 2 }, 'b');
      await run(root);

      expect(tokenCalls).toHaveLength(1);
      expect(apiCalls).toHaveLength(2);
    });

    describe('a request with autoFetchToken false', () => {
      const OFF = { autoFetchToken: false };
      const pair = async (first: Record<string, unknown>, second: Record<string, unknown>): Promise<any> => {
        const root = await collection(fmt);
        await seed(root, fmt, { ...oauth2Item(first), name: 'A', seq: 1 }, 'a');
        await seed(root, fmt, { ...oauth2Item(second), name: 'B', seq: 2 }, 'b');
        return run(root);
      };
      const sent = () => apiCalls.map((call) => call.headers.get('authorization'));

      it('sends the token an earlier request of its group fetched, without a warning', async () => {
        const [, second] = results(await pair({}, OFF));

        expect(tokenCalls).toHaveLength(1);
        expect(sent()).toEqual(['Bearer ACCESS-TOK', 'Bearer ACCESS-TOK']);
        expect((second.warnings ?? []).join()).not.toContain('autoFetchToken');
      });

      it('sends the token of a request that names the same parameter through a variable', async () => {
        const named = (name: string) => ({
          additionalParameters: { token: [{ name, value: 'one', enabled: true, sendIn: 'body' }] },
        });
        const root = await collection(fmt);
        await seed(root, fmt, { ...oauth2Item(named('{{parameter}}')), name: 'A', seq: 1 }, 'a');
        await seed(root, fmt, { ...oauth2Item({ ...OFF, ...named('audience') }), name: 'B', seq: 2 }, 'b');
        await run(root, { parameter: 'audience' });

        expect(form(tokenCalls[0]).get('audience')).toBe('one');
        expect(sent()).toEqual(['Bearer ACCESS-TOK', 'Bearer ACCESS-TOK']);
      });

      it('sends the token of a request that spells the same header in other letter case', async () => {
        const named = (name: string) => ({
          additionalParameters: { token: [{ name, value: 'one', enabled: true, sendIn: 'headers' }] },
        });
        await pair(named('X-Tenant'), { ...OFF, ...named('x-tenant') });

        expect(sent()).toEqual(['Bearer ACCESS-TOK', 'Bearer ACCESS-TOK']);
      });

      it('does not send the token of a request whose body parameter differs in letter case', async () => {
        const named = (name: string) => ({
          additionalParameters: { token: [{ name, value: 'one', enabled: true, sendIn: 'body' }] },
        });
        await pair(named('Tenant'), { ...OFF, ...named('tenant') });

        expect(sent()).toEqual(['Bearer ACCESS-TOK', null]);
      });

      it('does not keep a later request from fetching the token', async () => {
        await pair(OFF, {});

        expect(tokenCalls).toHaveLength(1);
        expect(sent()).toEqual([null, 'Bearer ACCESS-TOK']);
      });

      it('does not send the token of another client', async () => {
        const [, second] = results(await pair({}, { ...OFF, clientId: 'other' }));

        expect(sent()).toEqual(['Bearer ACCESS-TOK', null]);
        expect((second.warnings ?? []).join()).toContain('autoFetchToken');
      });

      it('is sent without a token when the earlier fetch failed', async () => {
        tokenAnswer = () => ({ error: 'invalid_client' });
        const [, second] = results(await pair({}, OFF));

        expect(tokenCalls).toHaveLength(1);
        expect(sent()).toEqual([null]);
        expect((second.warnings ?? []).join()).toContain('autoFetchToken');
      });

      it('is refused when it has no access token URL, as Bruno refuses it', async () => {
        const root = await collection(fmt);
        await seed(root, fmt, oauth2Item({ ...OFF, accessTokenUrl: '' }));
        const result = await run(root);

        expect(apiCalls).toHaveLength(0);
        expect(said(result)).toContain('no access token URL');
      });
    });

    it.each(['authorization_code', 'implicit'])('the %s grant sends no token request and the warning names it', async (grantType) => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ grantType, authorizationUrl: 'https://idp.test/auth', callbackUrl: 'https://app.test/cb' }));
      const result = await run(root);

      expect(tokenCalls).toHaveLength(0);
      expect(said(result)).toContain(grantType);
    });

    it('the fetched token and the client secret are not in the result of a run', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ tokenHeaderPrefix: 'JWT', tokenSource: 'id_token' }));
      const result = await run(root);

      expect(authorization('http')).toBe('JWT ID-TOK');
      expect(JSON.stringify(result)).not.toMatch(/ID-TOK|ACCESS-TOK|my-secret/);
    });

    it('a request that write_request wrote gets its token', async () => {
      const root = await collection(fmt);
      await create(root, 'http', { type: 'oauth2', config: { ...CC, tokenHeaderPrefix: 'JWT', tokenSource: 'id_token' } });
      await run(root);

      expect(form(tokenCalls[0]).get('client_id')).toBe('my-client');
      expect(authorization('http')).toBe('JWT ID-TOK');
    });

    it('write_request with only the required fields and a prefix sends that prefix', async () => {
      const root = await collection(fmt);
      const { grantType, accessTokenUrl, clientId, clientSecret } = CC;
      await create(root, 'http', { type: 'oauth2', config: { grantType, accessTokenUrl, clientId, clientSecret, tokenHeaderPrefix: 'JWT' } });
      await run(root);

      expect(authorization('http')).toBe('JWT ACCESS-TOK');
    });

    it('write_request with only the required fields sends a Bearer token', async () => {
      // A file with no prefix sends `Bearer` today, and it is Bruno's usual prefix.
      const root = await collection(fmt);
      const { grantType, accessTokenUrl, clientId, clientSecret } = CC;
      await create(root, 'http', { type: 'oauth2', config: { grantType, accessTokenUrl, clientId, clientSecret } });
      await run(root);

      expect(authorization('http')).toBe('Bearer ACCESS-TOK');
    });

    it('a digest request that write_request wrote answers the challenge', async () => {
      apiAnswer = (call) => (call.headers.has('authorization')
        ? {}
        : { status: 401, headers: { 'www-authenticate': 'Digest realm="r", nonce="n", qop="auth", algorithm=MD5' } });
      const root = await collection(fmt);
      await create(root, 'http', { type: 'digest', config: { username: 'ada', password: 'pw' } });
      const result = await run(root);

      expect(apiCalls).toHaveLength(2);
      expect(apiCalls[1]!.headers.get('authorization')).toMatch(/^Digest .*username="ada"/);
      expect(results(result)[0].status).toBe(200);
    });
  });

  it('a request whose token a header cannot hold is not sent, and the error does not show the token', async () => {
    const root = await collection('yml');
    await seed(root, 'yml', oauth2Item({ tokenSource: 'access_token' }));
    tokenAnswer = () => ({ access_token: 'ACCESS-T\u0142K' });
    const result = await run(root);

    expect(apiCalls).toHaveLength(0);
    expect(results(result)[0]).toMatchObject({
      status: 0, error: expect.stringContaining('the token of the oauth2 auth has a character that a header cannot hold'),
    });
    expect(JSON.stringify(result)).not.toContain('ACCESS-T');
  });

  it.each([['12345', '12345'], ['true', 'true'], ['[a, 1]', 'a,1'], ['', '']])(
    'a digest password written as %s in a .yml file answers the challenge as its text', async (written, password) => {
      const root = await collection('yml');
      await seedText(root, 'yml', ['info:', '  name: r', '  type: http', 'http:', '  method: GET', '  url: https://api.test/x',
        '  auth:', '    type: digest', '    username: ada', `    password: ${written}`, ''].join('\n'));
      apiAnswer = (call) => (call.headers.has('authorization') ? {}
        : { status: 401, headers: { 'www-authenticate': 'Digest realm="r", nonce="n"' } });
      await run(root);
      const md5 = (text: string): string => createHash('md5').update(text).digest('hex');
      const response = md5(`${md5(`ada:r:${password}`)}:n:${md5('GET:/x')}`);
      expect(apiCalls.at(-1)!.headers.get('authorization')).toContain(`response="${response}"`);
    },
  );

  it('a disabled additional parameter of a .bru file is not sent', async () => {
    const root = await collection('bru');
    await seed(root, 'bru', oauth2Item({ additionalParameters: { token: [
      { name: 'on', value: '1', enabled: true, sendIn: 'body' },
      { name: 'off', value: '1', enabled: false, sendIn: 'body' },
      { name: 'offq', value: '1', enabled: false, sendIn: 'queryparams' },
    ] } }));
    await run(root);

    expect(form(tokenCalls[0]).get('on')).toBe('1');
    expect(form(tokenCalls[0]).has('off')).toBe(false);
    expect(tokenCalls[0]!.url).not.toContain('offq');
  });

  it('a flat .yml oauth2 block still gets its token', async () => {
    const root = await collection('yml');
    await seedText(root, 'yml', [
      'info:', '  name: Flat', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/items',
      '  auth:', '    type: oauth2', '    grantType: client_credentials', '    accessTokenUrl: https://idp.test/token',
      '    clientId: flat-id', '    clientSecret: flat-secret', '',
    ].join('\n'));
    await run(root);

    expect(form(tokenCalls[0]).get('client_secret')).toBe('flat-secret');
    expect(authorization('http')).toBe('Bearer ACCESS-TOK');
  });

  it.each([['yes', 1], ['1', 1], ['"{{auto}}"', 1], ['false', 0], ['"false"', 0], ['0', 0], ['0.0', 0], ['""', 0], ['', 0], ['null', 0]])(
    'autoFetchToken: %s in a .yml file written by hand makes %i token requests, also after an edit of the auth',
    async (written, count) => {
      const root = await collection('yml');
      const path = await seedText(root, 'yml', [
        'info:', '  name: Hand', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/items',
        '  auth:', '    type: oauth2', '    flow: client_credentials', '    accessTokenUrl: https://idp.test/token',
        '    credentials:', '      clientId: my-client', '    settings:', `      autoFetchToken: ${written}`, '',
      ].join('\n'));
      await run(root);

      expect(tokenCalls).toHaveLength(count);
      expect(apiCalls).toHaveLength(1);

      await edit(path, { auth: { type: 'oauth2', config: { scope: 'write' } } });
      await run(root);

      expect(tokenCalls).toHaveLength(count * 2);
      expect(apiCalls).toHaveLength(2);
    },
  );

  describe('a file that names no prefix sends the same header before and after an edit', () => {
    // Bruno's `.bru` reader gives `''` for the missing line, which is the bare token.
    // Its `.yml` reader gives nothing, and there the prefix is `Bearer`.
    const SOURCES: Array<[string, Fmt, string]> = [
      ['.bru', 'bru', [
        'meta {', '  name: Min', '  type: http', '  seq: 1', '}', '', 'get {', '  url: https://api.test/items', '  body: none',
        '  auth: oauth2', '}', '', 'auth:oauth2 {', '  grant_type: client_credentials', '  access_token_url: https://idp.test/token',
        '  client_id: id', '  client_secret: s', '}', '',
      ].join('\n')],
      ['.yml', 'yml', [
        'info:', '  name: Min', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/items', '  auth:',
        '    type: oauth2', '    flow: client_credentials', '    accessTokenUrl: https://idp.test/token', '    credentials:',
        '      clientId: id', '      clientSecret: s', '',
      ].join('\n')],
    ];

    it.each(SOURCES.flatMap(([label, fmt, text]): Array<[string, string, Fmt, string, any]> => [
      [label, 'the name', fmt, text, { name: 'Renamed' }],
      [label, 'the oauth2 scope', fmt, text, { auth: { type: 'oauth2', config: { scope: 'new' } } }],
    ]))('%s, edit of %s', async (_label, _what, fmt, text, updates) => {
      const root = await collection(fmt);
      const path = await seedText(root, fmt, text);
      const sent = fmt === 'bru' ? 'ACCESS-TOK' : 'Bearer ACCESS-TOK';
      await run(root);
      await edit(path, updates);
      await run(root);

      expect(apiCalls.map((call) => call.headers.get('authorization'))).toEqual([sent, sent]);
    });
  });

  describe('auth inherited from a root that Bruno wrote', () => {
    const inherited = {
      ...CC, tokenHeaderPrefix: 'JWT', tokenSource: 'id_token',
      additionalParameters: { token: [
        { name: 'audience', value: 'api', enabled: true, sendIn: 'body' },
        { name: 'X-Extra', value: 'h1', enabled: true, sendIn: 'headers' },
        { name: 'q', value: '1', enabled: true, sendIn: 'queryparams' },
      ] },
    };
    const ROOTS: Array<[string, Fmt, string, 'collection' | 'folder', string]> = [
      ['collection.bru', 'bru', 'collection', 'collection', 'seeded'],
      ['folder.bru', 'bru', 'sub/folder', 'folder', 'sub/seeded'],
      ['opencollection.yml', 'yml', 'opencollection', 'collection', 'seeded'],
      ['folder.yml', 'yml', 'sub/folder', 'folder', 'sub/seeded'],
    ];
    const setUp = async (fmt: Fmt, file: string, level: 'collection' | 'folder', request: string, kind: Kind) => {
      const root = await collection(fmt);
      await seedText(root, fmt, brunoRoot(fmt, level, oauth2Auth(inherited)), file);
      await seed(root, fmt, brunoItem(kind, { mode: 'inherit' }), request);
      return root;
    };

    describe.each(ROOTS)('%s', (_name, fmt, file, level, request) => {
      it.each<Kind>(['http', 'ws', 'grpc'])('a %s request gets the token, prefix and source of the root', async (kind) => {
        await run(await setUp(fmt, file, level, request, kind));

        expect(form(tokenCalls[0]).get('client_secret')).toBe('my-secret');
        expect(authorization(kind)).toBe('JWT ID-TOK');
      });

      it('the additional parameters of the root are sent', async () => {
        await run(await setUp(fmt, file, level, request, 'http'));

        expect(form(tokenCalls[0]).get('audience')).toBe('api');
        expect(tokenCalls[0]!.headers.get('x-extra')).toBe('h1');
        expect(new URL(tokenCalls[0]!.url).searchParams.get('q')).toBe('1');
      });
    });

    it('a disabled additional parameter of collection.bru is not sent', async () => {
      const root = await collection('bru');
      const auth = oauth2Auth({ ...CC, additionalParameters: { token: [
        { name: 'on', value: '1', enabled: true, sendIn: 'body' }, { name: 'off', value: '1', enabled: false, sendIn: 'body' },
      ] } });
      await seedText(root, 'bru', brunoRoot('bru', 'collection', auth), 'collection');
      await seed(root, 'bru', brunoItem('http', { mode: 'inherit' }));
      await run(root);

      expect(form(tokenCalls[0]).get('on')).toBe('1');
      expect(form(tokenCalls[0]).has('off')).toBe(false);
    });
  });

  describe('a token header prefix that is unusual', () => {
    const withPrefix = (yaml: string, kind: Kind = 'http'): string => {
      const text = brunoText('yml', oauth2Item({ tokenHeaderPrefix: 'JWT' }, kind));
      const changed = text.replace(/header: JWT/, () => `header: ${yaml}`);
      if (changed === text) throw new Error('the fixture has no prefix to replace');
      return changed;
    };

    it.each([['true', 'true'], ['12', '12'], ['~', ''], ['""', '']])(
      'an unquoted %s does not break the run', async (yaml, prefix) => {
        const root = await collection('yml');
        await seedText(root, 'yml', withPrefix(yaml));
        const result = await run(root);

        expect(said(result)).not.toMatch(/TypeError|is not a function|Cannot read/);
        const sent = authorization('http');
        // An empty prefix is `Bearer` or nothing: Bruno itself differs by format.
        if (prefix) expect(sent).toBe(`${prefix} ACCESS-TOK`);
        else expect(['ACCESS-TOK', 'Bearer ACCESS-TOK']).toContain(sent);
      },
    );

    it.each([['an empty text', '""'], ['null', '~'], ['no value', '']])(
      'an edit of the name does not change what a prefix with %s sends', async (_label, yaml) => {
        const root = await collection('yml');
        const path = await seedText(root, 'yml', withPrefix(yaml));
        await run(root);
        await edit(path, { name: 'Renamed' });
        await run(root);

        expect(apiCalls).toHaveLength(2);
        expect(apiCalls[0]!.headers.get('authorization')).toContain('ACCESS-TOK');
        expect(apiCalls[1]!.headers.get('authorization')).toBe(apiCalls[0]!.headers.get('authorization'));
      },
    );

    it.each<[Kind, string, string, Record<string, string> | undefined]>([
      ['http', 'in the file', '"JWT\\nX"', undefined],
      ['http', 'in a variable', '"{{prefix}}"', { prefix: 'JWT\r\nX-Injected: 1' }],
      ['grpc', 'in the file', '"JWT\\nX"', undefined],
      ['ws', 'in the file', '"JWT\\nX"', undefined],
    ])('%s: a line break %s does not show the token in the result', async (kind, _label, yaml, variables) => {
      const root = await collection('yml');
      await seedText(root, 'yml', withPrefix(yaml, kind));
      const result = await run(root, variables);

      // Guard: the token was fetched, so there was something to leak.
      expect(tokenCalls).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('ACCESS-TOK');
      expect(apiCalls[0]?.headers.has('x-injected') ?? false).toBe(false);
      // Sent without the prefix, or not sent: in both cases the user must hear of it.
      expect(said(result)).not.toBe('');
    });
  });
});

describe('a GraphQL request that gets another body is sent as an HTTP request', () => {
  it.each(FORMATS)('the new body goes on the wire and the query does not (.%s)', async (fmt) => {
    const root = await collection(fmt);
    const path = await seed(root, fmt, brunoItem('graphql', { mode: 'none' }));
    await edit(path, { body: { type: 'json', content: '{"a":1}' } });
    await run(root);

    expect(JSON.parse(apiCalls[0]!.body!)).toEqual({ a: 1 });
    expect(apiCalls[0]!.method).toBe('POST');
  });
});

describe('a run after auth none or body none sends neither', () => {
  it.each<[Kind, Fmt]>([['http', 'bru'], ['http', 'yml'], ['graphql', 'bru'], ['graphql', 'yml'], ['ws', 'yml'], ['grpc', 'yml']])(
    'auth none: a %s request in .%s goes out with no credential', async (kind, fmt) => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem(kind, { mode: 'basic', basic: { username: 'ada', password: 'pw' } }));
      await edit(path, { auth: { type: 'none', config: {} } });
      await run(root);

      expect(apiCalls.length + dials.length + grpcCalls.length).toBe(1);
      expect(authorization(kind)).toBeUndefined();
    },
  );

  it.each<[Kind, Fmt]>([['http', 'bru'], ['http', 'yml'], ['graphql', 'bru'], ['graphql', 'yml']])(
    'body none: a %s request in .%s goes out with no body', async (kind, fmt) => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem(kind, { mode: 'none' }));
      await edit(path, { body: { type: 'none' } });
      await run(root);

      expect(apiCalls).toHaveLength(1);
      expect(apiCalls[0]!.body ?? '').toBe('');
    },
  );
});

describe('a token that the file wants in the URL goes in the header, with a warning', () => {
  describe.each<[Kind, Fmt]>([
    ['http', 'bru'], ['http', 'yml'], ['graphql', 'yml'], ['ws', 'bru'], ['ws', 'yml'], ['grpc', 'bru'], ['grpc', 'yml'],
  ])('%s in .%s', (kind, fmt) => {
    it('the header has the token, the URL does not, and the result warns', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({ tokenPlacement: 'url', tokenQueryKey: 'tkn' }, kind));
      const result = await run(root);

      expect(authorization(kind)).toBe('Bearer ACCESS-TOK');
      for (const { url } of [...apiCalls, ...dials]) expect(url).not.toMatch(/ACCESS-TOK|tkn/);
      expect(results(result)[0].warnings ?? []).not.toHaveLength(0);
      expect(JSON.stringify(result)).not.toContain('ACCESS-TOK');
    });

    it('a token placed in the header gives no warning', async () => {
      const root = await collection(fmt);
      await seed(root, fmt, oauth2Item({}, kind));
      const result = await run(root);

      expect(authorization(kind)).toBe('Bearer ACCESS-TOK');
      expect(results(result)[0].warnings ?? []).toHaveLength(0);
    });
  });
});

describe('a payload written as YAML data keeps its numbers as numbers', () => {
  const asData = (kind: Kind, value: string): string => {
    const text = brunoText('yml', brunoItem(kind, { mode: 'none' }));
    const changed = kind === 'ws'
      ? text.replace(/data: .*$/m, () => `data: ${value}`)
      : text.replace(/^( +)message: '?"?\{.*$/m, (_all, indent) => `${indent}message: ${value}`);
    if (changed === text) throw new Error('the fixture has no payload to replace');
    return changed;
  };

  it.each([['a list', '[1.10, 2]', [1.1, 2]], ['a mapping', '{ price: 1.10, n: 7 }', { price: 1.1, n: 7 }]])(
    'a WebSocket message that is %s, before and after an unrelated edit', async (_label, yaml, expected) => {
      const root = await collection('yml');
      const path = await seedText(root, 'yml', asData('ws', yaml));
      await run(root);
      await edit(path, { name: 'Renamed' });
      await run(root);

      expect(frames.map((frame) => JSON.parse(frame))).toEqual([expected, expected]);
    },
  );

  it('a gRPC message that is a mapping, before and after an unrelated edit', async () => {
    const root = await collection('yml');
    const proto = join(root, 'protos', 'greet.proto');
    await fs.writeFile(proto, (await read(proto)).replace('string text = 1;', 'string text = 1; double price = 2;'));
    const path = await seedText(root, 'yml', asData('grpc', '{ text: hi, price: 1.10 }'));
    await run(root);
    await edit(path, { name: 'Renamed' });
    await run(root);

    expect(grpcCalls.map((call) => call.payload)).toEqual([{ text: 'hi', price: 1.1 }, { text: 'hi', price: 1.1 }]);
  });
});
