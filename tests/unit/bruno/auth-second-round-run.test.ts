/**
 * What a run sends, or refuses to send, for the oauth2 auth a file holds.
 * `fetch`, `ws` and gRPC are fakes; the files are written by Bruno's packages,
 * or as text where Bruno's writer cannot make them.
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
  McpServer: jest.fn().mockImplementation(() => {
    const tools = new Map();
    return {
      registerTool: (name: string, config: unknown, handler: unknown) => { tools.set(name, { config, handler }); },
      connect: jest.fn(),
      _tools: tools,
    };
  }),
}));
jest.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: jest.fn() }));
// No `addresses`: with them the executor pins a connection and does not use the fake `fetch`.
jest.mock('../../../src/bruno/url-validator', () => ({
  ...jest.requireActual('../../../src/bruno/url-validator'),
  validateUrl: jest.fn(async (url: string) => ({ valid: true, normalisedUrl: url })),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));
jest.mock('ws', () => require('../../helpers/fake-transports').fakeWs);
jest.mock('@grpc/grpc-js', () => require('../../helpers/fake-transports').fakeGrpc);

import { BrunoMcpServer } from '../../../src/server';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { TestRunner } from '../../../src/bruno/test-runner';
import { authorizations, fakeFetch, resetWire, sentCount, wire } from '../../helpers/fake-transports';
import { toolCalls } from '../../helpers/tool-calls';
import {
  type Fmt, type Kind, brunoItem, brunoRoot, cleanUp, collection, oauth2Auth, seed, seedText,
} from '../../helpers/bruno-files';

(global as any).fetch = jest.fn(fakeFetch);
beforeEach(resetWire);
afterAll(cleanUp);

const { ok } = toolCalls(new BrunoMcpServer());

const CC = {
  grantType: 'client_credentials', accessTokenUrl: 'https://idp.test/token', clientId: 'my-client', clientSecret: 'my-secret',
  scope: 'read', credentialsPlacement: 'body', tokenSource: 'access_token', tokenPlacement: 'header', tokenHeaderPrefix: 'Bearer',
  autoFetchToken: true, autoRefreshToken: false,
};
const item = (kind: Kind, over: Record<string, unknown> = {}) => brunoItem(kind, oauth2Auth({ ...CC, ...over }));
const run = (root: string, variables: Record<string, string> = {}): Promise<any> =>
  RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, variables } as any);
const first = (result: any): any => result.groups[0].results[0];
const form = (): Record<string, string> => Object.fromEntries(new URLSearchParams(wire.tokenCalls[0]?.body));

const TRANSPORTS: Array<[Kind, Fmt]> = [['http', 'bru'], ['ws', 'yml'], ['grpc', 'bru']];

/** The request stayed home and the run says so, without the token. */
function expectNotSent(result: any, secret: string): void {
  // Guard: the token was fetched, so there was something to send and to leak.
  expect(wire.tokenCalls).toHaveLength(1);
  expect(sentCount()).toBe(0);
  expect(first(result)).toMatchObject({ status: 0, error: expect.stringMatching(/\S/) });
  expect(result.summary).toMatchObject({ total: 1, passed: 0, failed: 1 });
  expect(JSON.stringify(result)).not.toContain(secret);
}

describe('a credential that cannot go in a header stops the request', () => {
  it.each(TRANSPORTS)('%s in .%s: a token with a line break inside', async (kind, fmt) => {
    const root = await collection(fmt);
    await seed(root, fmt, item(kind));
    wire.tokenAnswer = { access_token: 'S3CRET\nTOKEN' };

    expectNotSent(await run(root), 'S3CRET');
  });

  it.each(TRANSPORTS)('%s in .%s: a prefix with a line break inside', async (kind, fmt) => {
    const root = await collection(fmt);
    await seed(root, fmt, item(kind, { tokenHeaderPrefix: '{{prefix}}' }));

    expectNotSent(await run(root, { prefix: 'JWT\r\nX-Injected: 1' }), 'ACCESS-TOK');
  });

  it('a token with a letter outside Latin-1', async () => {
    const root = await collection('yml');
    await seed(root, 'yml', item('http'));
    wire.tokenAnswer = { access_token: 'S3CRET\u20ac' };

    expectNotSent(await run(root), 'S3CRET');
  });

  it.each([['a Latin-1 letter', 'S3CRET\u00f6'], ['an inner tab', 'S3CRET\tX']])(
    'gRPC metadata cannot hold %s', async (_label, token) => {
      const root = await collection('yml');
      await seed(root, 'yml', item('grpc'));
      wire.tokenAnswer = { access_token: token };

      expectNotSent(await run(root), 'S3CRET');
    },
  );

  it('a token of only spaces, which would leave the header without a credential', async () => {
    const root = await collection('yml');
    await seed(root, 'yml', item('http'));
    wire.tokenAnswer = { access_token: ' \n' };
    const result = await run(root);

    expect(sentCount()).toBe(0);
    expect(first(result)).toMatchObject({ status: 0, error: expect.stringMatching(/\S/) });
  });

  it('the token of an inherited credential', async () => {
    const root = await collection('bru');
    await seedText(root, 'bru', brunoRoot('bru', 'collection', oauth2Auth(CC)), 'collection');
    await seed(root, 'bru', brunoItem('http', { mode: 'inherit' }));
    wire.tokenAnswer = { access_token: 'S3CRET\nTOKEN' };

    expectNotSent(await run(root), 'S3CRET');
  });

  it('a token that the file wants in the URL, which a run puts in the header', async () => {
    const root = await collection('bru');
    await seed(root, 'bru', item('http', { tokenPlacement: 'url', tokenQueryKey: 'tkn' }));
    wire.tokenAnswer = { access_token: 'S3CRET\nTOKEN' };

    expectNotSent(await run(root), 'S3CRET');
  });
});

