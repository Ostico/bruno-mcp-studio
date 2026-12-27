/**
 * The auth of a request through the registered tool handlers: `write_request`
 * (single and batch), `read_request` and the script tools.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('@modelcontextprotocol/sdk/server/mcp.js', () => {
  const tools: Map<string, { config: unknown; handler: unknown }> = new Map();
  return {
    McpServer: jest.fn().mockImplementation(() => ({
      registerTool: jest.fn((name: string, config: unknown, handler: unknown) => { tools.set(name, { config, handler }); }),
      connect: jest.fn(),
      _tools: tools,
    })),
  };
});
jest.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: jest.fn() }));

import { promises as fs } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { BrunoMcpServer } from '../../../src/server';
import { loadEnvironment } from '../../../src/bruno/env-loader';
import {
  FORMATS, FULL_OAUTH2, SAMPLES, URLS, type Fmt, type Kind,
  brunoAuth, brunoItem, brunoRead, brunoText, cleanUp, collection, oauth2Auth, read, seed, seedText, tree,
} from '../../helpers/bruno-files';

afterAll(cleanUp);

const server = new BrunoMcpServer();
const tool = (name: string): { config: any; handler: (args: any) => Promise<any> } => {
  const found = (server as any).server._tools.get(name);
  if (!found) throw new Error(`tool ${name} is not registered`);
  return found;
};
const textOf = (result: any): string => result.content.map((block: any) => block.text).join('\n');

/** Call a tool as a client does: through its input schema, then its handler. */
async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const { config, handler } = tool(name);
  const parsed = z.object(config.inputSchema).safeParse(args);
  if (!parsed.success) throw new Error(`the schema refused the call: ${JSON.stringify(parsed.error.issues)}`);
  return handler(parsed.data);
}
async function ok(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await call(name, args);
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  return textOf(result);
}
const view = async (filePath: string): Promise<any> => {
  const result = await call('read_request', { filePath });
  if (result.isError) throw new Error(`read_request failed: ${textOf(result)}`);
  return JSON.parse(result.content[0].text);
};

const CC = FULL_OAUTH2.client_credentials!;
const http = { method: 'GET', url: URLS.http };

describe('write_request takes the oauth2 booleans', () => {
  it.each(FORMATS)('a single write and a batch item store them (.%s)', async (fmt) => {
    const root = await collection(fmt);
    const auth = { type: 'oauth2', config: FULL_OAUTH2.authorization_code };
    await ok('write_request', { collectionPath: root, name: 'one', ...http, auth });
    await ok('write_request', { collectionPath: root, requests: [{ name: 'two', ...http, auth }] });

    for (const name of ['one', 'two']) {
      expect(brunoAuth(fmt, await read(join(root, `${name}.${fmt}`))).config)
        .toMatchObject({ pkce: true, autoFetchToken: false, autoRefreshToken: true, clientSecret: 'my-secret' });
    }
  });
});

