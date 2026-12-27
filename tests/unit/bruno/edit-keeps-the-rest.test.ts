/**
 * What an edit does to the parts of a file it does not name.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { parseDocument, isScalar, visit } from 'yaml';
import { parseYamlRequest } from '../../../src/bruno/yaml-parser';
import {
  FORMATS, FULL_OAUTH2, type Fmt, type Kind,
  brunoAuth, brunoItem, brunoRead, brunoText, builder, cleanUp, collection, edit, oauth2Auth, read, seed, seedText, withoutUids, ymlAuthNode,
} from '../../helpers/bruno-files';

afterAll(cleanUp);

const BLOCK: Record<Kind, string> = { http: 'http', graphql: 'graphql', ws: 'websocket', grpc: 'grpc' };
const TYPE: Record<Kind, string> = { http: 'http', graphql: 'graphql', ws: 'websocket', grpc: 'grpc' };

/** A request with one unquoted number in a place that takes text. */
function withNumber(kind: Kind, place: string, number: string): string {
  const at = (name: string, other: string): string => (place === name ? number : other);
  const headers = kind === 'grpc' ? 'metadata' : 'headers';
  const lines = [
    'info:', `  name: ${at('name', 'Numbers')}`, `  type: ${TYPE[kind]}`, '  seq: 1',
    `${BLOCK[kind]}:`,
    ...(kind === 'http' || kind === 'graphql' ? ['  method: POST'] : []),
    ...(kind === 'grpc' ? ['  method: /greet.Greeter/Hello', '  methodType: unary', '  protoFilePath: protos/greet.proto'] : []),
    `  url: ${{ http: 'https', graphql: 'https', ws: 'ws', grpc: 'grpc' }[kind]}://api.test/x`,
    `  ${headers}:`, '    - name: X-Num', `      value: ${at('header', 'text')}`,
    ...(kind === 'http' ? [
      '  params:', '    - name: page', `      value: ${at('param', 'text')}`, '      type: query',
      '  body:', '    type: form-urlencoded', '    data:', '      - name: f', `        value: ${at('form field', 'text')}`,
    ] : []),
    ...(kind === 'graphql' ? ['  body:', '    query: "{ me }"'] : []),
    ...(kind === 'ws' ? ['  message:', '    type: text', `    data: ${at('message', 'text')}`] : []),
    '  auth:', '    type: basic', '    username: ada', `    password: ${at('password', 'text')}`,
    'runtime:', '  variables:', '    - name: v', `      value: ${at('variable', 'text')}`,
    '  assertions:', '    - expression: res.body.n', '      operator: eq', `      value: ${at('assertion', 'text')}`,
    'settings:', '  timeout: 1500',
    `x-unknown: ${at('unknown key', 'text')}`, '',
  ];
  return lines.join('\n');
}

const PLACES: Array<[Kind, string]> = [
  ['http', 'name'], ['http', 'header'], ['http', 'param'], ['http', 'form field'], ['http', 'password'], ['http', 'variable'],
  ['http', 'assertion'], ['http', 'unknown key'],
  ['graphql', 'header'], ['graphql', 'password'],
  ['ws', 'header'], ['ws', 'password'], ['ws', 'message'],
  ['grpc', 'header'], ['grpc', 'password'],
];

/** The source text of every scalar, without quotes. */
function scalars(text: string): Array<{ source: string; quoted: boolean }> {
  const found: Array<{ source: string; quoted: boolean }> = [];
  visit(parseDocument(text), {
    Scalar(key, node) {
      if (key === 'key' || !isScalar(node)) return;
      found.push({ source: node.source ?? String(node.value), quoted: String(node.type).startsWith('QUOTE') });
    },
  });
  return found;
}

