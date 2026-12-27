/**
 * The oauth2 and digest credentials this server writes, read back by Bruno's own
 * library, and the same files sent by this server's runner.
 *
 * Both sides, because a `.yml` file nests the oauth2 fields and names the grant
 * differently from a `.bru` file: what one side writes the other has to read.
 */
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyAuth } from '../../../src/bruno/auth-apply';
import { createRequestBuilder } from '../../../src/bruno/request';
import { buildFetchOptions, RequestExecutor } from '../../../src/bruno/request-executor';
import { parseYamlRequest } from '../../../src/bruno/yaml-parser';
import type { AuthType } from '../../../src/bruno/types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseRequest, stringifyRequest } = require('@usebruno/filestore');

const mockFetch = jest.fn();
(global as unknown as { fetch: unknown }).fetch = mockFetch;

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockResolvedValue({ valid: true }),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

const IN_URL = 'the token of the oauth2 auth was sent in the Authorization header: the file puts it in the URL, which a run does not do yet';

type Format = 'bru' | 'yml';
type Config = Record<string, string>;
const FORMATS: Format[] = ['bru', 'yml'];
const ROOTS = {
  bru: ['bruno.json', '{"version":"1","name":"C","type":"collection"}'],
  yml: ['opencollection.yml', 'opencollection: 1.0.0\ninfo:\n  name: C\n'],
} as const;

const DIGEST = { username: 'me', password: '{{pw}}' };
const CLIENT = {
  grantType: 'client_credentials', accessTokenUrl: 'https://id.test/token', clientId: 'app', clientSecret: '{{secret}}', scope: 'read',
};
const PASSWORD = { ...CLIENT, grantType: 'password', username: 'me', password: '{{pw}}' };
const CODE = {
  ...CLIENT, grantType: 'authorization_code', authorizationUrl: 'https://id.test/authorize',
  callbackUrl: 'https://app.test/cb', state: 'st', pkce: 'true',
};
const IMPLICIT = {
  grantType: 'implicit', authorizationUrl: 'https://id.test/authorize', callbackUrl: 'https://app.test/cb',
  clientId: 'app', scope: 'read', state: 'st',
};
/** What Bruno's own editor starts from. Without them the app puts the token in the query. */
const EDITOR = {
  credentialsId: 'credentials', tokenPlacement: 'header', tokenHeaderPrefix: 'Bearer', tokenSource: 'access_token',
  autoFetchToken: true,
};
const CLIENT_EDITOR = { ...EDITOR, credentialsPlacement: 'body', autoRefreshToken: false };

async function collection(format: Format, files: Record<string, string> = {}): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'auth-write-'));
  for (const [name, content] of Object.entries({ [ROOTS[format][0]]: ROOTS[format][1], ...files })) {
    await fs.writeFile(join(root, name), content);
  }
  return root;
}

async function create(format: Format, type: AuthType, config: Config, extra: object = {}) {
  const collectionPath = await collection(format);
  const result = await createRequestBuilder().createRequest({
    collectionPath, name: 'r', method: 'GET', url: 'https://api.test/', auth: { type, config }, ...extra,
  } as never);
  return { ...result, path: result.path!, collectionPath };
}

const edit = (path: string, type: AuthType, config: Config) =>
  createRequestBuilder().updateRequest(path, { auth: { type, config } });

const readByBruno = async (path: string, format: Format) =>
  (await parseRequest(await fs.readFile(path, 'utf8'), { format })).request.auth;

const writtenByBruno = (format: Format, oauth2: object): string => stringifyRequest({
  type: 'http-request', name: 'r', seq: 1, settings: {},
  request: {
    method: 'GET', url: 'https://api.test/', headers: [], params: [], auth: { mode: 'oauth2', oauth2 },
    body: { mode: 'none' }, script: {}, vars: {}, assertions: [], tests: '', docs: '',
  },
}, { format });

const without = (config: Config, ...names: string[]): Config =>
  Object.fromEntries(Object.entries(config).filter(([name]) => !names.includes(name)));

