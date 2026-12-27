/**
 * What a new request and an edit store for `auth`, read back by Bruno's own packages.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  FORMATS, FULL_OAUTH2, SAMPLES, TOKEN_URL, type Fmt, type Kind,
  brunoAuth, brunoItem, brunoRead, brunoText, bruAuthBlocks, builder, cleanUp, collection,
  create, createInput, edit, oauth2Auth, read, seed, seedText, tree, withoutUids, ymlAuthNode,
} from '../../helpers/bruno-files';

afterAll(cleanUp);

const DIGEST = { username: 'ada', password: 'l0velace' };
const CC = FULL_OAUTH2.client_credentials!;
const GRANTS = Object.keys(FULL_OAUTH2);
const oauth2 = (config: Record<string, unknown>) => ({ type: 'oauth2', config });
const digest = (config: Record<string, unknown>) => ({ type: 'digest', config });

describe('the credential of oauth2 and digest is stored', () => {
  describe.each(FORMATS)('.%s', (fmt) => {
    it.each(GRANTS)('create stores every field of an oauth2 %s request', async (grant) => {
      const { text } = await create(await collection(fmt), 'http', oauth2(FULL_OAUTH2[grant]!));

      const auth = brunoAuth(fmt, text);
      expect(auth.mode).toBe('oauth2');
      expect(auth.config).toMatchObject(FULL_OAUTH2[grant]!);
    });

    it.each(GRANTS)('an oauth2 %s block is the one Bruno writes for the same request', async (grant) => {
      const config = FULL_OAUTH2[grant]!;
      const { text } = await create(await collection(fmt), 'http', oauth2(config));
      const reference = brunoText(fmt, brunoItem('http', oauth2Auth(config)));

      if (fmt === 'yml') expect(ymlAuthNode(text)).toEqual(ymlAuthNode(reference));
      else expect(bruAuthBlocks(text)).toBe(bruAuthBlocks(reference));
    });

    it('create stores a digest credential as Bruno writes it', async () => {
      const { text } = await create(await collection(fmt), 'http', digest(DIGEST));
      const reference = brunoText(fmt, brunoItem('http', { mode: 'digest', digest: DIGEST }));

      expect(brunoAuth(fmt, text)).toEqual({ mode: 'digest', config: DIGEST });
      if (fmt === 'yml') expect(ymlAuthNode(text)).toEqual(ymlAuthNode(reference));
      else expect(bruAuthBlocks(text)).toBe(bruAuthBlocks(reference));
    });

    it('pkce, autoFetchToken and autoRefreshToken keep a value of false', async () => {
      const { text } = await create(await collection(fmt), 'http', oauth2({
        ...FULL_OAUTH2.authorization_code, pkce: false, autoFetchToken: false, autoRefreshToken: false,
      }));

      const { config } = brunoAuth(fmt, text);
      expect([config.pkce, config.autoFetchToken, config.autoRefreshToken]).toEqual([false, false, false]);
    });

    it.each(GRANTS)('a header prefix given without a token placement is kept (%s)', async (grant) => {
      // Both of Bruno's writers drop the prefix unless the placement is `header`,
      // which is also the default. Handing them the config as it came loses it.
      const { tokenPlacement: _p, tokenQueryKey: _k, ...config } = FULL_OAUTH2[grant]!;
      const { text } = await create(await collection(fmt), 'http', oauth2({ ...config, tokenHeaderPrefix: 'DPoP' }));

      expect(brunoAuth(fmt, text).config).toMatchObject({ tokenPlacement: 'header', tokenHeaderPrefix: 'DPoP' });
    });

    it.each([
      ['a leading zero', '0123'], ['a comment sign', 'a #b'], ['a colon', 'a: b'], ['quotes', '"a\'b"'],
      ['the word true', 'true'], ['the word null', 'null'], ['a brace', '}{'], ['a placeholder', '{{secret}}'],
      ['a backslash', 'a\\nb'],
    ])('a secret with %s is stored as given', async (_label, secret) => {
      const root = await collection(fmt);
      const one = await create(root, 'http', oauth2({ ...CC, clientSecret: secret }));
      const two = await create(root, 'http', digest({ ...DIGEST, password: secret }), { name: 'Two' });

      expect(brunoAuth(fmt, one.text).config.clientSecret).toBe(secret);
      expect(brunoAuth(fmt, two.text).config.password).toBe(secret);
    });

    it.each([
      ['pkce', true], ['username', 'ada'], ['callbackUrl', 'https://app.test/cb'],
    ])('%s, which client_credentials does not take, is never dropped in silence', async (field, value) => {
      // Refusing it and storing it are both defensible; success without it is not.
      const root = await collection(fmt);
      const result = await builder.createRequest(createInput(root, 'http', oauth2({ ...CC, [field]: value })));

      if (result.success) {
        expect(brunoAuth(fmt, await read(result.path!)).config[field]).toBe(value);
      } else {
        expect(result.error).toContain(field);
      }
    });

    it('additionalParameters are stored or refused, never dropped in silence', async () => {
      const root = await collection(fmt);
      const additionalParameters = { token: [{ name: 'audience', value: 'api', enabled: true, sendIn: 'body' }] };
      const result = await builder.createRequest(createInput(root, 'http', oauth2({ ...CC, additionalParameters })));

      if (result.success) {
        expect(brunoAuth(fmt, await read(result.path!)).config.additionalParameters?.token)
          .toEqual([expect.objectContaining({ name: 'audience', value: 'api', sendIn: 'body' })]);
      } else {
        expect(result.error).toContain('additionalParameters');
      }
    });
  });

  describe.each(SAMPLES)('%s in .%s', (kind, fmt) => {
    it('create stores the oauth2 credential', async () => {
      const { text } = await create(await collection(fmt), kind, oauth2(CC));

      expect(brunoAuth(fmt, text)).toMatchObject({ mode: 'oauth2', config: CC });
    });

    it.each([
      ['no auth', { mode: 'none' }],
      ['bearer', { mode: 'bearer', bearer: { token: 'old-token' } }],
      ['inherit', { mode: 'inherit' }],
    ])('an edit from %s to oauth2 stores the credential', async (_label, before) => {
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, before));
      const text = await edit(path, { auth: oauth2(CC) });

      expect(brunoAuth(fmt, text)).toMatchObject({ mode: 'oauth2', config: CC });
      expect(text).not.toContain('old-token');
    });
  });

  it.each(SAMPLES.filter(([kind]) => kind === 'http' || kind === 'graphql'))(
    'an edit from bearer to digest stores the credential (%s in .%s)',
    async (kind, fmt) => {
      const before = { mode: 'bearer', bearer: { token: 'old-token' } };
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, before));
      const text = await edit(path, { auth: digest(DIGEST) });

      expect(brunoAuth(fmt, text)).toEqual({ mode: 'digest', config: DIGEST });
      expect(text).not.toContain('old-token');
    },
  );
});

/** A stored credential of each type, an edit of one field, and what Bruno must read after it. */
const PARTIAL: Array<[string, any, any, Record<string, unknown>]> = [
  ['basic password',
    { mode: 'basic', basic: { username: 'ada', password: 'old' } },
    { type: 'basic', config: { password: 'new' } },
    { username: 'ada', password: 'new' }],
  ['basic username',
    { mode: 'basic', basic: { username: 'ada', password: 'old' } },
    { type: 'basic', config: { username: 'eve' } },
    { username: 'eve', password: 'old' }],
  ['api-key value',
    { mode: 'apikey', apikey: { key: 'X-Mine', value: 'old', placement: 'queryparams' } },
    { type: 'api-key', config: { value: 'new' } },
    { key: 'X-Mine', value: 'new', placement: 'queryparams' }],
  ['api-key name',
    { mode: 'apikey', apikey: { key: 'X-Mine', value: 'old', placement: 'header' } },
    { type: 'api-key', config: { key: 'X-Other' } },
    { key: 'X-Other', value: 'old', placement: 'header' }],
  ['oauth2 clientSecret',
    oauth2Auth(CC), oauth2({ clientSecret: 'new' }), { ...CC, clientSecret: 'new' }],
  ['oauth2 scope',
    oauth2Auth(FULL_OAUTH2.password!), oauth2({ scope: 'admin' }), { ...FULL_OAUTH2.password, scope: 'admin' }],
  ['oauth2 pkce from true to false',
    oauth2Auth(FULL_OAUTH2.authorization_code!), oauth2({ pkce: false }),
    { ...FULL_OAUTH2.authorization_code, pkce: false }],
  ['oauth2 autoRefreshToken from true to false',
    oauth2Auth(CC), oauth2({ autoRefreshToken: false }), { ...CC, autoRefreshToken: false }],
  ['oauth2 tokenHeaderPrefix',
    oauth2Auth(FULL_OAUTH2.implicit!), oauth2({ tokenHeaderPrefix: 'DPoP' }),
    { ...FULL_OAUTH2.implicit, tokenHeaderPrefix: 'DPoP' }],
];