describe('an edit of something else does not change an unquoted number in a .yml file', () => {
  describe.each(PLACES)('%s, in the %s', (kind, place) => {
    it('keeps its digits and stays unquoted', async () => {
      const number = '1.10';
      const path = await seedText(await collection('yml'), 'yml', withNumber(kind, place, number));
      const text = await edit(path, { url: `${{ http: 'https', graphql: 'https', ws: 'ws', grpc: 'grpc' }[kind]}://other.test/y` });

      expect(text).toContain('other.test');
      // Quotes would change the type that Bruno reads.
      expect(scalars(text).filter(({ source }) => source === number)).toEqual([{ source: number, quoted: false }]);
    });
  });

  it.each([
    ['the auth', { auth: { type: 'bearer', config: { token: 'new' } } }],
    ['the body', { body: { type: 'json', content: '{"a":1}' } }],
    ['the settings', { settings: { timeout: 9000 } }],
    ['the name', { name: 'Other' }],
    ['another variable', { vars: { preRequest: [{ name: 'w', value: 'x' }] } }],
    ['another header', { headers: { 'X-New': '1' } }],
    ['the file name', { filename: 'moved' }],
  ])('an edit of %s keeps the numbers elsewhere', async (label, updates) => {
    const place = label === 'another header' ? 'param' : 'header';
    const path = await seedText(await collection('yml'), 'yml', withNumber('http', place, '0123'));
    expect(await edit(path, updates)).toMatch(/value: 0123$/m);
  });

  it.each(['0123', '9007199254740993', '0x1F', '1e3', '0o17', '+5', '.5', '1_000', '-0', 'true'])(
    'the unquoted value %s keeps its spelling', async (value) => {
      const path = await seedText(await collection('yml'), 'yml', withNumber('http', 'header', value));
      expect(scalars(await edit(path, { url: 'https://other.test/y' })).filter(({ source }) => source === value))
        .toContainEqual({ source: value, quoted: false });
    },
  );

  it('a quoted number stays text', async () => {
    const path = await seedText(await collection('yml'), 'yml', withNumber('http', 'header', '"0123"'));
    const text = await edit(path, { url: 'https://other.test/y' });

    expect(brunoRead('yml', text).request.headers[0].value).toBe('0123');
    expect(scalars(text)).toContainEqual({ source: '0123', quoted: true });
  });

  it('settings and seq are still numbers for Bruno after an edit', async () => {
    const path = await seedText(await collection('yml'), 'yml', withNumber('http', 'header', '0123'));
    const item = brunoRead('yml', await edit(path, { url: 'https://other.test/y' }));

    expect(item.settings.timeout).toBe(1500);
    expect(item.seq).toBe(1);
  });

  it('a number written with a header edit does not change the type of its neighbour', async () => {
    const path = await seedText(await collection('yml'), 'yml', withNumber('http', 'header', '1.10'));
    const text = await edit(path, { headers: { 'X-New': '0123' } });

    // The new value is a string for the caller, so it must read back as one.
    const added = brunoRead('yml', text).request.headers.find((header: any) => header.name === 'X-New');
    expect(added.value).toBe('0123');
  });

  it('a list under a gRPC message keeps its number', async () => {
    const source = withNumber('grpc', 'header', 'text').replace(
      '  auth:', '  message:\n    - title: m\n      message: [1.10, 2]\n  auth:',
    );
    const path = await seedText(await collection('yml'), 'yml', source);
    const text = await edit(path, { url: 'grpc://other.test' });

    // Text in place of the number would send `["1.10"]`.
    expect(text).not.toMatch(/["']1\.10?["']/);
    expect(text).toMatch(/1\.10\b/);
  });
});

/** Every field of a Bruno file, so that a lost one shows up by name. */
const comparable = (fmt: Fmt, text: string): any => {
  const { request, settings, name, seq, tags } = brunoRead(fmt, text);
  const { url: _u, ...rest } = request;
  return withoutUids({ name, seq, tags, settings, ...rest });
};

describe('an edit of the url keeps every other part of a file that Bruno wrote', () => {
  const rich = (kind: Kind, auth: any) => {
    const item = brunoItem(kind, auth, {
      headers: [
        { name: 'X-On', value: '0123', enabled: true }, { name: 'X-Off', value: 'v', enabled: false },
        { name: 'X-Twice', value: '1', enabled: true }, { name: 'X-Twice', value: '2', enabled: true },
      ],
      vars: { req: [{ name: 'a', value: '1.10', enabled: true, local: false }], res: [{ name: 'b', value: 'res.body.id', enabled: true, local: false }] },
      script: { req: 'const a = 1;\n\nbru.setVar("a", a);', res: 'const b = 2;' },
      tests: 'test("ok", function() {\n  expect(res.status).to.equal(200);\n});',
      assertions: [{ name: 'res.status', value: 'eq 200', enabled: true }],
      docs: '# Title\n\nSome text: with a colon.',
    });
    return { ...item, tags: ['smoke'] };
  };

  it.each<[string, any]>([
    ['oauth2 authorization_code with PKCE', oauth2Auth(FULL_OAUTH2.authorization_code!)],
    ['oauth2 password', oauth2Auth(FULL_OAUTH2.password!)],
    ['digest', { mode: 'digest', digest: { username: 'ada', password: '0123' } }],
    ['api-key', { mode: 'apikey', apikey: { key: 'k', value: '1.10', placement: 'queryparams' } }],
    ['wsse, which this server does not write', { mode: 'wsse', wsse: { username: 'ada', password: 'pw' } }],
    ['ntlm, which this server does not write', { mode: 'ntlm', ntlm: { username: 'ada', password: 'pw', domain: 'd' } }],
  ])('http with %s', async (_label, auth) => {
    for (const fmt of FORMATS) {
      const path = await seed(await collection(fmt), fmt, rich('http', auth));
      const before = comparable(fmt, await read(path));
      expect({ fmt, ...comparable(fmt, await edit(path, { url: 'https://other.test/y' })) }).toEqual({ fmt, ...before });
    }
  });

  it.each<[Kind, Fmt]>([['graphql', 'bru'], ['graphql', 'yml'], ['ws', 'bru'], ['ws', 'yml'], ['grpc', 'bru'], ['grpc', 'yml']])(
    '%s in .%s', async (kind, fmt) => {
      const path = await seed(await collection(fmt), fmt, rich(kind, { mode: 'basic', basic: { username: 'ada', password: 'pw' } }));
      const before = comparable(fmt, await read(path));
      const scheme = { http: 'https', graphql: 'https', ws: 'ws', grpc: 'grpc' }[kind];
      expect(comparable(fmt, await edit(path, { url: `${scheme}://other.test/y` }))).toEqual(before);
    },
  );
});

describe('a GraphQL request that gets another body becomes an HTTP request', () => {
  const BODIES: Array<[string, any, string]> = [
    ['json', { type: 'json', content: '{"new":1}' }, 'json'],
    ['text', { type: 'text', content: 'new' }, 'text'],
    ['form-urlencoded', { type: 'form-urlencoded', formData: [{ name: 'new', value: '1' }] }, 'formUrlEncoded'],
  ];

  describe.each(FORMATS)('.%s', (fmt) => {
    it.each(BODIES)('with a %s body Bruno opens it as http and nothing else is lost', async (_label, body, mode) => {
      const path = await seed(await collection(fmt), fmt, brunoItem('graphql', { mode: 'basic', basic: { username: 'ada', password: 'pw' } }, {
        params: [{ name: 'p', value: '1', type: 'query', enabled: true }], url: 'https://api.test/graphql?p=1',
      }));
      const before = brunoRead(fmt, await read(path));
      const text = await edit(path, { body });
      const after = brunoRead(fmt, text);

      expect(after.type).toBe('http-request');
      expect(after.request.body.mode).toBe(mode);
      expect(JSON.stringify(after.request.body[mode])).toContain('new');
      expect(text).not.toMatch(/query Me|graphql:|type: graphql/);
      for (const key of ['url', 'method', 'params', 'headers', 'auth']) {
        expect(withoutUids({ [key]: after.request[key] })).toEqual(withoutUids({ [key]: before.request[key] }));
      }
    });

    it('with a new GraphQL body it stays a GraphQL request', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('graphql', { mode: 'none' }));
      const after = brunoRead(fmt, await edit(path, { body: { type: 'graphql', content: '{ other }' } }));

      expect(after.type).toBe('graphql-request');
      expect(after.request.body.graphql.query).toContain('{ other }');
    });

    it('an edit without a body leaves it a GraphQL request', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('graphql', { mode: 'none' }));
      const after = brunoRead(fmt, await edit(path, { url: 'https://other.test/graphql', headers: { 'X-New': '1' } }));

      expect(after.type).toBe('graphql-request');
      expect(after.request.body.graphql).toEqual({ query: expect.stringContaining('query Me'), variables: expect.stringContaining('"v"') });
    });
  });

  it('keys of the .yml graphql block that this server does not know move with the request', async () => {
    const source = brunoText('yml', brunoItem('graphql', { mode: 'none' })).replace(/^( +)method: POST$/m, '$1method: POST\n$1x-owner: team-a');
    const path = await seedText(await collection('yml'), 'yml', source);

    expect(await edit(path, { body: { type: 'json', content: '{}' } })).toContain('x-owner: team-a');
  });
});