describe.each(FORMATS)('a credential written to a .%s file', (format) => {
  it('is the digest user name and password', async () => {
    const { path } = await create(format, 'digest', DIGEST);
    expect(await readByBruno(path, format)).toMatchObject({ mode: 'digest', digest: DIGEST });
  });

  it.each([
    [CLIENT, CLIENT_EDITOR],
    [PASSWORD, CLIENT_EDITOR],
    [CODE, { ...CLIENT_EDITOR, pkce: true }],
    [IMPLICIT, EDITOR],
  ])('is every oauth2 field of the grant $grantType', async (config, defaults) => {
    const { path } = await create(format, 'oauth2', config);
    expect(await readByBruno(path, format)).toMatchObject({ mode: 'oauth2', oauth2: { ...config, ...defaults } });
  });

  it('keeps the oauth2 fields the caller chose', async () => {
    const chosen = {
      credentialsPlacement: 'basic_auth_header', credentialsId: 'mine', tokenPlacement: 'url', tokenQueryKey: 'tk',
      tokenSource: 'id_token', refreshTokenUrl: 'https://id.test/refresh',
    };
    const { path } = await create(format, 'oauth2', { ...CLIENT, ...chosen, autoFetchToken: 'false', autoRefreshToken: 'true' });
    expect((await readByBruno(path, format)).oauth2).toMatchObject({ ...chosen, autoFetchToken: false, autoRefreshToken: true });
  });

  it.each([
    ['digest', DIGEST, { password: 'new' }],
    ['oauth2', PASSWORD, { password: 'new' }],
    ['oauth2', CODE, { pkce: 'false' }],
    ['oauth2', CODE, { state: 'new' }],
    ['oauth2', { ...CLIENT, tokenHeaderPrefix: 'X' }, { scope: 'new' }],
    ['oauth2', { ...CLIENT, tokenHeaderPrefix: 'X' }, { tokenPlacement: 'header' }],
    ['oauth2', { ...CLIENT, tokenPlacement: 'url', tokenQueryKey: 'tk' }, { scope: 'new' }],
  ] as const)('keeps the %s fields an edit does not name', async (type, config, change) => {
    const { path } = await create(format, type, config);
    const before = (await readByBruno(path, format))[type];

    expect(await edit(path, type, change as Config)).toMatchObject({ success: true });

    const changed = 'pkce' in change ? { pkce: false } : change;
    expect((await readByBruno(path, format))[type]).toEqual({ ...before, ...changed });
  });

  it('can be added to a request that had none', async () => {
    const { path } = await create(format, 'none', {});
    expect(await edit(path, 'digest', DIGEST)).toMatchObject({ success: true });
    expect((await readByBruno(path, format)).digest).toEqual(DIGEST);
    expect(await edit(path, 'oauth2', CLIENT)).toMatchObject({ success: true });
    expect((await readByBruno(path, format)).oauth2).toMatchObject(CLIENT);
  });

  it('leaves out what the new grant has no use for', async () => {
    const { path } = await create(format, 'oauth2', PASSWORD);
    expect(await edit(path, 'oauth2', { grantType: 'client_credentials' })).toMatchObject({ success: true });
    const text = await fs.readFile(path, 'utf8');
    expect((await readByBruno(path, format)).oauth2).toMatchObject(CLIENT);
    expect(text).not.toContain('{{pw}}');
  });

  it.each([CLIENT, PASSWORD, CODE, IMPLICIT])('stores every additional parameter the grant $grantType takes', async (config) => {
    const lists = { client_credentials: ['token', 'refresh'], password: ['token', 'refresh'], implicit: ['authorization'],
      authorization_code: ['authorization', 'token', 'refresh'] }[config.grantType as 'password'];
    const additionalParameters = Object.fromEntries(lists.map((list) => [list,
      ['headers', 'queryparams', ...(list === 'authorization' ? [] : ['body'])]
        .map((sendIn) => ({ name: `n-${sendIn}`, value: 'v', sendIn }))]));
    const { path } = await create(format, 'oauth2', { ...config, additionalParameters } as never);
    expect((await readByBruno(path, format)).oauth2).toMatchObject({ additionalParameters });
  });

  it('keeps the additional parameters Bruno stored', async () => {
    const additionalParameters = { token: [{ name: 'audience', value: 'api', sendIn: 'body', enabled: true }] };
    const root = await collection(format, { [`r.${format}`]: writtenByBruno(format, { ...CLIENT, ...CLIENT_EDITOR, additionalParameters }) });
    const path = join(root, `r.${format}`);

    expect(await edit(path, 'oauth2', { scope: 'write' })).toMatchObject({ success: true });

    expect((await readByBruno(path, format)).oauth2).toMatchObject({ ...CLIENT, scope: 'write', additionalParameters });
  });

  it.each([
    ['digest', { username: 'me' }, 'username and password are required for digest auth'],
    ['digest', { password: 'x' }, 'username and password are required for digest auth'],
    ['digest', { ...DIGEST, realm: 'x' }, 'digest auth has no field `realm`; it takes: username, password'],
    ['oauth2', without(CLIENT, 'grantType'), 'oauth2 auth needs grantType, one of: client_credentials, password, authorization_code, implicit'],
    ['oauth2', { ...CLIENT, grantType: 'device' }, 'oauth2 auth needs grantType, one of: client_credentials, password, authorization_code, implicit'],
    ['oauth2', without(CLIENT, 'accessTokenUrl'), 'oauth2 auth with grant client_credentials needs accessTokenUrl, clientId'],
    ['oauth2', without(CLIENT, 'clientId'), 'oauth2 auth with grant client_credentials needs accessTokenUrl, clientId'],
    ['oauth2', without(IMPLICIT, 'authorizationUrl'), 'oauth2 auth with grant implicit needs authorizationUrl, clientId'],
    ['oauth2', { ...CLIENT, autoFetchToken: 'yes' }, 'autoFetchToken must be true or false'],
    ['oauth2', { ...CLIENT, scope: 5 }, 'scope must be a text'],
    ['digest', { ...DIGEST, password: 5 }, 'password must be a text'],
    ...([
      [5, 'must hold lists, any of: token, refresh'], [[], 'must hold lists'], [null, 'must hold lists'],
      [{ tokens: [] }, 'there is no list `tokens`; it takes: token, refresh'],
      [{ authorization: [{ name: 'a', value: 'b', sendIn: 'headers' }] }, 'there is no list `authorization`'],
      [{ token: {} }, 'token must be a list'],
      [{ token: [{ name: 'a', value: 'b' }] }, 'token[0] needs sendIn, one of: headers, queryparams, body'],
      [{ token: [{ name: 'a', value: 'b', sendIn: 'cookie' }] }, 'token[0] needs sendIn'],
      [{ token: [{ name: 'a', value: 5, sendIn: 'body' }] }, 'token[0] needs a value'],
      [{ refresh: [{ name: 'a', value: 'b', sendIn: 'body' }, { value: 'b', sendIn: 'body' }] }, 'refresh[1] needs a name'],
      [{ token: [{ name: '', value: 'b', sendIn: 'body' }] }, 'token[0] needs a name'],
      [{ token: [null] }, 'token[0] needs a name'],
      [{ token: [{ name: 'a', value: 'b', sendIn: 'body', enabled: 'false' }] }, 'token[0] takes true or false for enabled'],
      // Bruno has no place for this one, so it would be lost.
      [{ token: [{ name: 'a', value: 'b', sendIn: 'body', disabled: true }] }, 'token[0] has no field `disabled`'],
    ] as const).map(([additionalParameters, error]) => ['oauth2', { ...CLIENT, additionalParameters },
      `additionalParameters of oauth2 auth with grant client_credentials: ${error}`] as const),
    ['oauth2', { ...IMPLICIT, additionalParameters: { token: [{ name: 'a', value: 'b', sendIn: 'body' }] } },
      'there is no list `token`; it takes: authorization'],
    ['oauth2', { ...CODE, additionalParameters: { authorization: [{ name: 'a', value: 'b', sendIn: 'body' }] } },
      'authorization[0] needs sendIn, one of: headers, queryparams'],
    ['oauth2', { ...CLIENT, tokenPlacement: 'body' }, 'tokenPlacement must be one of: header, url'],
    ['oauth2', { ...CLIENT, credentialsPlacement: 'header' }, 'credentialsPlacement must be one of: body, basic_auth_header'],
    ['oauth2', { ...CLIENT, tokenSource: 'x' }, 'tokenSource must be one of: access_token, id_token'],
  ] as const)('is refused, and nothing written, for %s with %j', async (type, config, error) => {
    const { success, error: said, collectionPath } = await create(format, type, config as Config, { folder: 'new' });
    expect({ success, said }).toEqual({ success: false, said: expect.stringContaining(error) });
    expect(await fs.readdir(collectionPath)).toEqual([ROOTS[format][0]]);
  });

  it.each([
    [{ ...CLIENT, client_id: 'x' }, 'client_id'],
    [{ ...CLIENT, username: 'x' }, 'username'],
    [{ ...IMPLICIT, accessTokenUrl: 'https://id.test/' }, 'accessTokenUrl'],
  ])('is refused with the oauth2 fields the grant takes, for %j', async (config, name) => {
    const { error } = await create(format, 'oauth2', config);
    expect(error).toMatch(new RegExp(
      `^oauth2 auth with grant ${config.grantType} has no field \`${name}\`; it takes: grantType, .*clientId`,
    ));
  });

  it.each([
    [{ tokenQueryKey: 'tk' }, 'tokenQueryKey is for tokenPlacement url'],
    [{ tokenPlacement: 'url', tokenHeaderPrefix: 'X' }, 'tokenHeaderPrefix is for tokenPlacement header'],
  ])('is refused when the token goes elsewhere, for %j', async (change, error) => {
    expect(await create(format, 'oauth2', { ...CLIENT, ...change })).toMatchObject({ success: false, error });
  });

  it('starts from the editor\'s name for the token when the token moves', async () => {
    const { path } = await create(format, 'oauth2', { ...CLIENT, tokenPlacement: 'url', tokenQueryKey: 'tk' });
    await edit(path, 'oauth2', { tokenPlacement: 'header' });
    expect((await readByBruno(path, format)).oauth2).toMatchObject({ tokenPlacement: 'header', tokenHeaderPrefix: 'Bearer' });
    await edit(path, 'oauth2', { tokenPlacement: 'url' });
    expect((await readByBruno(path, format)).oauth2).toMatchObject({ tokenPlacement: 'url', tokenQueryKey: 'access_token' });
  });

  it('does not take a digest user or password from another auth type', async () => {
    const { path } = await create(format, 'basic', DIGEST);
    const before = await fs.readFile(path, 'utf8');
    expect(await edit(path, 'digest', { username: 'me' })).toMatchObject({ success: false });
    expect(await edit(path, 'oauth2', without(PASSWORD, 'password'))).toMatchObject({ success: false });
    expect(await fs.readFile(path, 'utf8')).toBe(before);
  });

  it('leaves the stored credential alone when an edit is refused', async () => {
    const { path } = await create(format, 'digest', DIGEST);
    const before = await fs.readFile(path, 'utf8');
    expect(await edit(path, 'digest', { user: 'x' })).toMatchObject({ success: false });
    expect(await fs.readFile(path, 'utf8')).toBe(before);
  });

  it.each([
    ['ws', 'digest', DIGEST, { password: '{{new}}' }],
    ['ws', 'oauth2', PASSWORD, { password: '{{new}}' }],
    ['grpc', 'oauth2', PASSWORD, { password: '{{new}}' }],
  ] as const)('keeps its other fields through an edit of a %s request with %s', async (kind, type, config, change) => {
    const { path } = await create(format, type, config, {
      kind, method: undefined, url: 'wss://api.test/', ...(kind === 'grpc' && { grpc: { method: 'a.B/C' } }),
    });
    const before = await fs.readFile(path, 'utf8');

    expect(await edit(path, type, change)).toMatchObject({ success: true });

    expect(before).toContain(config.password);
    expect(await fs.readFile(path, 'utf8')).toBe(before.replace(config.password, '{{new}}'));
  });

  it('keeps PKCE on through an edit of something else', async () => {
    const root = await collection(format, {
      [`r.${format}`]: writtenByBruno(format, { ...CODE, ...CLIENT_EDITOR, pkce: true }),
    });
    const path = join(root, `r.${format}`);
    expect(await createRequestBuilder().updateRequest(path, { url: 'https://api.test/2' })).toMatchObject({ success: true });
    expect((await readByBruno(path, format)).oauth2).toMatchObject({ pkce: true });
  });

  it.each([['basic', DIGEST], ['digest', DIGEST], ['oauth2', PASSWORD]] as const)(
    'is gone after an edit from %s to none', async (type, config) => {
      const { path } = await create(format, type, config);
      expect(await fs.readFile(path, 'utf8')).toContain(config.password);

      expect(await edit(path, 'none', {})).toMatchObject({ success: true });

      expect((await readByBruno(path, format)).mode).toBe('none');
      if (format === 'yml') expect(await fs.readFile(path, 'utf8')).not.toContain('auth:');
      expect(await fs.readFile(path, 'utf8')).not.toContain(config.password);
    },
  );
});