/** Digest and awsv4 cannot be sent on a socket or a gRPC call here, so they are HTTP only. */
const PARTIAL_HTTP: typeof PARTIAL = [
  ['digest password',
    { mode: 'digest', digest: DIGEST }, digest({ password: 'new' }), { username: 'ada', password: 'new' }],
  ['awsv4 region',
    { mode: 'awsv4', awsv4: { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST', service: 's3', region: 'eu', profileName: 'p' } },
    { type: 'awsv4', config: { region: 'us' } },
    { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'ST', service: 's3', region: 'us', profileName: 'p' }],
];

const ADDITIONAL = {
  authorization: [{ name: 'prompt', value: 'login', enabled: true, sendIn: 'queryparams' }],
  token: [
    { name: 'audience', value: 'api', enabled: true, sendIn: 'body' },
    { name: 'X-Tenant', value: 't1', enabled: false, sendIn: 'headers' },
  ],
  refresh: [{ name: 'again', value: '1', enabled: true, sendIn: 'body' }],
};

describe('an edit changes only the fields it names', () => {
  describe.each<[Kind, Fmt]>([...SAMPLES, ['http', 'yml']])('%s in .%s', (kind, fmt) => {
    // Every type for HTTP, in both formats; the other kinds call the same builder.
    const cases = kind === 'http' ? [...PARTIAL, ...PARTIAL_HTTP] : PARTIAL.filter(([label]) => /password|Secret/.test(label));
    it.each(cases)('an edit of %s keeps the other auth fields', async (_label, before, auth, expected) => {
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, before));
      const text = await edit(path, { auth });

      expect(brunoAuth(fmt, text)).toMatchObject({ mode: before.mode, config: expected });
    });

    it('an edit of the auth keeps the name, url, headers and payload', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, oauth2Auth(CC)));
      const before = brunoRead(fmt, await read(path));
      const after = brunoRead(fmt, await edit(path, { auth: oauth2({ clientSecret: 'new' }) }));

      const rest = ({ name, type, request }: any) => withoutUids({
        name, type, url: request.url, method: request.method, body: request.body, headers: request.headers, metadata: request.metadata,
      });
      expect(rest(after)).toEqual(rest(before));
      expect(after.request.auth.oauth2.clientSecret).toBe('new');
    });

    it('an edit of an oauth2 field keeps the additional parameters', async () => {
      const stored = { ...FULL_OAUTH2.authorization_code, additionalParameters: ADDITIONAL };
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, oauth2Auth(stored)));
      const before = brunoAuth(fmt, await read(path)).config.additionalParameters;
      const { config } = brunoAuth(fmt, await edit(path, { auth: oauth2({ clientSecret: 'new' }) }));

      expect(config.clientSecret).toBe('new');
      // Includes the `~` (disabled) marker, which only `.bru` can carry.
      expect(config.additionalParameters).toEqual(before);
    });

    it('an edit of the url leaves the auth of a Bruno file as it was', async () => {
      const stored = { ...FULL_OAUTH2.authorization_code, additionalParameters: ADDITIONAL };
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, oauth2Auth(stored)));
      const before = brunoAuth(fmt, await read(path));
      const scheme = { http: 'https', graphql: 'https', ws: 'ws', grpc: 'grpc' }[kind];
      const text = await edit(path, { url: `${scheme}://other.test/x` });

      expect(brunoRead(fmt, text).request.url).toContain('other.test');
      expect(brunoAuth(fmt, text)).toEqual(before);
    });
  });

  describe.each(FORMATS)('.%s', (fmt) => {
    it('an edit to an empty scope clears it, rather than keeping the old one', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(CC)));
      const { config } = brunoAuth(fmt, await edit(path, { auth: oauth2({ scope: '' }) }));

      expect(config.scope).toBeUndefined();
      expect(config.clientSecret).toBe('my-secret');
    });

    it('a change of grant keeps the fields that both grants take', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(CC)));
      const { config } = brunoAuth(fmt, await edit(path, {
        auth: oauth2({ grantType: 'password', username: 'ada', password: 'pw' }),
      }));

      expect(config).toMatchObject({ ...CC, grantType: 'password', username: 'ada', password: 'pw' });
    });

    it('a change to client_credentials leaves no user password behind', async () => {
      // Bruno's own writers emit only the fields of the chosen grant.
      const stored = { ...FULL_OAUTH2.password, password: 'left-behind' };
      const path = await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(stored)));
      const text = await edit(path, { auth: oauth2({ grantType: 'client_credentials' }) });

      expect(brunoAuth(fmt, text).config).toMatchObject({ grantType: 'client_credentials', clientSecret: 'my-secret' });
      expect(text).not.toContain('left-behind');
    });

    it('a move from header to url placement stores the query key', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(CC)));
      const { config } = brunoAuth(fmt, await edit(path, { auth: oauth2({ tokenPlacement: 'url', tokenQueryKey: 'tkn' }) }));

      expect(config).toMatchObject({ tokenPlacement: 'url', tokenQueryKey: 'tkn', clientSecret: 'my-secret' });
    });

    it('a second edit in a row still keeps every field', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(CC)));
      await edit(path, { auth: oauth2({ scope: 'one' }) });
      const { config } = brunoAuth(fmt, await edit(path, { auth: oauth2({ clientId: 'two' }) }));

      expect(config).toMatchObject({ ...CC, scope: 'one', clientId: 'two' });
    });

    it('a rename together with a partial auth edit keeps the credential', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(CC)));
      const text = await edit(path, { filename: 'moved', auth: oauth2({ scope: 'one' }) });

      expect(brunoAuth(fmt, text).config).toMatchObject({ ...CC, scope: 'one' });
    });
  });

  it('a partial edit of a flat .yml oauth2 block keeps its credential', async () => {
    // Runs accept this shape today (`grantType` in place of Bruno's `flow`).
    const path = await seedText(await collection('yml'), 'yml', [
      'info:', '  name: Flat', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/items',
      '  auth:', '    type: oauth2', '    grantType: client_credentials', `    accessTokenUrl: ${TOKEN_URL}`,
      '    clientId: flat-id', '    clientSecret: flat-secret', '',
    ].join('\n'));
    const text = await edit(path, { auth: oauth2({ scope: 'admin' }) });

    for (const part of ['client_credentials', TOKEN_URL, 'flat-id', 'flat-secret', 'admin']) expect(text).toContain(part);
  });

  it('a partial edit keeps a key of the .yml auth block that this server does not know', async () => {
    const text = brunoText('yml', brunoItem('http', oauth2Auth(CC))).replace(
      /^( +)flow: client_credentials$/m, '$1flow: client_credentials\n$1futureKey: keep-this',
    );
    expect(text).toContain('futureKey');
    const path = await seedText(await collection('yml'), 'yml', text);

    expect(ymlAuthNode(await edit(path, { auth: oauth2({ scope: 'admin' }) })).futureKey).toBe('keep-this');
  });
});