describe('body none removes the body from the file', () => {
  const BODIES: Array<[string, any]> = [
    ['json', { mode: 'json', json: '{"gone":1}' }],
    ['text', { mode: 'text', text: 'gone' }],
    ['form-urlencoded', { mode: 'formUrlEncoded', formUrlEncoded: [{ name: 'gone', value: '1', enabled: true }] }],
    ['multipart', { mode: 'multipartForm', multipartForm: [{ name: 'gone', value: '1', type: 'text', enabled: true }] }],
  ];

  describe.each(FORMATS)('.%s', (fmt) => {
    it.each(BODIES)('a %s body', async (_label, body) => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', { mode: 'bearer', bearer: { token: 'tok' } }, { body }));
      const text = await edit(path, { body: { type: 'none' } });

      expect(text).not.toContain('gone');
      expect(brunoRead(fmt, text).request.body.mode).toBe('none');
      expect(brunoAuth(fmt, text).config.token).toBe('tok');
      expect(text).toContain('keep-me');
    });

    it('a GraphQL query and its variables', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('graphql', { mode: 'none' }));
      const text = await edit(path, { body: { type: 'none' } });

      expect(text).not.toMatch(/query Me|"v"/);
      expect(brunoRead(fmt, text).request.url).toBe('https://api.test/graphql');
    });
  });
});