it('turns the flat oauth2 fields of a hand-written .yml request into the ones Bruno reads', async () => {
  const flat = Object.entries(PASSWORD).map(([name, value]) => `    ${name}: "${value}"\n`).join('');
  const root = await collection('yml', {
    'r.yml': `info:\n  name: r\n  type: http\nhttp:\n  method: GET\n  url: https://api.test/\n  auth:\n    type: oauth2\n${flat}`,
  });
  expect(await edit(join(root, 'r.yml'), 'oauth2', { scope: 'write' })).toMatchObject({ success: true });
  expect((await readByBruno(join(root, 'r.yml'), 'yml')).oauth2).toMatchObject({ ...PASSWORD, scope: 'write' });
  expect(await fs.readFile(join(root, 'r.yml'), 'utf8')).not.toMatch(/grantType|^ {4}(clientId|username):/m);
});

it.each(FORMATS)('drops the body of a .%s request when an edit sets it to none', async (format) => {
  const { path } = await create(format, 'none', {}, { method: 'POST', body: { type: 'json', content: '{"a":1}' } });
  expect(await fs.readFile(path, 'utf8')).toContain('"a":1');

  expect(await createRequestBuilder().updateRequest(path, { body: { type: 'none' } })).toMatchObject({ success: true });

  expect((await parseRequest(await fs.readFile(path, 'utf8'), { format })).request.body.mode).toBe('none');
  if (format === 'yml') expect(await fs.readFile(path, 'utf8')).not.toContain('type: none');
  expect(await fs.readFile(path, 'utf8')).not.toContain('"a":1');
});

