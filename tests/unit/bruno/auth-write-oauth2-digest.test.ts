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
import { RequestExecutor } from '../../../src/bruno/request-executor';
import type { AuthType } from '../../../src/bruno/types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseRequest, stringifyRequest } = require('@usebruno/filestore');

const mockFetch = jest.fn();
(global as unknown as { fetch: unknown }).fetch = mockFetch;

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockResolvedValue({ valid: true }),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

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
    ['oauth2', { ...CLIENT, tokenPlacement: 'body' }, 'tokenPlacement must be one of: header, url'],
    ['oauth2', { ...CLIENT, credentialsPlacement: 'header' }, 'credentialsPlacement must be one of: body, basic_auth_header'],
    ['oauth2', { ...CLIENT, tokenSource: 'x' }, 'tokenSource must be one of: access_token, id_token'],
  ] as const)('is refused, and nothing written, for %s with %j', async (type, config, error) => {
    const { success, error: said, collectionPath } = await create(format, type, config as Config, { folder: 'new' });
    expect({ success, said }).toEqual({ success: false, said: error });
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
  expect(await fs.readFile(join(root, 'r.yml'), 'utf8')).not.toContain('grantType');
});

it.each(FORMATS)('drops the body of a .%s request when an edit sets it to none', async (format) => {
  const { path } = await create(format, 'none', {}, { method: 'POST', body: { type: 'json', content: '{"a":1}' } });
  expect(await fs.readFile(path, 'utf8')).toContain('"a":1');

  expect(await createRequestBuilder().updateRequest(path, { body: { type: 'none' } })).toMatchObject({ success: true });

  expect((await parseRequest(await fs.readFile(path, 'utf8'), { format })).request.body.mode).toBe('none');
  expect(await fs.readFile(path, 'utf8')).not.toContain('"a":1');
});

describe.each(FORMATS)('a run of a .%s file', (format) => {
  const answer = (body: object): Response =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

  /** The form sent to the token endpoint and the header of the request after it. */
  async function run(root: string) {
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(answer({ access_token: 'TOKEN' })).mockResolvedValueOnce(answer({}));
    const { groups } = await RequestExecutor.executeCollection(root, { variables: { pw: 'P', secret: 'S' } });
    const [token, request] = mockFetch.mock.calls;
    return {
      warnings: groups[0]?.results[0]?.warnings,
      tokenUrl: token?.[0],
      form: Object.fromEntries(new URLSearchParams(token?.[1].body)),
      tokenHeader: token?.[1].headers.Authorization,
      sent: request?.[1].headers.Authorization,
    };
  }
  const client = { grant_type: 'client_credentials', client_id: 'app', client_secret: 'S', scope: 'read' };
  const password = { ...client, grant_type: 'password', username: 'me', password: 'P' };

  it.each([[CLIENT, client], [PASSWORD, password]])('gets a token with what was written, for $grantType', async (config, form) => {
    const { collectionPath } = await create(format, 'oauth2', config);
    expect(await run(collectionPath)).toEqual({
      warnings: undefined, tokenUrl: 'https://id.test/token', form, tokenHeader: undefined, sent: 'Bearer TOKEN',
    });
  });

  it.each([[CLIENT, client], [PASSWORD, password]])('gets a token with what Bruno wrote, for $grantType', async (config, form) => {
    const root = await collection(format, { [`r.${format}`]: writtenByBruno(format, { ...config, ...CLIENT_EDITOR }) });
    expect(await run(root)).toMatchObject({ warnings: undefined, form, sent: 'Bearer TOKEN' });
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