describe('a credential on several lines that a .bru file already holds', () => {
  // Bruno's reader takes a `'''` block here. Its writer has no form for it and
  // writes a file that nothing can open, so an edit is refused.
  const block = "'''\n    line one\n    line two\n  '''";

  it.each<[string, any]>([
    ['oauth2 client secret', oauth2Auth({ ...FULL_OAUTH2.client_credentials, clientSecret: 'REPLACE' })],
    ['bearer token', { mode: 'bearer', bearer: { token: 'REPLACE' } }],
    ['basic password', { mode: 'basic', basic: { username: 'ada', password: 'REPLACE' } }],
    ['digest password', { mode: 'digest', digest: { username: 'ada', password: 'REPLACE' } }],
  ])('an unrelated edit of a %s is refused, and the file stays', async (_label, auth) => {
    const source = brunoText('bru', brunoItem('http', auth)).replace('REPLACE', () => block);
    const before = brunoAuth('bru', source);
    expect(JSON.stringify(before)).toContain('line one\\nline two');
    const path = await seedText(await collection('bru'), 'bru', source);
    const result = await builder.updateRequest(path, { url: 'https://other.test/y' } as any);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('has a line break in it, which a .bru file cannot hold') });
    expect(result.error).not.toContain('line one');
    expect(await read(path)).toBe(source);
  });
});

it('the credential of a .yml oauth2 block without its grant stays when an edit names the grant', async () => {
  const text = brunoText('yml', brunoItem('http', oauth2Auth(FULL_OAUTH2.client_credentials!))).replace(/^ +flow: .*\n/m, '');
  const path = await seedText(await collection('yml'), 'yml', text);
  const after = await edit(path, { auth: { type: 'oauth2', config: { grantType: 'client_credentials' } } });
  expect(brunoAuth('yml', after).config).toMatchObject(FULL_OAUTH2.client_credentials!);
});

it('reading a .bru file with additional parameters does not warn that they would be lost', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const additionalParameters = { token: [{ name: 'audience', value: 'api', enabled: true, sendIn: 'body' }] };
  const path = await seed(await collection('bru'), 'bru', brunoItem('http', oauth2Auth({ ...FULL_OAUTH2.client_credentials, additionalParameters })));
  await edit(path, { url: 'https://other.test/y' });
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
});

it('a JSON body, a variable or an assertion that holds a structure keeps it', async () => {
  const text = ['info:', '  name: r', '  type: http', '  seq: 1', 'http:', '  method: POST', '  url: https://api.test/x',
    '  body:', '    type: json', '    data: [1, { a: 2 }]',
    'runtime:', '  variables:', '    - name: v', '      value: { type: object, data: { p: 1.10 } }',
    '  assertions:', '    - expression: res.body', '      operator: eq', '      value: { p: 1.10 }', ''].join('\n');
  const after = await edit(await seedText(await collection('yml'), 'yml', text), { url: 'https://other.test/y' });
  const { http, runtime } = parseDocument(after).toJS();
  expect(JSON.parse(http.body.data)).toEqual([1, { a: 2 }]);
  expect(runtime.variables[0].value.type).toBe('object');
  for (const value of [runtime.variables[0].value.data, runtime.assertions[0].value]) {
    expect(JSON.parse(value)).toEqual({ p: 1.1 });
  }
});

