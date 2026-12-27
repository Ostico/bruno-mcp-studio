/**
 * What `write_request` and the script tools store for the auth of a request,
 * and what they refuse. Files are written and read back by Bruno's packages.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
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

import { join } from 'path';
import { BrunoMcpServer } from '../../../src/server';
import { toolCalls } from '../../helpers/tool-calls';
import {
  FORMATS, FULL_OAUTH2, URLS, type Fmt, type Kind,
  brunoAuth, brunoItem, brunoRead, brunoText, cleanUp, collection, oauth2Auth, read, seed, seedText, tree, withoutUids,
} from '../../helpers/bruno-files';

afterAll(cleanUp);

const { attempt, ok, view } = toolCalls(new BrunoMcpServer());

const CC = FULL_OAUTH2.client_credentials!;
const http = { method: 'GET', url: URLS.http };
const parameter = (name: string, value: string, more: Record<string, unknown> = {}) =>
  ({ name, value, sendIn: 'body', enabled: true, ...more });
const digest = (username: string, password: string) => ({ mode: 'digest', digest: { username, password } });
/** The extra parameters Bruno reads from a file. */
const parameters = async (fmt: Fmt, path: string): Promise<any> =>
  withoutUids(brunoAuth(fmt, await read(path)).config.additionalParameters ?? {});

/** An edit that must be refused and must leave the file as it was. */
async function refusedEdit(filePath: string, auth: unknown): Promise<string> {
  const before = await read(filePath);
  const { refused, text } = await attempt('write_request', { filePath, auth });
  expect({ refused, unchanged: await read(filePath) === before }).toEqual({ refused: true, unchanged: true });
  return text;
}

describe('a .bru file with a value of several lines that Bruno wrote', () => {
  const PEM = '-----BEGIN PRIVATE KEY-----\nMIIabc\nMIIdef\n-----END PRIVATE KEY-----';
  const OAUTH1 = { mode: 'oauth1', oauth1: {
    consumerKey: 'ck', consumerSecret: 'cs', accessToken: 'at', accessTokenSecret: 'ats', callbackUrl: '', verifier: '',
    signatureMethod: 'RSA-SHA1', privateKey: PEM, privateKeyType: 'text', timestamp: '', nonce: '', version: '1.0', realm: '',
    placement: 'header', includeBodyHash: false,
  } };
  const PARAMETER = oauth2Auth({ ...CC, additionalParameters: { token: [parameter('claims', '{\n  "a": 1\n}')] } });
  const EDITS: Array<[string, (path: string) => Promise<string>, (text: string) => void]> = [
    ['an edit of the url', (filePath) => ok('write_request', { filePath, url: 'https://changed.test' }),
      (text) => expect(text).toContain('https://changed.test')],
    ['adding a script', (path) => ok('add_test_script', { bruFilePath: path, scriptType: 'pre-request', script: 'const added = 1;' }),
      (text) => expect(text).toContain('const added = 1;')],
    ['removing a script', (path) => ok('remove_script', { bruFilePath: path, scriptType: 'tests' }),
      (text) => expect(text).not.toContain('test("old"')],
  ];

  describe.each(EDITS)('%s keeps', (_label, change, happened) => {
    it.each<[string, Kind, any]>([
      ['the private key', 'http', OAUTH1], ['the additional parameter', 'http', PARAMETER], ['the additional parameter', 'ws', PARAMETER],
    ])('%s (%s)', async (_what, kind, auth) => {
      const path = await seed(await collection('bru'), 'bru', brunoItem(kind, auth, { tests: 'test("old", function() {});' }));
      const before = brunoAuth('bru', await read(path));
      expect(JSON.stringify(before.config)).toContain('\\n');
      await change(path);

      expect(brunoAuth('bru', await read(path))).toEqual(before);
      happened(await read(path));
    });
  });
});