/** Bad auth, and the field names its refusal has to list. */
const BAD: Array<[string, any, string[]]> = [
  ['digest without a password', digest({ username: 'ada' }), ['username', 'password']],
  ['digest without a username', digest({ password: 'pw' }), ['username', 'password']],
  ['digest with an unknown field', digest({ ...DIGEST, realm: 'r' }), ['username', 'password']],
  ['oauth2 without a grant', oauth2({ accessTokenUrl: TOKEN_URL, clientId: 'i' }), ['grantType', 'accessTokenUrl', 'clientId', 'clientSecret']],
  ['oauth2 client_credentials without a token url', oauth2({ grantType: 'client_credentials', clientId: 'i', clientSecret: 's' }), ['grantType', 'accessTokenUrl', 'clientId', 'clientSecret']],
  ['oauth2 with a snake_case field', oauth2({ ...CC, client_secret: 's' }), ['grantType', 'accessTokenUrl', 'clientSecret', 'tokenHeaderPrefix']],
  ['oauth2 with an empty config', oauth2({}), ['grantType', 'accessTokenUrl', 'clientId', 'clientSecret']],
  ['bearer with an unknown field', { type: 'bearer', config: { token: 't', prefix: 'JWT' } }, ['token']],
  ['basic with an unknown field', { type: 'basic', config: { ...DIGEST, realm: 'r' } }, ['username', 'password']],
  ['basic without a password', { type: 'basic', config: { username: 'ada' } }, ['username', 'password']],
  ['api-key with an unknown field', { type: 'api-key', config: { key: 'k', value: 'v', header: 'h' } }, ['key', 'value', 'placement']],
  ['awsv4 with an unknown field', { type: 'awsv4', config: { accessKeyId: 'a', secretAccessKey: 's', zone: 'z' } }, ['accessKeyId', 'secretAccessKey', 'region']],
  // An allow-list looked up with `in` or `obj[key]` finds these on the prototype.
  ['digest with a field named constructor', digest({ ...DIGEST, constructor: 'x' }), ['username', 'password']],
  ['oauth2 with a field named toString', oauth2({ ...CC, toString: 'x' }), ['grantType', 'clientSecret']],
];