describe('write_request refuses bad auth before it writes anything', () => {
  const bad = { type: 'digest', config: { username: 'ada', passwrod: 'x' } };

  describe.each(FORMATS)('.%s', (fmt) => {
    it('a batch with one bad item writes none of its items', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', { mode: 'none' }));
      const names = await tree(root);
      const before = await read(path);
      const result = await call('write_request', { collectionPath: root, requests: [
        { name: 'good', ...http },
        { filePath: path, url: 'https://changed.test' },
        { name: 'bad', ...http, auth: bad },
      ] });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('password');
      expect(await tree(root)).toEqual(names);
      expect(await read(path)).toBe(before);
    });

    it('a batch whose bad item is an edit of a stored credential writes none of its items', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', oauth2Auth(CC)));
      const names = await tree(root);
      const result = await call('write_request', { collectionPath: root, requests: [
        { name: 'good', ...http },
        { filePath: path, auth: { type: 'oauth2', config: { client_secret: 'x' } } },
      ] });

      expect(result.isError).toBe(true);
      expect(await tree(root)).toEqual(names);
    });

    it('a batch may still hold a partial edit of a stored credential', async () => {
      // A check that runs before the file is read cannot know the stored fields.
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', oauth2Auth(CC)));
      await ok('write_request', { collectionPath: root, requests: [
        { name: 'good', ...http },
        { filePath: path, auth: { type: 'oauth2', config: { scope: 'new' } } },
      ] });

      expect(brunoAuth(fmt, await read(path)).config).toMatchObject({ ...CC, scope: 'new' });
      expect(await tree(root)).toContain(`good.${fmt}`);
    });

    it('a batch checks each edit against its own file, and leaves what is not about auth to the write', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('http', { mode: 'none' }));
      const result = await call('write_request', { collectionPath: root, requests: [
        { filePath: path, auth: { type: 'digest', config: { username: 'ada', password: 'pw' } } },
        // Complete only over what the item above writes.
        { filePath: path, auth: { type: 'digest', config: { password: 'new' } } },
        { filePath: join(root, `missing.${fmt}`), auth: { type: 'bearer', config: {} } },
      ] });

      expect(textOf(result)).toContain('Wrote 2 of 3 requests');
      expect(brunoAuth(fmt, await read(path)).config).toEqual({ username: 'ada', password: 'new' });
    });

    it('a batch does not open a file that is not a request of a collection', async () => {
      const root = await collection(fmt);
      const notes = join(root, 'notes.txt');
      await fs.writeFile(notes, 'private');
      const opened = jest.spyOn(fs, 'readFile');
      const result = await call('write_request', { collectionPath: root, requests: [
        { filePath: notes, auth: { type: 'digest', config: { username: 'ada', password: 'pw' } } },
      ] });
      const paths = opened.mock.calls.map(([path]) => String(path));
      opened.mockRestore();

      expect(textOf(result)).toContain('Invalid file extension');
      expect(paths).not.toContain(notes);
    });

    it('a batch refuses awsv4 on a gRPC request, new or stored, and writes nothing', async () => {
      const root = await collection(fmt);
      const path = await seed(root, fmt, brunoItem('grpc', { mode: 'none' }));
      const before = await tree(root);
      const auth = { type: 'awsv4', config: { accessKeyId: 'a', secretAccessKey: 's' } };
      const grpc = { method: '/greet.Greeter/Hello', protoPath: 'protos/greet.proto' };
      for (const bad of [{ filePath: path, auth }, { name: 'call', kind: 'grpc', url: URLS.grpc, grpc, auth }]) {
        const result = await call('write_request', { collectionPath: root, requests: [{ name: 'good', ...http }, bad] });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toMatch(/^Item 2 \(.*awsv4.*Nothing was written\.$/);
      }
      expect(await tree(root)).toEqual(before);
    });

    it('a refused edit does not write the script that came with it', async () => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', { mode: 'none' }));
      const before = await read(path);
      const result = await call('write_request', { filePath: path, auth: bad, scripts: { 'pre-request': 'const added = 1;' } });

      expect(result.isError).toBe(true);
      expect(await read(path)).toBe(before);
    });
  });
});

const STORED: Array<[string, any, any]> = [
  ['bearer', { mode: 'bearer', bearer: { token: 'tok' } }, { mode: 'bearer', config: { token: 'tok' } }],
  ['basic', { mode: 'basic', basic: { username: 'ada', password: 'pw' } }, { mode: 'basic', config: { username: 'ada', password: 'pw' } }],
  ['digest', { mode: 'digest', digest: { username: 'ada', password: 'pw' } }, { mode: 'digest', config: { username: 'ada', password: 'pw' } }],
  ['oauth2 client_credentials', oauth2Auth(CC), { mode: 'oauth2', config: CC }],
  ['oauth2 password', oauth2Auth(FULL_OAUTH2.password!), { mode: 'oauth2', config: FULL_OAUTH2.password }],
  ['oauth2 authorization_code', oauth2Auth(FULL_OAUTH2.authorization_code!), { mode: 'oauth2', config: FULL_OAUTH2.authorization_code }],
];
/** Booleans may be shown as text; the value is what matters here. */
const asText = (config: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(config).map(([key, value]) => [key, typeof value === 'boolean' ? String(value) : value]));