describe('a caller gives a value of several lines for a .bru file', () => {
  const VALUE = '{\n  "a": 1,\n\n  "b": 2\n}';

  it('an additional parameter is stored, in a new request and in an edit', async () => {
    const root = await collection('bru');
    const config = { ...CC, additionalParameters: { token: [parameter('claims', VALUE)] } };
    await ok('write_request', { collectionPath: root, name: 'made', ...http, auth: { type: 'oauth2', config } });
    const path = await seed(root, 'bru', brunoItem('http', oauth2Auth(CC)));
    await ok('write_request', { filePath: path, auth: { type: 'oauth2', config: { additionalParameters: config.additionalParameters } } });

    for (const file of [join(root, 'made.bru'), path]) {
      expect(await parameters('bru', file)).toEqual({ token: [parameter('claims', VALUE)] });
    }
  });

  it.each<[string, any, any]>([
    ['token', { mode: 'bearer', bearer: { token: 'old' } }, { type: 'bearer', config: { token: 'S3CRET\nx' } }],
    ['password', digest('ada', 'old'), { type: 'digest', config: { password: 'S3CRET\r\nx' } }],
    ['clientSecret', oauth2Auth(CC), { type: 'oauth2', config: { clientSecret: 'S3CRET\nx' } }],
    ['name', oauth2Auth(CC), { type: 'oauth2', config: { additionalParameters: { token: [parameter('S3CRET\nx', 'v')] } } }],
  ])('the field %s is refused by its name and without its value', async (field, stored, auth) => {
    const text = await refusedEdit(await seed(await collection('bru'), 'bru', brunoItem('http', stored)), auth);

    expect(text).toContain(field);
    expect(text).not.toContain('S3CRET');
  });

  it("an additional parameter with ''' in it is refused: Bruno writes it as a file that Bruno cannot open", async () => {
    const value = "S3CRET\n'''\nx";
    const written = brunoText('bru', brunoItem('http', oauth2Auth({ ...CC, additionalParameters: { token: [parameter('claims', value)] } })));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => brunoRead('bru', written)).toThrow();
    quiet.mockRestore();

    const path = await seed(await collection('bru'), 'bru', brunoItem('http', oauth2Auth(CC)));
    const text = await refusedEdit(path, { type: 'oauth2', config: { additionalParameters: { token: [parameter('claims', value)] } } });
    expect(text).toContain('value');
    expect(text).not.toContain('S3CRET');
  });
});

describe('an additional parameter that is switched off', () => {
  const off = { type: 'oauth2', config: { ...CC, additionalParameters: { token: [parameter('audience', 'S3CRET', { enabled: false })] } } };

  it('is refused for a .yml request, new or stored', async () => {
    const root = await collection('yml');
    const text = await refusedEdit(await seed(root, 'yml', brunoItem('http', oauth2Auth(CC))), off);
    expect(text).toContain('enabled');
    expect(text).not.toContain('S3CRET');

    const before = await tree(root);
    expect((await attempt('write_request', { collectionPath: root, name: 'made', ...http, auth: off })).refused).toBe(true);
    expect(await tree(root)).toEqual(before);
  });

  it('is kept in a .bru file', async () => {
    const root = await collection('bru');
    await ok('write_request', { collectionPath: root, name: 'made', ...http, auth: off });

    expect(await parameters('bru', join(root, 'made.bru'))).toEqual({ token: [parameter('audience', 'S3CRET', { enabled: false })] });
  });
});

describe('what read_request shows is accepted for the same file', () => {
  const blank = { grantType: 'password', accessTokenUrl: 'https://idp.test/token', username: 'ada', password: '', clientId: 'c', clientSecret: '' };
  const { grantType, authorizationUrl, clientId, tokenPlacement, tokenHeaderPrefix } = FULL_OAUTH2.implicit!;
  const CASES: Array<[string, Fmt, any]> = [
    ['an implicit grant, where Bruno writes autoRefreshToken', 'yml',
      oauth2Auth({ grantType, authorizationUrl, clientId, tokenPlacement, tokenHeaderPrefix, autoFetchToken: true, autoRefreshToken: true })],
    ['an implicit grant', 'bru', oauth2Auth(FULL_OAUTH2.implicit!)],
    ...FORMATS.flatMap((fmt): Array<[string, Fmt, any]> => [
      ['digest with a blank password', fmt, digest('ada', '')],
      ['bearer with a blank token', fmt, { mode: 'bearer', bearer: { token: '' } }],
      ['api-key with a blank value', fmt, { mode: 'apikey', apikey: { key: 'k', value: '', placement: 'header' } }],
      ['the password grant with a blank password and client secret', fmt,
        oauth2Auth({ ...FULL_OAUTH2.password, ...blank })],
    ]),
    ['oauth2 with a list of extra parameters that its grant does not use', 'bru', oauth2Auth({ ...CC, additionalParameters: {
      authorization: [parameter('prompt', 'login', { sendIn: 'queryparams' })], token: [parameter('audience', 'api')],
    } })],
    ['oauth2 whose credentials placement is blank', 'bru', oauth2Auth({ ...CC, credentialsPlacement: '' })],
  ];

  it.each(CASES)('%s (.%s)', async (_label, fmt, stored) => {
    const filePath = await seed(await collection(fmt), fmt, brunoItem('http', stored));
    const before = brunoAuth(fmt, await read(filePath));
    const { auth } = await view(filePath);
    await ok('write_request', { filePath, auth: { type: auth.mode === 'apikey' ? 'api-key' : auth.mode, config: auth.config ?? {} } });

    expect(brunoAuth(fmt, await read(filePath))).toEqual(before);
  });

  it('an api-key of a .bru file whose placement is blank', async () => {
    const stored = { mode: 'apikey', apikey: { key: 'k', value: 'v', placement: '' } };
    const filePath = await seed(await collection('bru'), 'bru', brunoItem('http', stored));
    const { auth } = await view(filePath);
    await ok('write_request', { filePath, auth: { type: 'api-key', config: auth.config } });

    expect(brunoAuth('bru', await read(filePath))).toMatchObject({ mode: 'apikey', config: { key: 'k', value: 'v' } });
  });

  it.each(FORMATS)('a required field that has a value cannot be made blank (.%s)', async (fmt) => {
    const root = await collection(fmt);
    const stored = await seed(root, fmt, brunoItem('http', digest('ada', 'pw')));
    expect(await refusedEdit(stored, { type: 'digest', config: { password: '' } })).toContain('password');
    const oauth2 = await seed(root, fmt, brunoItem('http', oauth2Auth(CC)), 'other');
    expect(await refusedEdit(oauth2, { type: 'oauth2', config: { clientId: '' } })).toContain('clientId');
  });
});