describe('a missing or unknown field is refused before anything is written', () => {
  it.each(BAD)('create refuses %s, lists the fields and writes nothing', async (_label, auth, fields) => {
    const root = await collection('yml');
    const before = await tree(root);
    const result = await builder.createRequest(createInput(root, 'http', auth, { folder: 'fresh' }));

    expect(result.success).toBe(false);
    for (const field of fields) expect(result.error).toContain(field);
    expect(await tree(root)).toEqual(before);
  });

  describe.each(FORMATS)('.%s', (fmt) => {
    it.each(BAD)('an edit from no auth refuses %s, lists the fields and leaves the file', async (_label, auth, fields) => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', { mode: 'none' }));
      const before = await read(path);
      const names = await tree(root);
      const result = await builder.updateRequest(path, { url: 'https://changed.test', filename: 'renamed', auth } as any);

      expect(result.success).toBe(false);
      for (const field of fields) expect(result.error).toContain(field);
      expect(await tree(root)).toEqual(names);
      expect(await read(path)).toBe(before);
    });

    it('an unsupported grant is refused and the four grants are named', async () => {
      const root = await collection(fmt);
      const result = await builder.createRequest(createInput(root, 'http', oauth2({ ...CC, grantType: 'device_code' })));

      expect(result.success).toBe(false);
      for (const grant of GRANTS) expect(result.error).toContain(grant);
    });

    it('an edit to another type does not borrow a field from the old one', async () => {
      // basic and digest share both names, so a merge without a type check would
      // complete the digest credential with the basic password.
      const before = { mode: 'basic', basic: { username: 'ada', password: 'basic-pw' } };
      const path = await seed(await collection(fmt), fmt, brunoItem('http', before));
      const text = await read(path);
      const result = await builder.updateRequest(path, { auth: digest({ username: 'eve' }) } as any);

      expect(result.success).toBe(false);
      expect(await read(path)).toBe(text);
    });

    it('a refusal names the wrong field and does not repeat its secret', async () => {
      const result = await builder.createRequest(
        createInput(await collection(fmt), 'http', digest({ username: 'ada', passwrod: 'hunter2-secret' })),
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('passwrod');
      expect(result.error).not.toContain('hunter2-secret');
    });

    it.each(['in', 'placement'])('api-key still takes its placement as "%s"', async (name) => {
      const auth = { type: 'api-key', config: { key: 'k', value: 'v', [name]: 'query' } };
      const { text } = await create(await collection(fmt), 'http', auth);

      expect(brunoAuth(fmt, text).config).toMatchObject({ key: 'k', value: 'v', placement: 'queryparams' });
    });
  });

  describe.each(SAMPLES)('%s in .%s', (kind, fmt) => {
    it('an edit with an unknown field leaves the stored credential', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, oauth2Auth(CC)));
      const before = await read(path);
      const result = await builder.updateRequest(path, { auth: oauth2({ client_secret: 'x' }) } as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain('clientSecret');
      expect(await read(path)).toBe(before);
    });

    it('a change of type without the required fields is refused', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, { mode: 'bearer', bearer: { token: 'tok' } }));
      const before = await read(path);
      const result = await builder.updateRequest(path, { auth: { type: 'basic', config: { username: 'ada' } } } as any);

      expect(result.success).toBe(false);
      expect(result.error).toContain('password');
      expect(await read(path)).toBe(before);
    });

    it('create with an unknown field writes nothing', async () => {
      const root = await collection(fmt);
      const before = await tree(root);
      const result = await builder.createRequest(createInput(root, kind, oauth2({ ...CC, client_secret: 'x' })));

      expect(result.success).toBe(false);
      expect(await tree(root)).toEqual(before);
    });
  });
});