it.each([
  ['bearer', { token: 'a\nb' }, 'token'],
  ['digest', { username: 'me', password: 'a\rb' }, 'password'],
  ['oauth2', { ...CLIENT, clientSecret: 'a\nb' }, 'clientSecret'],
] as const)('refuses a line break in a %s credential of a .bru file, which has no way to write it', async (type, config, name) => {
  const refused = { success: false, error: `${name} has a line break in it, which a .bru file cannot hold` };
  const { collectionPath, ...result } = await create('bru', type, config as Config, { folder: 'new' });
  expect(result).toMatchObject(refused);
  expect(await fs.readdir(collectionPath)).toEqual(['bruno.json']);
  const { path } = await create('bru', 'none', {});
  expect(await edit(path, type, config as Config)).toMatchObject(refused);
});

it('keeps a line break in a credential of a .yml file', async () => {
  const { path } = await create('yml', 'digest', { username: 'me', password: 'a\nb' });
  expect((await readByBruno(path, 'yml')).digest.password).toBe('a\nb');
});

const ymlWithAuth = (auth: string): string =>
  `info:\n  name: r\n  type: http\nhttp:\n  method: GET\n  url: https://api.test/\n  auth:\n    type: oauth2\n${auth}`;
const NESTED = '    flow: client_credentials\n    accessTokenUrl: https://id.test/token\n'
  + '    credentials:\n      clientId: 12345\n      clientSecret: S\n';