describe('a key of a stored credential that write_request does not take', () => {
  it.each<[string, any, string, string]>([
    ['digest', digest('ada', 'pw'), 'password: pw', 'password'],
    ['oauth2', oauth2Auth(CC), 'scope: read write', 'scope'],
  ])('%s: is not shown, stays in the .yml file, and does not stop an edit', async (type, stored, line, field) => {
    const source = brunoText('yml', brunoItem('http', stored)).replace(line, `${line}\n    vendorKey: keep-me`);
    expect(source).toContain('vendorKey');
    const filePath = await seedText(await collection('yml'), 'yml', source);
    const { auth } = await view(filePath);
    expect(auth.config).not.toHaveProperty('vendorKey');
    await ok('write_request', { filePath, auth: { type, config: { ...auth.config, [field]: 'new' } } });

    expect(brunoAuth('yml', await read(filePath)).config[field]).toBe('new');
    expect(await read(filePath)).toContain('vendorKey: keep-me');
  });

  it('a field of another grant is not shown', async () => {
    const source = brunoText('yml', brunoItem('http', oauth2Auth(CC))).replace('scope: read write', 'scope: read write\n    state: st-9');
    const filePath = await seedText(await collection('yml'), 'yml', source);
    const { auth } = await view(filePath);

    expect(auth.config).toMatchObject({ scope: 'read write' });
    expect(auth.config).not.toHaveProperty('state');
    await ok('write_request', { filePath, auth: { type: 'oauth2', config: auth.config } });
  });
});

describe('a stored credential that is not complete', () => {
  it.each<[string, Kind]>([['http', 'http'], ['ws', 'ws']])('a .yml block with only its type needs every required field (%s)', async (_label, kind) => {
    const source = brunoText('yml', brunoItem(kind, { mode: 'basic', basic: { username: 'ada', password: 'pw' } }))
      .replace(/\n +username: ada\n +password: pw/, '');
    expect(source).not.toContain('ada');
    const filePath = await seedText(await collection('yml'), 'yml', source);

    expect(await refusedEdit(filePath, { type: 'basic', config: { password: 'new' } })).toContain('username');
    await ok('write_request', { filePath, auth: { type: 'basic', config: { username: 'bob', password: 'new' } } });
    expect(brunoAuth('yml', await read(filePath))).toEqual({ mode: 'basic', config: { username: 'bob', password: 'new' } });
  });

  it('a .yml digest block with only its type is refused as well', async () => {
    const source = brunoText('yml', brunoItem('http', digest('ada', 'pw'))).replace(/\n +username: ada\n +password: pw/, '');
    const filePath = await seedText(await collection('yml'), 'yml', source);

    expect(await refusedEdit(filePath, { type: 'digest', config: { password: 'new' } })).toContain('username');
  });
});