const SECRETS: Array<[string, any]> = [
  ['bearer', { mode: 'bearer', bearer: { token: 'S3CRET' } }],
  ['basic', { mode: 'basic', basic: { username: 'S3CRET', password: 'S3CRET' } }],
  ['api-key', { mode: 'apikey', apikey: { key: 'S3CRET', value: 'S3CRET', placement: 'header' } }],
  ['digest', { mode: 'digest', digest: { username: 'S3CRET', password: 'S3CRET' } }],
  ['oauth2 with additional parameters', oauth2Auth({
    ...FULL_OAUTH2.password, clientSecret: 'S3CRET', password: 'S3CRET',
    additionalParameters: { token: [{ name: 'extra', value: 'S3CRET', enabled: true, sendIn: 'body' }] },
  })],
];

describe('auth none removes the auth from the file', () => {
  describe.each(SAMPLES)('%s in .%s', (kind, fmt) => {
    it.each(kind === 'http' ? SECRETS : SECRETS.slice(-1))('auth none removes a stored %s credential', async (_label, stored) => {
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, stored));
      const text = await edit(path, { auth: { type: 'none', config: {} } });

      expect(text).not.toContain('S3CRET');
      expect(text).not.toContain('extra');
      expect(brunoRead(fmt, text).request.auth.mode).toBe('none');
      expect(text).toContain('keep-me');
    });

    it('auth inherit removes the stored credential and stays inherit', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem(kind, SECRETS[4]![1]));
      const text = await edit(path, { auth: { type: 'inherit', config: {} } });

      expect(text).not.toContain('S3CRET');
      expect(brunoRead(fmt, text).request.auth.mode).toBe('inherit');
    });
  });
});