it('a variable of the older vars block that holds a structure keeps it', async () => {
  const text = ['info:', '  name: r', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/x',
    'vars:', '  preRequest:', '    - name: old', '      value: { p: 1.10 }', ''].join('\n');
  const path = await seedText(await collection('yml'), 'yml', text);
  const after = parseDocument(await edit(path, { url: 'https://other.test/y' })).toJS();
  const [{ value }] = after.vars?.preRequest ?? after.runtime.variables;
  expect(JSON.parse(value)).toEqual({ p: 1.1 });
});

describe('an oauth2 block of a .yml file written by hand, without flow', () => {
  const block = (...lines: string[]): string => ['info:', '  name: r', '  type: http', '  seq: 1', 'http:', '  method: GET',
    '  url: https://api.test/x', '  auth:', '    type: oauth2', ...lines.map((line) => `    ${line}`), ''].join('\n');
  const CREDENTIAL = { clientId: 'id', clientSecret: 'secret', accessTokenUrl: 'https://idp.test/token' };
  const FLAT = Object.entries(CREDENTIAL).map(([name, value]) => `${name}: ${value}`);

  it('keeps its flat fields next to a nested part', async () => {
    const path = await seedText(await collection('yml'), 'yml', block('grantType: client_credentials', ...FLAT, 'tokenConfig: { id: mine }'));
    expect(brunoAuth('yml', await edit(path, { auth: { type: 'oauth2', config: { scope: 's' } } })).config)
      .toMatchObject({ ...CREDENTIAL, scope: 's', credentialsId: 'mine' });
  });

  it('keeps PKCE and the settings when they are its only nested parts', async () => {
    const path = await seedText(await collection('yml'), 'yml',
      block('authorizationUrl: https://idp.test/a', ...FLAT, 'pkce: {}', 'settings: { autoFetchToken: false }'));
    expect(brunoAuth('yml', await edit(path, { auth: { type: 'oauth2', config: { grantType: 'authorization_code' } } })).config)
      .toMatchObject({ ...CREDENTIAL, pkce: true, autoFetchToken: false });
  });
});

it.each(FORMATS)('a new grant drops the parameters of a request it does not make, in .%s', async (fmt) => {
  const one = [{ name: 'a', value: 'b', enabled: true, sendIn: 'headers' }];
  const stored = { ...FULL_OAUTH2.authorization_code, additionalParameters: { authorization: one, token: one } };
  const path = await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(stored)));
  const change = (config: object): Promise<string> => edit(path, { auth: { type: 'oauth2', config } });
  const listed = (text: string): string[] => ['authorization', 'token'].filter((name) =>
    text.includes(fmt === 'yml' ? { authorization: 'authorizationRequest', token: 'accessTokenRequest' }[name]!
      : { authorization: 'auth_req', token: 'access_token_req' }[name]!));

  expect(listed(await change({ scope: 'x' }))).toEqual(['authorization', 'token']);
  expect(listed(await change({ grantType: 'client_credentials' }))).toEqual(['token']);
  expect(listed(await change({ grantType: 'implicit', authorizationUrl: 'https://idp.test/a' }))).toEqual([]);
});

it('additional parameters without an oauth2 block are reported, because a save drops them', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const path = await seedText(await collection('bru'), 'bru', 'meta {\n  name: r\n  type: http\n  seq: 1\n}\n\nget {\n  url: https://api.test/x\n  body: none\n  auth: none\n}\n\n'
    + 'auth:oauth2:additional_params:access_token_req:body {\n  a: b\n}\n');
  await edit(path, { url: 'https://other.test/y' });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('additional parameters'));
  warn.mockRestore();
});