describe('a token that can go in a header is sent', () => {
  it.each(TRANSPORTS)('%s in .%s: without the spaces and line breaks around it', async (kind, fmt) => {
    const root = await collection(fmt);
    await seed(root, fmt, item(kind));
    wire.tokenAnswer = { access_token: ' \r\nACCESS-TOK \n' };
    const result = await run(root);

    expect(authorizations()).toEqual(['Bearer ACCESS-TOK']);
    expect(first(result).error).toBeUndefined();
  });

  it.each<[Kind, string, string]>([
    ['http', 'a Latin-1 letter', 'T\u00f6K'], ['http', 'an inner tab', 'A\tB'],
    ['ws', 'a Latin-1 letter', 'T\u00f6K'], ['ws', 'an inner tab', 'A\tB'],
  ])('%s: with %s', async (kind, _label, token) => {
    const root = await collection('yml');
    await seed(root, 'yml', item(kind));
    wire.tokenAnswer = { access_token: token };
    await run(root);

    expect(authorizations()).toEqual([`Bearer ${token}`]);
  });

  it('gRPC: with the first and the last character that metadata takes', async () => {
    const root = await collection('yml');
    await seed(root, 'yml', item('grpc'));
    wire.tokenAnswer = { access_token: 'A !~B' };
    await run(root);

    expect(authorizations()).toEqual(['Bearer A !~B']);
  });
});

/** A `.yml` request by hand, with the given lines as its auth block. */
const byHand = (auth: string[]): string => [
  'info:', '  name: Hand', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/items', '  auth:',
  ...auth.map((line) => `    ${line}`), '',
].join('\n');

it('an additional parameter with disabled: true in a .yml file is sent, as Bruno reads it', async () => {
  const root = await collection('yml');
  await seedText(root, 'yml', byHand([
    'type: oauth2', 'flow: client_credentials', 'accessTokenUrl: https://idp.test/token',
    'credentials:', '  clientId: id', '  clientSecret: s',
    'additionalParameters:', '  accessTokenRequest:', '    - name: audience', '      value: api', '      placement: body', '      disabled: true',
  ]));
  await run(root);

  expect(form()).toMatchObject({ audience: 'api' });
});

describe('a .yml oauth2 block with a flow and the client written flat', () => {
  const FLAT = [
    'type: oauth2', 'flow: client_credentials', 'accessTokenUrl: https://idp.test/token', 'clientId: flat-id', 'clientSecret: flat-secret',
  ];

  it('sends the client in the token request', async () => {
    const root = await collection('yml');
    await seedText(root, 'yml', byHand(FLAT));
    await run(root);

    expect(form()).toMatchObject({ client_id: 'flat-id', client_secret: 'flat-secret' });
  });

  it('still sends the client after an edit of the scope', async () => {
    const root = await collection('yml');
    const filePath = await seedText(root, 'yml', byHand(FLAT));
    await ok('write_request', { filePath, auth: { type: 'oauth2', config: { scope: 'new' } } });
    await run(root);

    expect(form()).toMatchObject({ client_id: 'flat-id', client_secret: 'flat-secret', scope: 'new' });
  });

  it('a nested value wins over a flat one, and a flat one fills what is missing', async () => {
    const root = await collection('yml');
    await seedText(root, 'yml', byHand([...FLAT, 'credentials:', '  clientId: nested-id']));
    await run(root);

    expect(form()).toMatchObject({ client_id: 'nested-id', client_secret: 'flat-secret' });
  });
});

it('a token request that fails names the additional parameter as the file has it', async () => {
  const root = await collection('bru');
  await seed(root, 'bru', item('http', {
    additionalParameters: { token: [{ name: '{{secret}}', value: 'v', enabled: true, sendIn: 'headers' }] },
  }));
  const text = JSON.stringify(await run(root, { secret: 'S3CRET VALUE' }));

  expect(wire.tokenCalls).toHaveLength(0);
  expect(text).toContain('{{secret}}');
  expect(text).not.toContain('S3CRET VALUE');
});

// With a type in `info`, two blocks are a contradiction and the file is not parsed at all.
it('a .yml request without a type that has an http and a grpc block runs as http', async () => {
  const root = await collection('yml');
  await seedText(root, 'yml', [
    'info:', '  name: Both',
    'grpc:', '  url: grpc://api.test:50051', '  method: /greet.Greeter/Hello', '  protoFilePath: protos/greet.proto',
    'http:', '  method: GET', '  url: https://api.test/items', '  auth:', '    type: bearer', '    token: http-token', '',
  ].join('\n'));
  await run(root);

  expect(wire.apiCalls.map(({ url }) => url)).toEqual(['https://api.test/items']);
  expect(authorizations()).toEqual(['Bearer http-token']);
});