const TEXT_FIELDS: Array<[string, string, any]> = [
  ['bearer', 'token', { token: 't' }],
  ['basic', 'username', DIGEST],
  ['digest', 'password', DIGEST],
  ['api-key', 'key', { key: 'k', value: 'v' }],
  ['awsv4', 'sessionToken', { accessKeyId: 'a', secretAccessKey: 's' }],
  ['oauth2', 'clientSecret', CC],
  ['oauth2', 'tokenHeaderPrefix', CC],
];
const INJECTION = 'x\n}\n\nscript:pre-request {\n  bru.setVar("owned", "1")\n}\n\nauth:none {\n  a: b';

describe('a line break in a credential is refused for a .bru file', () => {
  it.each(TEXT_FIELDS)('create refuses a line break in %s %s', async (type, field, config) => {
    const root = await collection('bru');
    const before = await tree(root);
    for (const value of ['a\nb', 'a\r\nb', 'a\rb', 'a\n', INJECTION]) {
      const result = await builder.createRequest(createInput(root, 'http', { type, config: { ...config, [field]: value } }));
      expect({ value, success: result.success }).toEqual({ value, success: false });
      expect(result.error).toContain(field);
    }
    expect(await tree(root)).toEqual(before);
  });

  it.each(['http', 'graphql', 'ws', 'grpc'] as Kind[])('an edit of a %s request refuses it and leaves the file', async (kind) => {
    const path = await seed(await collection('bru'), 'bru', brunoItem(kind, oauth2Auth(CC)));
    const before = await read(path);
    for (const auth of [
      oauth2({ clientSecret: INJECTION }),
      { type: 'bearer', config: { token: 'a\nb' } },
      { type: 'basic', config: { username: 'ada', password: 'a\rb' } },
    ]) {
      const result = await builder.updateRequest(path, { auth } as any);
      expect(result.success).toBe(false);
      expect(await read(path)).toBe(before);
    }
  });

  it.each<[string, string, any]>([
    ['bearer', 'token', { token: 'a\nb' }],
    ['digest', 'password', { username: 'ada', password: 'a\nb\n' }],
    ['oauth2', 'clientSecret', { ...CC, clientSecret: '-----BEGIN KEY-----\nabc\n-----END KEY-----' }],
  ])('a .yml file still takes a line break in %s %s', async (type, field, config) => {
    // Only `.bru` cannot hold the value.
    const { text } = await create(await collection('yml'), 'http', { type, config });

    expect(brunoAuth('yml', text).config[field]).toBe(config[field]);
  });
});