it.each([
  ['between', '[1, 3]', '1,3'], ['eq', '[a]', 'a'], ['contains', '[1.10]', '1.1'],
  ['between', '[a, 1.10]', 'a,1.1'], ['between', '[1.10, [0123, ~]]', '1.1,123,'],
])(
  'an assertion %s with the list %s keeps the text Bruno reads for it', async (operator, list, text) => {
    const content = ['info:', '  name: r', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/x',
      'runtime:', '  assertions:', '    - expression: res.body.n', `      operator: ${operator}`, `      value: ${list}`,
      'vars:', '  preRequest:', '    - name: old', `      value: ${list}`, ''].join('\n');
    expect(parseYamlRequest(content).assert).toEqual([{ name: 'res.body.n', value: `${operator} ${text}` }]);
    expect(parseYamlRequest(content).vars?.preRequest?.[0]?.value).toBe(text);
    const after = await edit(await seedText(await collection('yml'), 'yml', content), { url: 'https://other.test/y' });
    expect(parseYamlRequest(after).assert).toEqual([{ name: 'res.body.n', value: `${operator} ${text}` }]);
    expect(parseYamlRequest(after).vars?.preRequest?.[0]?.value).toBe(text);
  },
);

it('an edit of something else keeps the value of a list, wherever the file has it, and of a post-response number', async () => {
  const content = ['info:', '  name: r', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/x',
    '  headers:', '    - name: h', '      value: [1.10, 2]', '  params:', '    - name: q', '      value: [1.10, 2]', '      type: query',
    'assert:', '  - name: res.body.n', '    value: [1.10, 2]',
    'vars:', '  postResponse:', '    - name: v', '      value: 1.10', ''].join('\n');
  const values = (text: string): unknown => {
    const { http, vars } = parseYamlRequest(text);
    return [http?.headers?.[0]?.value, http?.params?.[0]?.value, vars?.postResponse?.[0]?.value];
  };
  expect(values(content)).toEqual(['1.1,2', '1.1,2', '1.1']);
  const after = await edit(await seedText(await collection('yml'), 'yml', content), { method: 'POST' });
  expect(values(after)).toEqual(['1.1,2', '1.1,2', '1.1']);
  expect(parseYamlRequest(after).assert).toEqual([{ name: 'res.body.n', value: 'eq 1.1,2' }]);
});

it.each([['!!binary aGk=', 'hi'], ['[!!binary aGk=, 2]', 'hi,2']])('an edit of something else keeps a header written as %s', async (written, text) => {
  const content = ['info:', '  name: r', '  type: http', '  seq: 1', 'http:', '  method: GET', '  url: https://api.test/x',
    '  headers:', '    - name: h', `      value: ${written}`, ''].join('\n');
  const after = await edit(await seedText(await collection('yml'), 'yml', content), { method: 'POST' });
  expect(parseYamlRequest(after).http?.headers?.[0]?.value).toBe(text);
});

it.each([' pw', 'pw ', "'''pw'''", "'''pw"])('a password that a .bru file would change is refused, and stored in a .yml file (%j)', async (password) => {
  const auth = { type: 'digest', config: { username: 'ada', password } };
  for (const fmt of ['bru', 'yml'] as const) {
    const root = await collection(fmt);
    const result = await builder.createRequest({ collectionPath: root, name: 'made', method: 'GET', url: 'https://api.test', auth } as any);
    expect(result.success).toBe(fmt === 'yml');
    if (result.success) expect(brunoAuth(fmt, await read(result.path!)).config.password).toBe(password);
    else expect(result.error).toMatch(/^password starts .* which a \.bru file cannot hold$/);
  }
});

it.each<[string, any, any]>([
  ['a text with \'\'\' inside it', { type: 'bearer', config: { token: "a'''b'''" } }, { token: "a'''b'''" }],
  ['a token with a space after it, which Bruno trims', { type: 'bearer', config: { token: 'abc ' } }, { token: 'abc' }],
  ['a token that starts with ~', { type: 'bearer', config: { token: '~abc' } }, { token: '~abc' }],
])('a .bru file takes %s', async (_label, auth, expected) => {
  const result = await builder.createRequest({
    collectionPath: await collection('bru'), name: 'made', method: 'GET', url: 'https://api.test', auth,
  } as any);
  expect(result).toMatchObject({ success: true });
  expect(brunoAuth('bru', await read(result.path!)).config).toMatchObject(expected);
});