it('adds nothing to a .yml block beyond what the edit names', async () => {
  const root = await collection('yml', { 'r.yml': ymlWithAuth(NESTED) });
  expect(await edit(join(root, 'r.yml'), 'oauth2', { scope: 'write' })).toMatchObject({ success: true });
  const text = await fs.readFile(join(root, 'r.yml'), 'utf8');
  expect(text).toContain('scope: write');
  expect(text).not.toMatch(/placement|autoFetchToken/);
});

describe('a nested part of a .yml block', () => {
  const OWNED = ymlWithAuth(`    flow: authorization_code
    authorizationUrl: https://id.test/authorize
    accessTokenUrl: https://id.test/token
    credentials:
      clientId: app
      audience: api
    resourceOwner:
      realm: staff
    scope: read
    pkce:
      method: S256
    tokenConfig:
      id: credentials
      placement:
        header: Bearer
        extra: x
      lifetime: 60
    settings:
      autoFetchToken: true
      retries: 2
`);
  const editOwned = async (config: Config) => {
    const root = await collection('yml', { 'r.yml': OWNED });
    expect(await edit(join(root, 'r.yml'), 'oauth2', config)).toMatchObject({ success: true });
    return parseYamlRequest(await fs.readFile(join(root, 'r.yml'), 'utf8')).http!.auth;
  };

  it('keeps what the server has no name for when an edit names another field', async () => {
    expect(await editOwned({ scope: 'write' })).toEqual({
      type: 'oauth2',
      flow: 'authorization_code',
      authorizationUrl: 'https://id.test/authorize',
      accessTokenUrl: 'https://id.test/token',
      credentials: { clientId: 'app', audience: 'api' },
      resourceOwner: { realm: 'staff' },
      scope: 'write',
      pkce: { method: 'S256' },
      tokenConfig: { id: 'credentials', placement: { header: 'Bearer', extra: 'x' }, lifetime: 60 },
      settings: { autoFetchToken: true, retries: 2 },
    });
  });

  it('keeps the PKCE method when PKCE is switched off, and on again', async () => {
    expect(await editOwned({ pkce: 'false' })).toMatchObject({ pkce: { method: 'S256', disabled: true } });
    expect(await editOwned({ pkce: 'true' })).toMatchObject({ pkce: { method: 'S256' } });
  });

  it('gives way to the edit for the fields the server does know', async () => {
    expect(await editOwned({ clientId: 'other', autoFetchToken: 'false', credentialsId: 'mine' })).toMatchObject({
      credentials: { clientId: 'other', audience: 'api' },
      tokenConfig: { id: 'mine', lifetime: 60 },
      settings: { autoFetchToken: false, retries: 2 },
    });
  });
});