describe('a .bru file with a leftover block of another auth type', () => {
  const file = (block: string, mode: string, leftover: string[]): string => [
    'meta {', '  name: r', `  type: ${block === 'ws' ? 'ws' : 'http'}`, '  seq: 1', '}', '',
    `${block} {`, `  url: ${URLS[block === 'ws' ? 'ws' : 'http']}`, '  body: none', `  auth: ${mode}`, '}', '',
    ...(mode === 'bearer' ? ['auth:bearer {', '  token: tok', '}', ''] : []), ...leftover, '',
  ].join('\n');
  const DIGEST = ['auth:digest {', '  username: leftover-user', '  password: leftover-pw', '}'];
  const OAUTH2 = [
    'auth:oauth2 {', '  grant_type: client_credentials', '  access_token_url: https://idp.test/token', '  client_id: leftover-id',
    '  client_secret: leftover-secret', '  scope: leftover-scope', '}', '',
    'auth:oauth2:additional_params:access_token_req:body {', '  audience: leftover-audience', '}',
  ];

  it.each(['get', 'ws'])('a change of type needs the required fields in the call (%s)', async (block) => {
    const filePath = await seedText(await collection('bru'), 'bru', file(block, 'bearer', DIGEST));
    expect(await refusedEdit(filePath, { type: 'digest', config: { password: 'new' } })).toContain('username');
  });

  it('a change from none to oauth2 takes no field and no parameter from the leftover', async () => {
    const filePath = await seedText(await collection('bru'), 'bru', file('get', 'none', OAUTH2));
    await refusedEdit(filePath, { type: 'oauth2', config: { scope: 'new' } });
    const config = { grantType: 'client_credentials', accessTokenUrl: 'https://idp.test/new', clientId: 'new-id' };
    await ok('write_request', { filePath, auth: { type: 'oauth2', config } });

    expect(brunoAuth('bru', await read(filePath))).toMatchObject({ mode: 'oauth2', config });
    expect(await read(filePath)).not.toContain('leftover');
  });
});

describe('a batch checks every auth before it writes', () => {
  const full = { type: 'digest', config: { username: 'ada', password: 'pw' } };
  const partial = { type: 'digest', config: { password: 'new' } };
  const wrong = { type: 'basic', config: { password: 'only' } };

  describe.each(FORMATS)('.%s', (fmt) => {
    /** A batch that must be refused with nothing on disk changed. */
    async function refusedBatch(root: string, path: string, requests: unknown[]): Promise<void> {
      const before = { names: await tree(root), text: await read(path) };
      const { refused } = await attempt('write_request', { collectionPath: root, requests });
      const text = await read(path).catch(() => 'the file is gone');
      expect({ refused, names: await tree(root), text }).toEqual({ refused: true, ...before });
    }

    it('the second edit of one file', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', { mode: 'none' }));
      await refusedBatch(root, path, [{ name: 'good', folder: 'made', ...http }, { filePath: path, auth: full }, { filePath: path, auth: wrong }]);
    });

    it('the second edit of one file, which lost the credential in the first', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', digest('ada', 'pw')));
      await refusedBatch(root, path, [{ filePath: path, auth: { type: 'none', config: {} } }, { filePath: path, auth: partial }]);
    });

    it('the edit of a file that the batch creates', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', { mode: 'none' }));
      await refusedBatch(root, path, [
        { name: 'fresh', folder: 'made', ...http, auth: full }, { filePath: join(root, 'made', `fresh.${fmt}`), auth: wrong },
      ]);
    });

    it('the edit of a file under the name that an earlier item gave it', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', { mode: 'none' }));
      await refusedBatch(root, path, [{ filePath: path, filename: 'renamed' }, { filePath: join(root, `renamed.${fmt}`), auth: wrong }]);
    });

    it('accepts an edit that is complete only over what an earlier item writes', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', { mode: 'none' }));
      const fresh = join(root, 'made', `fresh.${fmt}`);
      await ok('write_request', { collectionPath: root, requests: [
        { filePath: path, auth: full }, { filePath: path, auth: partial },
        { name: 'fresh', folder: 'made', ...http, auth: full }, { filePath: fresh, auth: partial },
      ] });

      for (const file of [path, fresh]) {
        expect(brunoAuth(fmt, await read(file))).toEqual({ mode: 'digest', config: { username: 'ada', password: 'new' } });
      }
    });
  });
});