describe('read_request shows the auth of every kind of request', () => {
  describe.each<[Kind, Fmt]>([...SAMPLES, ['http', 'yml']])('%s in .%s', (kind, fmt) => {
    it.each(kind === 'http' ? STORED : STORED.slice(2, 4))('%s auth of a file that Bruno wrote', async (_label, stored, expected) => {
      const { auth, notes } = await view(await seed(await collection(fmt), fmt, brunoItem(kind, stored)));

      expect(auth.mode).toBe(expected.mode);
      expect(asText(auth.config)).toMatchObject(asText(expected.config));
      expect(JSON.stringify(notes ?? [])).not.toContain('unset');
    });

    it.each(['digest', 'awsv4'])('%s is noted as not applied when the kind cannot use it', async (mode) => {
      const stored = { mode, [mode]: { username: 'ada', password: 'pw', accessKeyId: 'a', secretAccessKey: 's' } };
      const { notes } = await view(await seed(await collection(fmt), fmt, brunoItem(kind, stored)));
      const applied = kind === 'http' || kind === 'graphql';
      expect(notes ?? []).toEqual(applied ? [] : [expect.stringContaining(`a run refuses to send this request: auth mode "${mode}"`)]);
    });

    it('inherit is shown as inherit', async () => {
      const { auth } = await view(await seed(await collection(fmt), fmt, brunoItem(kind, { mode: 'inherit' })));
      expect(auth?.mode).toBe('inherit');
    });

    it('no auth is not shown as a credential', async () => {
      const { auth } = await view(await seed(await collection(fmt), fmt, brunoItem(kind, { mode: 'none' })));
      expect(auth?.mode ?? 'none').toBe('none');
      expect(auth?.config ?? {}).toEqual({});
    });
  });
});

describe('what read_request returns can be given back to write_request', () => {
  const EXTRA = { additionalParameters: { token: [{ name: 'audience', value: 'api', enabled: true, sendIn: 'body' }] } };
  const API_KEY = { mode: 'apikey', apikey: { key: 'k', value: 'v', placement: 'queryparams' } };
  const AWS = { mode: 'awsv4', awsv4: { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't', service: 'x', region: 'r', profileName: 'p' } };
  const CASES: Array<[string, any]> = [
    ...STORED.map(([label, stored]): [string, any] => [label, stored]),
    ['oauth2 implicit', oauth2Auth(FULL_OAUTH2.implicit!)],
    ['oauth2 with additional parameters', oauth2Auth({ ...CC, ...EXTRA })],
    ['api-key', API_KEY],
    ['awsv4', AWS],
  ];

  describe.each(FORMATS)('.%s', (fmt) => {
    it.each(CASES)('%s: the same file accepts it and does not change', async (_label, stored) => {
      const path = await seed(await collection(fmt), fmt, brunoItem('http', stored));
      const before = brunoAuth(fmt, await read(path));
      const { auth } = await view(path);
      // `apikey` is Bruno's spelling of the mode, `api-key` is the tool's.
      await ok('write_request', { filePath: path, auth: { type: auth.mode === 'apikey' ? 'api-key' : auth.mode, config: auth.config } });

      expect(brunoAuth(fmt, await read(path))).toEqual(before);
    });

    it('oauth2: a request in the other format accepts it as well', async () => {
      const other: Fmt = fmt === 'bru' ? 'yml' : 'bru';
      const { auth } = await view(await seed(await collection(fmt), fmt, brunoItem('http', oauth2Auth(CC))));
      const root = await collection(other);
      await ok('write_request', { collectionPath: root, name: 'copy', ...http, auth: { type: auth.mode, config: auth.config } });

      expect(brunoAuth(other, await read(join(root, `copy.${other}`))).config).toMatchObject(CC);
    });
  });
});