it('a .bru file takes an additional parameter whose value starts with ~ or has a tab', async () => {
  const token = ['~a', 'a\tb'].map((value, index) => ({ name: `p${index}`, value, enabled: true, sendIn: 'body' }));
  const result = await builder.createRequest({
    collectionPath: await collection('bru'), name: 'made', method: 'GET', url: 'https://api.test',
    auth: { type: 'oauth2', config: { ...FULL_OAUTH2.client_credentials, additionalParameters: { token } } },
  } as any);
  expect(result).toMatchObject({ success: true });
  expect(brunoAuth('bru', await read(result.path!)).config.additionalParameters).toEqual({ token });
});

it.each(['who the token is for', 'two\nlines', "'''quoted"])('an edit of the url keeps the description of an additional parameter in a .bru file (%j)', async (description) => {
  const token = [{ name: 'audience', value: 'api', enabled: true, sendIn: 'body', description }];
  const source = brunoText('bru', brunoItem('http', oauth2Auth({ ...FULL_OAUTH2.client_credentials, additionalParameters: { token } })));
  expect(JSON.stringify(brunoAuth('bru', source))).toContain(JSON.stringify(description).slice(1, -1));
  const after = await edit(await seedText(await collection('bru'), 'bru', source), { url: 'https://other.test' });
  expect(brunoAuth('bru', after)).toEqual(brunoAuth('bru', source));
});

it('an edit of the scope keeps a token in the url whose key is empty', async () => {
  const { tokenHeaderPrefix: _prefix, ...fields } = FULL_OAUTH2.client_credentials! as any;
  const stored = brunoText('yml', brunoItem('http', oauth2Auth({ ...fields, tokenPlacement: 'url', tokenQueryKey: null })));
  expect(stored).toContain('query: null');
  const after = await edit(await seedText(await collection('yml'), 'yml', stored), { auth: { type: 'oauth2', config: { scope: 'more' } } });
  expect(brunoAuth('yml', after).config).toMatchObject({ scope: 'more', tokenPlacement: 'url' });
});

it('a stored choice that a caller could not make can be passed back', async () => {
  const stored = brunoText('yml', brunoItem('http', oauth2Auth(FULL_OAUTH2.client_credentials))).replace(/source: \w+/, 'source: other_token');
  const path = await seedText(await collection('yml'), 'yml', stored);
  expect(brunoAuth('yml', await edit(path, { auth: { type: 'oauth2', config: { tokenSource: 'other_token' } } })).config)
    .toMatchObject({ tokenSource: 'other_token' });
});

describe("a stored credential that starts with '''", () => {
  const stored = (more = {}) => brunoText('bru', brunoItem('http', { mode: 'bearer', bearer: { token: "'''abc" } }, more));

  it('stays through an edit of the url, and can be passed back', async () => {
    const path = await seedText(await collection('bru'), 'bru', stored());
    await edit(path, { url: 'https://other.test' });
    const after = await edit(path, { auth: { type: 'bearer', config: { token: "'''abc" } } });
    expect(brunoAuth('bru', after).config).toEqual({ token: "'''abc" });
  });

  it("stops an edit that puts another ''' after it, which Bruno could not read", async () => {
    const path = await seedText(await collection('bru'), 'bru', stored());
    const result = await builder.updateRequest(path, { body: { type: 'json', content: '{"a":"\'\'\'"}' } } as any);
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("token starts with '''") });
    expect(await read(path)).toBe(stored());
  });

  it.each([
    ["'''", 'line one\nline two'],
    ["'''abc", "x'''abc"],
  ])('is judged by what follows it, not by a header before it (%j)', async (token, header) => {
    const text = brunoText('bru', brunoItem('http', { mode: 'bearer', bearer: { token } }, {
      headers: [{ name: 'X-Before', value: header, enabled: true }],
    }));
    const after = await edit(await seedText(await collection('bru'), 'bru', text), { url: 'https://other.test' });
    expect(brunoAuth('bru', after).config).toEqual({ token });
  });

  it("is not taken for the description of its parameter", async () => {
    const token = [{ name: 'n', value: "'''abc", sendIn: 'headers', enabled: true, description: "'''abc" }];
    const text = brunoText('bru', brunoItem('http', oauth2Auth({ ...FULL_OAUTH2.client_credentials, additionalParameters: { token } })));
    const after = await edit(await seedText(await collection('bru'), 'bru', text), { url: 'https://other.test' });
    expect(brunoAuth('bru', after).config).toEqual(brunoAuth('bru', text).config);
  });

  it('can be the value of an additional parameter that is passed back', async () => {
    const additionalParameters = { token: [{ name: 'n', value: "'''abc", sendIn: 'headers', enabled: true }] };
    const text = brunoText('bru', brunoItem('http', oauth2Auth({ ...FULL_OAUTH2.client_credentials, additionalParameters })));
    const path = await seedText(await collection('bru'), 'bru', text);
    const pass = (value: string): Promise<string> => edit(path, {
      auth: { type: 'oauth2', config: { additionalParameters: { token: [{ ...additionalParameters.token[0], value }] } } },
    });
    expect(withoutUids(brunoAuth('bru', await pass("'''abc")).config.additionalParameters)).toMatchObject(additionalParameters);
    await expect(pass("'''new")).rejects.toThrow("value starts with '''");
  });
});