describe('an edit of additionalParameters', () => {
  const STORED = {
    authorization: [parameter('prompt', 'login', { sendIn: 'queryparams' })],
    token: [parameter('audience', 'api')],
    refresh: [parameter('again', '1')],
  };
  const stored = oauth2Auth({ ...FULL_OAUTH2.authorization_code, additionalParameters: STORED });
  const change = (additionalParameters: unknown) => ({ type: 'oauth2', config: { additionalParameters } });
  const { authorization, token, refresh } = STORED;

  describe.each(FORMATS)('.%s', (fmt) => {
    it.each<[string, unknown, unknown]>([
      ['a list replaces that list only', { token: [parameter('new', '2')] }, { authorization, token: [parameter('new', '2')], refresh }],
      ['an empty list removes that list only', { refresh: [] }, { authorization, token }],
      ['an empty object removes all', {}, {}],
    ])('%s', async (_label, given, expected) => {
      const filePath = await seed(await collection(fmt), fmt, brunoItem('http', stored));
      await ok('write_request', { filePath, auth: change(given) });

      expect(await parameters(fmt, filePath)).toEqual(expected);
    });

    it.each<[string, unknown]>([['null', null], ['a list', []], ['a text', 'token']])('%s is refused', async (_label, given) => {
      const filePath = await seed(await collection(fmt), fmt, brunoItem('http', stored));
      expect(await refusedEdit(filePath, change(given))).toContain('additionalParameters');
    });
  });

  it('a wrong entry is named by its list and its field', async () => {
    const filePath = await seed(await collection('bru'), 'bru', brunoItem('http', stored));
    const wrong: Array<[string, string, unknown]> = [
      ['token', 'sendIn', parameter('a', 'S3CRET', { sendIn: 'cookie' })],
      ['refresh', 'sendIn', parameter('a', 'S3CRET', { sendIn: 'cookie' })],
      ['token', 'enabled', parameter('a', 'S3CRET', { enabled: 'no' })],
      ['token', 'value', { name: 'a', value: 7, sendIn: 'body' }],
    ];
    const texts: string[] = [];
    for (const [list, field, entry] of wrong) {
      const text = await refusedEdit(filePath, change({ [list]: [entry] }));
      expect(text).toContain(list);
      expect(text).toContain(field);
      expect(text).not.toContain('S3CRET');
      texts.push(text);
    }
    // One message for every mistake would name the lists and fields without saying which is wrong.
    expect(new Set(texts).size).toBe(wrong.length);
  });
});

describe('auth that write_request does not take', () => {
  // As it arrives from a client: an object literal would set the prototype instead of a key.
  const PROTO = JSON.parse('{ "token": "t", "__proto__": "x" }');

  describe.each(FORMATS)('.%s', (fmt) => {
    it.each<[string, any, RegExp]>([
      ['an api-key placement that does not exist', { type: 'api-key', config: { key: 'k', value: 'S3CRET', placement: 'cookie' } }, /placement/],
      ['the same placement given as `in`', { type: 'api-key', config: { key: 'k', value: 'S3CRET', in: 'cookie' } }, /placement|\bin\b/],
      ['inherit with a config', { type: 'inherit', config: { token: 'S3CRET' } }, /\binherit\b/],
      ['none with a config', { type: 'none', config: { token: 'S3CRET' } }, /\bnone\b/],
      ['a config key named __proto__', { type: 'bearer', config: PROTO }, /__proto__/],
    ])('%s is refused, for a new request and for a stored one', async (_label, auth, named) => {
      const root = await collection(fmt);
      const filePath = await seed(root, fmt, brunoItem('http', { mode: 'bearer', bearer: { token: 'old' } }));
      const text = await refusedEdit(filePath, auth);
      expect(text).toMatch(named);
      expect(text).not.toContain('S3CRET');

      const before = await tree(root);
      expect((await attempt('write_request', { collectionPath: root, name: 'made', ...http, auth })).refused).toBe(true);
      expect(await tree(root)).toEqual(before);
    });
  });

  it.each([['query', 'queryparams'], ['queryparams', 'queryparams'], ['header', 'header']])(
    'the api-key placement %s is still taken', async (placement, stored) => {
      const root = await collection('yml');
      await ok('write_request', { collectionPath: root, name: 'made', ...http, auth: { type: 'api-key', config: { key: 'k', value: 'v', placement } } });
      expect(brunoAuth('yml', await read(join(root, 'made.yml'))).config.placement).toBe(stored);
    },
  );
});

describe('a refused create leaves no new folder', () => {
  it.each<[string, Fmt, any]>([
    ['a parameter name that .bru cannot hold', 'bru', { type: 'oauth2', config: { ...CC, additionalParameters: { token: [parameter('~a', 'v')] } } }],
    ['a token with a line break', 'bru', { type: 'bearer', config: { token: 'a\nb' } }],
    ['a missing password', 'yml', { type: 'digest', config: { username: 'ada' } }],
  ])('%s (.%s)', async (_label, fmt, auth) => {
    const root = await collection(fmt);
    const before = await tree(root);
    const { refused } = await attempt('write_request', { collectionPath: root, name: 'made', folder: 'new/deep', ...http, auth });

    expect(refused).toBe(true);
    expect(await tree(root)).toEqual(before);
  });
});