describe('an edit of a script keeps the rest of the file', () => {
  const ADDITIONAL = {
    authorization: [{ name: 'prompt', value: 'login', enabled: true, sendIn: 'queryparams' }],
    token: [{ name: 'audience', value: 'api', enabled: true, sendIn: 'body' }, { name: 'X-T', value: '1', enabled: false, sendIn: 'headers' }],
    refresh: [{ name: 'again', value: '1', enabled: true, sendIn: 'body' }],
  };
  const EDITS: Array<[string, (path: string) => Promise<string>]> = [
    ['write_request scripts', (path) => ok('write_request', { filePath: path, scripts: { 'pre-request': 'const added = 1;' } })],
    ['add_test_script', (path) => ok('add_test_script', { bruFilePath: path, scriptType: 'pre-request', script: 'const added = 1;' })],
    ['remove_script', (path) => ok('remove_script', { bruFilePath: path, scriptType: 'tests' })],
  ];
  const withTests = (kind: Kind, auth: any) => brunoItem(kind, auth, { tests: 'test("old", function() {});' });

  describe.each(EDITS)('%s', (label, change) => {
    it.each(SAMPLES)('keeps the whole oauth2 auth (%s in .%s)', async (kind, fmt) => {
      const stored = oauth2Auth({ ...FULL_OAUTH2.authorization_code, additionalParameters: ADDITIONAL });
      const path = await seed(await collection(fmt), fmt, withTests(kind, stored));
      const before = brunoAuth(fmt, await read(path));
      await change(path);
      const text = await read(path);

      expect(brunoAuth(fmt, text)).toEqual(before);
      // Guard: the edit did happen.
      if (label === 'remove_script') expect(text).not.toContain('test("old"');
      else expect(text).toContain('const added = 1;');
    });

    it.each(['1.10'])('keeps the unquoted number %s of a .yml file', async (number) => {
      const source = brunoText('yml', withTests('http', { mode: 'none' })).replace('value: keep-me', `value: ${number}`);
      const path = await seedText(await collection('yml'), 'yml', source);
      await change(path);

      expect((await read(path)).split('\n').map((line) => line.trim())).toContain(`value: ${number}`);
    });

    it('refuses a .bru file with a credential on several lines, and leaves it as it is', async () => {
      const auth = { mode: 'digest', digest: { username: 'ada', password: 'REPLACE' } };
      const source = brunoText('bru', withTests('http', auth)).replace('REPLACE', "'''\n    line one\n    line two\n  '''");
      const path = await seedText(await collection('bru'), 'bru', source);
      expect(brunoAuth('bru', source).config.password).toBe('line one\nline two');

      await expect(change(path)).rejects.toThrow('has a line break in it, which a .bru file cannot hold');
      expect(await read(path)).toBe(source);
    });
  });
});

describe('an unquoted number, for the other tools that rewrite a .yml file', () => {
  const NUMBERS = ['0123'];
  const EDITS: Array<[string, Record<string, unknown>]> = [
    ['set_environment_variable', { environment: 'dev', name: 'other', value: 'new' }],
    ['remove_environment_variable', { environment: 'dev', name: 'other' }],
    ['update_environment', { name: 'dev', variables: { other: 'new' } }],
  ];

  it.each(EDITS.flatMap(([name, args]) => NUMBERS.map((number): [string, string, any] => [name, number, args])))(
    '%s keeps the unquoted number %s of another variable', async (name, number, args) => {
      const root = await collection('yml');
      const path = join(root, 'environments', 'dev.yml');
      await fs.mkdir(join(root, 'environments'));
      await fs.writeFile(path, `name: dev\nvariables:\n  - name: pin\n    value: ${number}\n  - name: other\n    value: old\n`);
      await ok(name, { collectionPath: root, ...args });
      const lines = (await read(path)).split('\n').map((line) => line.trim());

      expect(lines).not.toContain('value: old');
      expect(lines).toContain(`value: ${number}`);
    },
  );

  it.each(NUMBERS)('move_request keeps the unquoted number %s', async (number) => {
    const root = await collection('yml');
    await fs.mkdir(join(root, 'sub'));
    const source = brunoText('yml', brunoItem('http', { mode: 'none' })).replace('value: keep-me', `value: ${number}`);
    await ok('move_request', { filePath: await seedText(root, 'yml', source), targetFolder: 'sub' });

    expect((await read(join(root, 'sub', 'seeded.yml'))).split('\n').map((line) => line.trim())).toContain(`value: ${number}`);
  });
});