it.each([
  ['bearer', 'token: null', { token: 'null' }],
  ['bearer', 'token: [a, b]', { token: 'a,b' }],
  ['basic', 'username: ada\n    password: null', { password: 'null' }],
])('a text that looks like what the file has is written as a text (%s, %s)', async (type, fields, config) => {
  const source = brunoText('yml', brunoItem('http', { mode: 'bearer', bearer: { token: 'REPLACE' } }))
    .replace('type: bearer', `type: ${type}`).replace('token: REPLACE', fields);
  const after = await edit(await seedText(await collection('yml'), 'yml', source), { auth: { type, config } });
  expect(ymlAuthNode(after)).toMatchObject(config);
});

it.each(FORMATS)('placement and in may be two words for one place (.%s)', async (fmt) => {
  const result = await builder.createRequest({
    collectionPath: await collection(fmt), name: 'made', method: 'GET', url: 'https://api.test',
    auth: { type: 'api-key', config: { key: 'k', value: 'v', placement: 'query', in: 'queryparams' } },
  } as any);
  expect(result).toMatchObject({ success: true });
  expect(brunoAuth(fmt, await read(result.path!)).config).toMatchObject({ placement: 'queryparams' });
});

it.each(FORMATS)('a blank placement leaves the place to in (.%s)', async (fmt) => {
  const result = await builder.createRequest({
    collectionPath: await collection(fmt), name: 'made', method: 'GET', url: 'https://api.test',
    auth: { type: 'api-key', config: { key: 'k', value: 'v', placement: '', in: 'query' } },
  } as any);
  expect(result).toMatchObject({ success: true });
  expect(brunoAuth(fmt, await read(result.path!)).config).toMatchObject({ placement: 'queryparams' });
});

it('an edit of the value keeps an api-key in the query when the file says it with in only', async () => {
  const source = brunoText('yml', brunoItem('http', { mode: 'apikey', apikey: { key: 'k', value: 'v', placement: 'header' } }))
    .replace('placement: header', 'placement: ""\n    in: query');
  const path = await seedText(await collection('yml'), 'yml', source);
  const after = await edit(path, { auth: { type: 'api-key', config: { value: 'new' } } });
  expect(brunoAuth('yml', after).config).toEqual({ key: 'k', value: 'new', placement: 'queryparams' });
});

it('placement and in that differ are refused', async () => {
  const result = await builder.createRequest({
    collectionPath: await collection('yml'), name: 'made', method: 'GET', url: 'https://api.test',
    auth: { type: 'api-key', config: { key: 'k', value: 'v', placement: 'header', in: 'query' } },
  } as any);
  expect(result).toMatchObject({ success: false, error: 'placement and in are two names of one field, and they differ' });
});

it('an edit cannot blank a credential that is the number 0, and can pass it back', async () => {
  const root = await collection('yml');
  const path = await seedText(root, 'yml', [
    'info:', '  name: Zero', '  type: http', 'http:', '  method: GET', '  url: https://api.test/items',
    '  auth:', '    type: bearer', '    token: 0', '',
  ].join('\n'));
  const update = (token: string) => builder.updateRequest(path, { auth: { type: 'bearer', config: { token } } } as any);
  expect(await update('')).toMatchObject({ success: false, error: expect.stringContaining('token is required') });
  expect(await update('0')).toMatchObject({ success: true });
  expect(await read(path)).toMatch(/token: 0$/m);
});