it('leaves a cleared field out of a .yml block, as Bruno does', async () => {
  const { path } = await create('yml', 'oauth2', CLIENT);
  expect(await edit(path, 'oauth2', { clientSecret: '', scope: '' })).toMatchObject({ success: true });
  expect(await fs.readFile(path, 'utf8')).not.toMatch(/clientSecret|scope/);
});

it.each(['header', '5', '[a]', 'null'])('reads a .yml block whose token placement is %s', async (placement) => {
  const root = await collection('yml', { 'r.yml': ymlWithAuth(`${NESTED}    tokenConfig:\n      placement: ${placement}\n`) });
  expect(await edit(join(root, 'r.yml'), 'oauth2', { scope: 'write' })).toMatchObject({ success: true });
});

it.each(FORMATS)('makes a .%s graphql request an http one when it gets another kind of body', async (format) => {
  const { path } = await create(format, 'none', {}, { method: 'POST', body: { type: 'graphql', content: '{ a }' } });
  expect(await createRequestBuilder().updateRequest(path, { body: { type: 'json', content: '{"a":1}' } })).toMatchObject({ success: true });
  const { type, request } = await parseRequest(await fs.readFile(path, 'utf8'), { format });
  expect({ type, body: request.body }).toMatchObject({ type: 'http-request', body: { mode: 'json', json: '{"a":1}' } });
});

describe.each(FORMATS)('a run of a .%s file', (format) => {
  const answer = (body: object): Response =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

  /** The form sent to the token endpoint and the header of the request after it. */
  async function run(root: string) {
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(answer({ access_token: 'TOKEN', id_token: 'ID' })).mockResolvedValueOnce(answer({}));
    const { groups } = await RequestExecutor.executeCollection(root, { variables: { pw: 'P', secret: 'S', name: 'resource' } });
    const [token, request] = mockFetch.mock.calls;
    return {
      warnings: groups[0]?.results[0]?.warnings,
      tokenUrl: token?.[0],
      form: Object.fromEntries(new URLSearchParams(token?.[1].body)),
      tokenHeader: token?.[1].headers.Authorization,
      sent: request?.[1].headers.Authorization,
      url: request?.[0],
    };
  }
  const client = { grant_type: 'client_credentials', client_id: 'app', client_secret: 'S', scope: 'read' };
  const password = { ...client, grant_type: 'password', username: 'me', password: 'P' };

  it.each([[CLIENT, client], [PASSWORD, password]])('gets a token with what was written, for $grantType', async (config, form) => {
    const { collectionPath } = await create(format, 'oauth2', config);
    expect(await run(collectionPath)).toEqual({
      warnings: undefined, tokenUrl: 'https://id.test/token', form, tokenHeader: undefined, sent: 'Bearer TOKEN',
      url: 'https://api.test/',
    });
  });

  it.each([[CLIENT, client], [PASSWORD, password]])('gets a token with what Bruno wrote, for $grantType', async (config, form) => {
    const root = await collection(format, { [`r.${format}`]: writtenByBruno(format, { ...config, ...CLIENT_EDITOR }) });
    expect(await run(root)).toMatchObject({ warnings: undefined, form, sent: 'Bearer TOKEN' });
  });

  it.each([
    [{ tokenHeaderPrefix: 'Token' }, { sent: 'Token TOKEN' }],
    [{ tokenHeaderPrefix: '' }, { sent: 'TOKEN' }],
    [{ tokenSource: 'id_token' }, { sent: 'Bearer ID' }],
    [{ tokenPlacement: 'url' }, { sent: 'Bearer TOKEN', url: 'https://api.test/', warnings: [IN_URL] }],
  ])('puts the token where the file says, for %j', async (change, sent) => {
    const { collectionPath } = await create(format, 'oauth2', { ...CLIENT, ...change });
    expect(await run(collectionPath)).toMatchObject({ warnings: undefined, ...sent });
  });

  it('sends the additional parameters of the token request', async () => {
    const parameter = (name: string, sendIn: string) => ({ name, value: '{{pw}}', sendIn, enabled: true });
    const additionalParameters = {
      token: [
        parameter('audience', 'body'), parameter('X-Tenant', 'headers'), parameter('accept', 'headers'),
        parameter('{{name}}', 'queryparams'), parameter('resource', 'queryparams'),
      ],
    };
    const root = await collection(format, {
      [`r.${format}`]: writtenByBruno(format, { ...CLIENT, ...CLIENT_EDITOR, additionalParameters }),
    });
    expect(await run(root)).toMatchObject({
      warnings: undefined, form: { ...client, audience: 'P' }, tokenUrl: 'https://id.test/token?resource=P&resource=P', sent: 'Bearer TOKEN',
    });
    expect(mockFetch.mock.calls[0][1].headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded', accept: 'P', 'X-Tenant': 'P',
    });
  });

  it('sends the client as basic auth when the file says so', async () => {
    const { collectionPath } = await create(format, 'oauth2', { ...CLIENT, credentialsPlacement: 'basic_auth_header' });
    expect(await run(collectionPath)).toMatchObject({
      form: { grant_type: 'client_credentials', scope: 'read' },
      tokenHeader: `Basic ${Buffer.from('app:S').toString('base64')}`,
    });
  });
});