describe('a .yml file does not reach the log', () => {
  // The `yaml` package prints its warnings with the source line in them, by
  // `process.emitWarning` or `console.warn`. A placeholder without quotes is a
  // mapping whose key is a mapping, which is one kind; an unknown tag is another.
  const KINDS: Array<[string, string]> = [
    ['a placeholder without quotes', '{{S3CRET}}'],
    ['an unknown tag', '!vault S3CRET'],
    ['a key that is a list', '{ [S3CRET]: 1 }'],
  ];

  /** Everything printed while `work` runs. */
  async function printed(work: () => Promise<unknown>): Promise<string> {
    const out: string[] = [];
    const keep = (...args: unknown[]): any => { out.push(args.map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack}` : String(arg))).join(' ')); return true; };
    const spies = [
      jest.spyOn(process, 'emitWarning').mockImplementation(keep as any),
      jest.spyOn(process.stderr, 'write').mockImplementation(keep as any),
      ...(['warn', 'error', 'log', 'info'] as const).map((name) => jest.spyOn(console, name).mockImplementation(keep)),
    ];
    // Refusing such a file is allowed. Printing it is not.
    try { await work().catch(() => undefined); } finally { spies.forEach((spy) => spy.mockRestore()); }
    return out.join('\n');
  }
  const environment = (value: string) => `name: dev\nvariables:\n  - name: token\n    value: ${value}\n`;
  const envRoot = async (value: string): Promise<string> => {
    const root = await collection('yml');
    await fs.mkdir(join(root, 'environments'));
    await fs.writeFile(join(root, 'environments', 'dev.yml'), environment(value));
    return root;
  };

  it.each(KINDS)('a run that loads an environment with %s prints nothing of it', async (_label, value) => {
    const root = await envRoot(value);
    expect(await printed(() => loadEnvironment(root, 'dev'))).not.toContain('S3CRET');
  });

  it.each(KINDS)('read_environment with %s prints nothing of it', async (_label, value) => {
    const filePath = join(await envRoot(value), 'environments', 'dev.yml');
    const { config } = tool('read_environment');
    const args: Record<string, unknown> = 'filePath' in config.inputSchema
      ? { filePath }
      : { collectionPath: join(filePath, '..', '..'), environmentName: 'dev', name: 'dev' };
    expect(await printed(() => tool('read_environment').handler(args))).not.toContain('S3CRET');
  });

  it.each(KINDS)('read_request and an edit of a request with %s as its token print nothing of it', async (_label, value) => {
    const source = brunoText('yml', brunoItem('http', { mode: 'bearer', bearer: { token: 'REPLACE' } })).replace('token: REPLACE', `token: ${value}`);
    const path = await seedText(await collection('yml'), 'yml', source);
    const out = await printed(async () => {
      await tool('read_request').handler({ filePath: path }).catch(() => undefined);
      await tool('write_request').handler({ filePath: path, url: 'https://other.test' });
    });
    expect(out).not.toContain('S3CRET');
  });

  it.each(KINDS)('get_collection_stats of a collection with %s in a request prints nothing of it', async (_label, value) => {
    const root = await collection('yml');
    const source = brunoText('yml', brunoItem('http', { mode: 'bearer', bearer: { token: 'REPLACE' } })).replace('token: REPLACE', `token: ${value}`);
    await seedText(root, 'yml', source);
    expect(await printed(() => tool('get_collection_stats').handler({ collectionPath: root }))).not.toContain('S3CRET');
  });
});

describe('calls that work today still work', () => {
  it.each(FORMATS)('write_request with bearer, basic, api-key and awsv4 (.%s)', async (fmt) => {
    const root = await collection(fmt);
    await ok('write_request', { collectionPath: root, requests: [
      { name: 'a', ...http, auth: { type: 'bearer', config: { token: 't' } } },
      { name: 'b', ...http, auth: { type: 'basic', config: { username: 'u', password: 'p' } } },
      { name: 'c', ...http, auth: { type: 'api-key', config: { key: 'k', value: 'v' } } },
      { name: 'd', ...http, auth: { type: 'awsv4', config: { accessKeyId: 'a', secretAccessKey: 's', service: 'x', region: 'r' } } },
      { name: 'e', ...http, auth: { type: 'inherit', config: {} } },
      { name: 'f', ...http, auth: { type: 'none', config: {} } },
    ] });
    const modes = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map(
      async (name) => brunoRead(fmt, await read(join(root, `${name}.${fmt}`))).request.auth.mode,
    ));

    expect(modes).toEqual(['bearer', 'basic', 'apikey', 'awsv4', 'inherit', 'none']);
  });
});

describe('the note about auth that a run refuses to send', () => {
  const noted = async (kind: 'grpc' | 'ws' | 'http', auth: string[]): Promise<string> => {
    const type = kind === 'ws' ? 'websocket' : kind;
    const url = { grpc: 'grpc://api.test', ws: 'ws://api.test', http: 'https://api.test' }[kind];
    const text = ['info:', '  name: r', `  type: ${type}`, `${type}:`, `  url: ${url}`, '  auth:', ...auth.map((line) => `    ${line}`), ''].join('\n');
    return String((await view(await seedText(await collection('yml'), 'yml', text))).notes);
  };
  const NTLM = ['type: ntlm', 'username: u', 'password: p'];
  const QUERY_KEY = ['type: apikey', 'key: k', 'value: v', 'placement: query'];

  it.each([['grpc', NTLM], ['ws', NTLM], ['grpc', QUERY_KEY], ['grpc', ['type: oauth2', 'flow: implicit']]] as const)('is there for %s with %j', async (kind, auth) => {
    expect(await noted(kind, [...auth])).toContain('a run refuses to send this request: ');
  });

  it.each(['websocket', 'grpc'])('is there for a %s block in a file without a type, which a run sends by its block', async (block) => {
    const text = `info:\n  name: r\n${block}:\n  url: ws://api.test\n  auth:\n    type: digest\n    username: u\n    password: p\n`;
    expect(String((await view(await seedText(await collection('yml'), 'yml', text))).notes)).toContain('a run refuses to send this request: ');
  });

  it.each([['http', NTLM], ['ws', QUERY_KEY], ['http', QUERY_KEY]] as const)('is not there for %s with %j', async (kind, auth) => {
    expect(await noted(kind, [...auth])).not.toContain('refuses');
  });
});