it('gets a token for a request that inherits from an opencollection.yml Bruno wrote', async () => {
  const auth = /^ {2}auth:\n(?: {4}.*\n)+/m.exec(writtenByBruno('yml', { ...CLIENT, ...CLIENT_EDITOR }))![0];
  const root = await collection('yml', {
    'opencollection.yml': `opencollection: 1.0.0\ninfo:\n  name: C\nrequest:\n${auth}`,
    'r.yml': 'info:\n  name: r\n  type: http\nhttp:\n  method: GET\n  url: https://api.test/\n  auth: inherit\n',
  });
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response('{"access_token":"TOKEN"}'));
  await RequestExecutor.executeCollection(root, {});
  expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe('Bearer TOKEN');
});

it.each(['authorization_code', 'implicit'])('names the grant %s of a nested .yml block it cannot run', (flow) => {
  const warnings: string[] = [];
  applyAuth({ type: 'oauth2', flow }, {}, (v) => v, warnings, []);
  expect(warnings).toEqual([expect.stringContaining(`auth type "oauth2" with grant "${flow}" is not applied`)]);
  expect(applyAuth({ type: 'oauth2', flow }, {}, (v) => v, [], [], undefined, undefined, 'grpc')).toMatchObject({
    outcome: 'refused', reason: expect.stringContaining(`with grant "${flow}" cannot be applied`),
  });
});

it('sends a client id that YAML reads as a number', async () => {
  const root = await collection('yml', { 'r.yml': ymlWithAuth(NESTED) });
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response('{"access_token":"TOKEN"}'));
  await RequestExecutor.executeCollection(root, {});
  expect(new URLSearchParams(mockFetch.mock.calls[0][1].body).get('client_id')).toBe('12345');
  expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe('Bearer TOKEN');
});

it('names the token source that the endpoint did not answer with', async () => {
  const { collectionPath } = await create('yml', 'oauth2', { ...CLIENT, tokenSource: 'id_token' });
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response('{"access_token":"TOKEN"}'));
  const { groups } = await RequestExecutor.executeCollection(collectionPath, {});
  expect(groups[0].results[0].error).toContain('oauth2 token endpoint returned 200 and no id_token');
});

it.each(['http', 'grpc', 'ws'] as const)('says that the token of a %s request goes in the header when the file has it in the URL', (transport) => {
  const auth = { type: 'oauth2', flow: 'client_credentials', tokenConfig: { placement: { query: 'tk' } } };
  const headers: Record<string, string> = {};
  const warnings: string[] = [];
  expect(applyAuth(auth, headers, (v) => v, warnings, [], undefined, 'TOKEN', transport)).toEqual({ outcome: 'done' });
  expect(headers).toEqual({ Authorization: 'Bearer TOKEN' });
  expect(warnings).toEqual([IN_URL]);
});

it.each([
  ['header: "Token \\n"', 'Token TOKEN'],
  ['header:', 'TOKEN'],
  ['other: x', 'Bearer TOKEN'],
])('reads the prefix in a .yml placement of "%s"', async (placement, sent) => {
  const root = await collection('yml', { 'r.yml': ymlWithAuth(`${NESTED}    tokenConfig:\n      placement:\n        ${placement}\n`) });
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response('{"access_token":"TOKEN"}'));
  await RequestExecutor.executeCollection(root, {});
  expect(mockFetch.mock.calls[1][1].headers.Authorization).toBe(sent);
});

it('prefers the header when a .yml block names both places for the token', () => {
  const headers: Record<string, string> = {};
  const placement = { header: 'X', query: 'q' };
  applyAuth({ type: 'oauth2', flow: 'client_credentials', tokenConfig: { placement } }, headers, (v) => v, [], [], undefined, 'TOKEN');
  expect(headers).toEqual({ Authorization: 'X TOKEN' });
});

describe('an additional parameter of the token request', () => {
  const bru = (parameters: object[]): string =>
    writtenByBruno('bru', { ...CLIENT, ...CLIENT_EDITOR, additionalParameters: { token: parameters } });
  const send = async (files: Record<string, string>, variables = {}) => {
    mockFetch.mockReset();
    mockFetch.mockImplementation(async () => new Response('{"access_token":"TOKEN"}'));
    const { groups } = await RequestExecutor.executeCollection(await collection('bru', files), { variables });
    return groups[0].results;
  };
  const audience = { name: 'audience', value: 'a', sendIn: 'body', enabled: true };

  it('is not sent when it is switched off', async () => {
    await send({ 'r.bru': bru([{ ...audience, enabled: false }]) });
    expect(mockFetch.mock.calls[0][1].body).not.toContain('audience');
  });

  it('is not sent without a name', async () => {
    const root = await collection('yml', {
      'r.yml': ymlWithAuth(`${NESTED}    additionalParameters:\n      accessTokenRequest:\n        - value: x\n        - text\n`),
    });
    mockFetch.mockReset();
    mockFetch.mockImplementation(async () => new Response('{"access_token":"TOKEN"}'));
    await RequestExecutor.executeCollection(root, {});
    expect(mockFetch.mock.calls[0][1].body).toBe('grant_type=client_credentials&client_id=12345&client_secret=S');
  });

  it('is asked again when the client goes in another place', async () => {
    const as = (credentialsPlacement: string) => writtenByBruno('bru', { ...CLIENT, ...CLIENT_EDITOR, credentialsPlacement });
    await send({ 'r.bru': as('body'), 's.bru': as('basic_auth_header') });
    expect(mockFetch.mock.calls.filter(([url]) => url === 'https://id.test/token')).toHaveLength(2);
  });

  it('keeps two tokens apart', async () => {
    await send({ 'r.bru': bru([audience]), 's.bru': bru([{ ...audience, value: 'b' }]) });
    expect(mockFetch.mock.calls.filter(([url]) => url === 'https://id.test/token')).toHaveLength(2);
  });

  it('is named, without its value, when it cannot be a header', async () => {
    const [{ error }] = await send({ 'r.bru': bru([{ ...audience, value: '{{v}}', sendIn: 'headers' }]) }, { v: 'top\nsecret' });
    expect(error).toContain('oauth2 token request failed: the additional parameter "audience" cannot be sent as a header');
    expect(error).not.toContain('secret');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

it.each(['~a', 'a\tb'])('a parameter named %j is refused for a .bru file, which would read another name', async (name) => {
  const config = { ...CLIENT, additionalParameters: { token: [{ name, value: 'v', sendIn: 'body' }] } } as never;
  expect((await create('bru', 'oauth2', config)).error).toContain('a .bru file cannot hold');
  expect((await create('yml', 'oauth2', config)).success).toBe(true);
});

it('a request whose credential fits is not marked as refused', async () => {
  const request = parseYamlRequest('info:\n  name: r\n  type: http\nhttp:\n  method: GET\n  url: https://a.test\n');
  expect(await buildFetchOptions(request, new Map(), '/nowhere')).not.toHaveProperty('refused');
});