it.each([['get', 'http', 'bearer'], ['get', 'http', 'oauth2'], ['grpc', 'grpc', 'digest'], ['ws', 'ws', 'wsse']])(
  'read_request says that a .bru %s request of type %s with auth %s has no credential in its file', async (block, type, mode) => {
    const text = `meta {\n  name: r\n  type: ${type}\n  seq: 1\n}\n\n${block} {\n  url: https://api.test/x\n  auth: ${mode}\n}\n`;
    const { notes } = await view(await seedText(await collection('bru'), 'bru', text));
    expect(notes).toEqual([`the file has no auth:${mode} block; a run sends the request without a credential`]);
  },
);

it.each(['none', 'inherit'])('read_request has no note for auth %s, which needs no block', async (mode) => {
  const text = `meta {\n  name: r\n  type: http\n  seq: 1\n}\n\nget {\n  url: https://api.test/x\n  auth: ${mode}\n}\n`;
  expect((await view(await seedText(await collection('bru'), 'bru', text))).notes ?? []).toEqual([]);
});

it.each([['wsse', '  username: u\n  password: p\n'], ['ntlm', '  username: u\n  password: p\n  domain: d\n']])(
  'read_request does not say so when the auth:%s block is there', async (mode, fields) => {
    const text = `meta {\n  name: r\n  type: http\n  seq: 1\n}\n\nget {\n  url: https://api.test/x\n  auth: ${mode}\n}\n\nauth:${mode} {\n${fields}}\n`;
    expect(String((await view(await seedText(await collection('bru'), 'bru', text))).notes)).toContain('not applied at run time');
  },
);

it.each(['12345', '0123', '12345678901234567890'])('passing back an unquoted number that read_request shows keeps its spelling (%s)', async (number) => {
  const items = [
    brunoItem('http', { mode: 'bearer', bearer: { token: 'REPLACE' } }),
    brunoItem('http', oauth2Auth({ ...FULL_OAUTH2.client_credentials, clientSecret: 'REPLACE' })),
  ];
  for (const item of items) {
    const path = await seedText(await collection('yml'), 'yml', brunoText('yml', item).replace('REPLACE', number));
    const { auth } = await view(path);
    expect(Object.values(auth.config)).toContain(String(Number(number)));
    await ok('write_request', { filePath: path, auth: { type: auth.mode, config: auth.config } });
    expect(await read(path)).toMatch(new RegExp(`(token|clientSecret): "?${number}"?$`, 'm'));
  }
});

it('read_request shows one place for an api-key that has both names of it', async () => {
  const source = brunoText('yml', brunoItem('http', { mode: 'apikey', apikey: { key: 'k', value: 'v', placement: 'header' } }))
    .replace('placement: header', 'placement: header\n    in: query');
  const { auth } = await view(await seedText(await collection('yml'), 'yml', source));
  expect(auth.config).toEqual({ key: 'k', value: 'v', placement: 'header' });
});

it.each(FORMATS)('a note says that a run refuses an oauth2 request without an access token URL (.%s)', async (fmt) => {
  const root = await collection(fmt);
  for (const autoFetchToken of [true, false]) {
    const auth = oauth2Auth({ ...FULL_OAUTH2.client_credentials, accessTokenUrl: '', autoFetchToken });
    const path = await seed(root, fmt, brunoItem('http', auth), `off-${autoFetchToken}`);
    expect((await view(path)).notes).toEqual([
      'a run refuses to send this request: oauth2 has no access token URL, so no token could be fetched',
    ]);
  }
});

it('a credential key without a value is shown blank and is accepted back', async () => {
  const root = await collection('yml');
  const path = await seedText(root, 'yml', [
    'info:', '  name: Blank', '  type: http', 'http:', '  method: GET', '  url: https://api.test/items',
    '  auth:', '    type: digest', '    username: ada', '    password:', '',
  ].join('\n'));
  const { auth } = await view(path);
  expect(auth.config).toEqual({ username: 'ada', password: '' });
  await ok('write_request', { filePath: path, auth: { type: 'digest', config: auth.config } });
});

it.each([
  ['[a, 1]', 'a,1'], ['{ a: 1 }', '[object Object]'], ['{ toString: 1 }', '[object Object]'],
  ['[{ toString: 1 }, b]', '[object Object],b'], ['[]', ''], ['[~]', ''],
])(
  'a credential %s that is no text is shown as a run sends it and is accepted back', async (written, sent) => {
    const path = await seedText(await collection('yml'), 'yml', [
      'info:', '  name: List', '  type: http', 'http:', '  method: GET', '  url: https://api.test/items',
      '  auth:', '    type: bearer', `    token: ${written}`, '',
    ].join('\n'));
    const { auth } = await view(path);
    expect(auth.config).toEqual({ token: sent });
    await ok('write_request', { filePath: path, auth: { type: 'bearer', config: auth.config } });
  },
);
