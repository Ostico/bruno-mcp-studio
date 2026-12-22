/**
 * Collection- and folder-level variables, and the collection's `.env`, reach the
 * requests they are declared for.
 *
 * Every case runs a real collection from disk and reads the URL that went out,
 * because the defect was a literal `{{name}}` on the wire: asserting on the
 * parsed root alone would have passed while the request stayed wrong.
 *
 * The order under test, weakest first: collection, environment, folder, request,
 * data row, runtime, with `process.env` in a namespace of its own. It is Bruno's
 * (`interpolate-vars.js` in `bruno-cli`) except for one pair: Bruno puts the data
 * row above runtime, while here `bru.setVar` wins over everything.
 */
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import type { ExecutionOptions } from '../../../src/bruno/execution-options';
import { TestRunner } from '../../../src/bruno/test-runner';
import { validateUrl } from '../../../src/bruno/url-validator';

const mockFetch = jest.fn();
(global as unknown as { fetch: unknown }).fetch = mockFetch;

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockResolvedValue({ valid: true }),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

const roots: string[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockImplementation(async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify({ id: 'from-body' }),
  }));
});

afterAll(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function collection(layout: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'root-vars-'));
  roots.push(root);
  for (const [relativePath, content] of Object.entries(layout)) {
    const full = join(root, relativePath);
    await fs.mkdir(join(full, '..'), { recursive: true });
    await fs.writeFile(full, content);
  }
  return root;
}

async function run(root: string, options: ExecutionOptions = {}) {
  const result = await RequestExecutor.executeCollection(root, {
    scriptRunner: TestRunner,
    ...options,
  });
  return { result, urls: mockFetch.mock.calls.map(([url]) => String(url)) };
}

const warningsOf = (result: Awaited<ReturnType<typeof run>>['result']): string =>
  JSON.stringify(result.groups.map((group) => group.results.map((entry) => entry.warnings ?? [])));

const YML_ROOT = (variables: string, extra = ''): string =>
  `opencollection: 1.0.0\ninfo:\n  name: c\nrequest:\n  variables:\n${variables}${extra}`;
const YML_FOLDER = (variables: string, extra = ''): string =>
  `info:\n  name: f\n  type: folder\nrequest:\n  variables:\n${variables}${extra}`;
const yv = (name: string, value: string): string => `    - name: ${name}\n      value: ${value}\n`;
const ymlRequest = (query: string, runtime = ''): string =>
  `info:\n  name: r\n  type: http\n  seq: 1\nhttp:\n  method: GET\n  url: "https://api.example.com/x?${query}"\n${runtime}`;
const bruRequest = (query: string, extra = ''): string =>
  `meta {\n  name: r\n  type: http\n  seq: 1\n}\n\nget {\n  url: https://api.example.com/x?${query}\n  body: none\n  auth: none\n}\n${extra}`;

describe('root-level variables', () => {
  it('resolves collection and folder variables in a .yml collection', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('colv', 'COL')),
      'sub/folder.yml': YML_FOLDER(yv('folv', 'FOL')),
      'sub/r.yml': ymlRequest('c={{colv}}&f={{folv}}'),
    });

    const { result, urls } = await run(root);

    expect(urls).toEqual(['https://api.example.com/x?c=COL&f=FOL']);
    expect(warningsOf(result)).toBe('[[[]]]');
  });

  it('resolves collection and folder variables in a .bru collection', async () => {
    const root = await collection({
      'bruno.json': '{"version":"1","name":"b","type":"collection"}',
      'collection.bru': 'vars:pre-request {\n  colv: COL\n}\n',
      'sub/folder.bru': 'meta {\n  name: sub\n}\n\nvars:pre-request {\n  folv: FOL\n}\n',
      'sub/r.bru': bruRequest('c={{colv}}&f={{folv}}'),
    });

    const { result, urls } = await run(root);

    expect(urls).toEqual(['https://api.example.com/x?c=COL&f=FOL']);
    expect(warningsOf(result)).toBe('[[[]]]');
  });

  it('skips a disabled one in both dialects', async () => {
    const yml = await collection({
      'opencollection.yml': YML_ROOT('    - name: off\n      value: X\n      disabled: true\n'),
      'r.yml': ymlRequest('v={{off}}'),
    });
    const bru = await collection({
      'bruno.json': '{"version":"1","name":"b","type":"collection"}',
      'collection.bru': 'vars:pre-request {\n  ~off: X\n}\n',
      'r.bru': bruRequest('v={{off}}'),
    });

    await run(yml);
    const { urls } = await run(bru);

    expect(urls).toHaveLength(2);
    expect(urls.map((url) => decodeURIComponent(url))).toEqual([
      'https://api.example.com/x?v={{off}}',
      'https://api.example.com/x?v={{off}}',
    ]);
  });

  it('reads the typed value shape', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(
        '    - name: n\n      value:\n        type: number\n        data: "5"\n',
      ),
      'r.yml': ymlRequest('n={{n}}'),
    });

    expect((await run(root)).urls).toEqual(['https://api.example.com/x?n=5']);
  });

  it('orders the layers: collection, environment, folder, nested folder, request', async () => {
    // Each name is declared by one layer more than the one before it, so every
    // adjacent pair is decided by exactly one parameter of the URL.
    const root = await collection({
      'opencollection.yml': YML_ROOT(
        ['a', 'b', 'c', 'd', 'e'].map((name) => yv(name, 'collection')).join(''),
      ),
      'environments/dev.yml':
        'name: dev\nvariables:\n' +
        ['b', 'c', 'd', 'e'].map((name) => `  - name: ${name}\n    value: environment\n`).join(''),
      'f/folder.yml': YML_FOLDER(['c', 'd', 'e'].map((name) => yv(name, 'folder')).join('')),
      'f/g/folder.yml': YML_FOLDER(['d', 'e'].map((name) => yv(name, 'nested')).join('')),
      'f/g/r.yml': ymlRequest(
        'a={{a}}&b={{b}}&c={{c}}&d={{d}}&e={{e}}',
        'runtime:\n  variables:\n    - name: e\n      value: request\n',
      ),
    });

    expect((await run(root, { environment: 'dev' })).urls).toEqual([
      'https://api.example.com/x?a=collection&b=environment&c=folder&d=nested&e=request',
    ]);
  });

  it('expands a collection variable against a layer that overrides what it names', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('host', 'wrong') + yv('full', '"{{host}}-v2"')),
      'f/folder.yml': YML_FOLDER(yv('host', 'right')),
      'f/r.yml': ymlRequest('u={{full}}'),
    });

    expect((await run(root)).urls).toEqual(['https://api.example.com/x?u=right-v2']);
  });

  it('does not carry one folder\'s variables into a sibling', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('who', 'collection')),
      'a/folder.yml': YML_FOLDER(yv('who', 'a')),
      'a/r.yml': ymlRequest('w={{who}}'),
      'b/r.yml': ymlRequest('w={{who}}'),
    });

    expect((await run(root, { requests: ['a/r.yml', 'b/r.yml'] })).urls).toEqual([
      'https://api.example.com/x?w=a',
      'https://api.example.com/x?w=collection',
    ]);
  });

  it('lets a data row win over folder and request variables', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('user', 'collection')),
      'f/folder.yml': YML_FOLDER(yv('user', 'folder') + yv('role', 'folder')),
      'f/r.yml': ymlRequest(
        'u={{user}}&r={{role}}',
        'runtime:\n  variables:\n    - name: role\n      value: request\n',
      ),
    });

    const { urls } = await run(root, { data: [{ user: 'alice', role: 'admin' }, { user: 'bob' }] });

    expect(urls).toEqual([
      'https://api.example.com/x?u=alice&r=admin',
      'https://api.example.com/x?u=bob&r=request',
    ]);
  });

  it('keeps bru.getEnvVar to the environment while bru.getVar sees the root layers', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('colv', 'COL')),
      'r.yml': ymlRequest(
        'x=1',
        'runtime:\n  scripts:\n    - type: before-request\n      code: |\n'
          + '        bru.setVar("viaVar", bru.getVar("colv"));\n'
          + '        bru.setVar("viaEnv", String(bru.getEnvVar("colv")));\n',
      ),
    });

    const { result } = await run(root, { captureVariables: ['viaVar', 'viaEnv'] });

    expect(result.groups[0].capturedVariables).toEqual({ viaVar: 'COL', viaEnv: 'undefined' });
  });

  it('evaluates root post-response variables, the nearest definition winning', async () => {
    const action = (name: string, expression: string): string =>
      `    - type: set-variable\n      phase: after-response\n      selector:\n        expression: ${expression}\n        method: jsonq\n      variable:\n        name: ${name}\n        scope: runtime\n`;
    const yml = await collection({
      'opencollection.yml':
        'opencollection: 1.0.0\ninfo:\n  name: c\nrequest:\n  actions:\n'
        + action('captured', 'res.body.id') + action('layer', '"\'collection\'"'),
      'f/folder.yml':
        `info:\n  name: f\n  type: folder\nrequest:\n  actions:\n${action('layer', '"\'folder\'"')}`,
      'f/r.yml': ymlRequest('x=1'),
    });
    const bru = await collection({
      'bruno.json': '{"version":"1","name":"b","type":"collection"}',
      'collection.bru': 'vars:post-response {\n  captured: res.body.id\n  ~off: res.body.id\n}\n',
      'r.bru': bruRequest('x=1'),
    });
    const captureVariables = ['captured', 'layer', 'off'];

    const fromYml = await run(yml, { captureVariables });
    const fromBru = await run(bru, { captureVariables });

    expect(fromYml.result.groups[0].capturedVariables).toEqual({
      captured: 'from-body', layer: 'folder',
    });
    expect(fromBru.result.groups[0].capturedVariables).toEqual({ captured: 'from-body' });
  });
});

describe('a variable written in terms of another', () => {
  const requestVars = (...entries: [string, string][]): string =>
    'runtime:\n  variables:\n' + entries.map(([name, value]) => yv(name, value)).join('');
  const setVar = (name: string, value: string): string =>
    `  scripts:\n    - type: before-request\n      code: bru.setVar("${name}", "${value}")\n`;

  it('takes the data row, not the folder default the row overrides', async () => {
    const root = await collection({
      'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
      'f/folder.yml': YML_FOLDER(yv('user', 'folder')),
      'f/r.yml': ymlRequest('u={{user}}&p={{path}}', requestVars(['path', '"p-{{user}}"'])),
    });

    expect((await run(root, { data: [{ user: 'alice' }, { user: 'bob' }] })).urls).toEqual([
      'https://api.example.com/x?u=alice&p=p-alice',
      'https://api.example.com/x?u=bob&p=p-bob',
    ]);
  });

  it('takes a request variable declared later, not the folder value it overrides', async () => {
    const root = await collection({
      'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
      'f/folder.yml': YML_FOLDER(yv('host', 'folder')),
      'f/r.yml': ymlRequest('p={{path}}', requestVars(['path', '"{{host}}"'], ['host', 'request'])),
    });

    expect((await run(root)).urls).toEqual(['https://api.example.com/x?p=request']);
  });

  it('takes the runtime value, whichever layer the referring variable is in', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('id', 'default') + yv('fromRoot', '"c-{{id}}"')),
      'r.yml': ymlRequest(
        'i={{id}}&c={{fromRoot}}&r={{fromRequest}}',
        requestVars(['fromRequest', '"r-{{id}}"']) + setVar('id', '42'),
      ),
    });

    expect((await run(root)).urls).toEqual(['https://api.example.com/x?i=42&c=c-42&r=r-42']);
  });

  it('reads the layer below when it names itself', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('host', 'base')),
      'f/folder.yml': YML_FOLDER(yv('host', '"{{host}}-folder"')),
      'f/r.yml': ymlRequest('h={{host}}', requestVars(['host', '"{{host}}-request"'])),
    });

    expect((await run(root)).urls).toEqual(['https://api.example.com/x?h=base-folder-request']);
  });

  it('generates a dynamic value once per request, however often it is referenced', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('trace', '"{{$guid}}"')),
      'r.yml': ymlRequest(
        'a={{id}}&b={{copy}}&c={{trace}}&d={{traceCopy}}',
        requestVars(['id', '"{{$guid}}"'], ['copy', '"{{id}}"'], ['traceCopy', '"{{trace}}"'])
          + setVar('unrelated', '1'),
      ),
    });

    const sent = new URL((await run(root)).urls[0]).searchParams;

    expect(sent.get('a')).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent.get('b')).toBe(sent.get('a'));
    expect(sent.get('c')).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent.get('d')).toBe(sent.get('c'));
  });

  it('lets bru.setVar win over a data row of the same name', async () => {
    const root = await collection({
      'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
      'r.yml': ymlRequest('u={{user}}', `runtime:\n${setVar('user', 'script')}`),
    });

    expect((await run(root, { data: [{ user: 'row' }] })).urls).toEqual([
      'https://api.example.com/x?u=script',
    ]);
  });

  it('gives bru.getEnvVar the resolved value, in both script phases', async () => {
    const root = await collection({
      'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
      '.env': 'K=secret\n',
      'environments/dev.yml':
        'name: dev\nvariables:\n  - name: key\n    value: "k-{{process.env.K}}"\n',
      'r.yml': ymlRequest(
        'x=1',
        'runtime:\n  scripts:\n'
          + '    - type: before-request\n      code: bru.setVar("before", bru.getEnvVar("key"))\n'
          + '    - type: after-response\n      code: bru.setVar("after", bru.getEnvVar("key"))\n',
      ),
    });

    const { result } = await run(root, {
      environment: 'dev', captureVariables: ['before', 'after'],
    });

    expect(result.groups[0].capturedVariables).toEqual({ before: 'k-secret', after: 'k-secret' });
  });
});

describe('{{process.env.X}}', () => {
  it('says so when the .env is there but cannot be read', async () => {
    const root = await collection({
      'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
      // A directory of that name fails the read on every platform and as any
      // user, which a permission bit does not.
      '.env/placeholder': '',
      'r.yml': ymlRequest('x=1'),
    });

    const { result, urls } = await run(root);

    expect(urls).toHaveLength(1);
    expect(warningsOf(result)).toContain('.env could not be read (EISDIR)');
  });

  it('reads the collection\'s .env, directly and through an environment variable', async () => {
    const root = await collection({
      'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
      '.env': '# comment\nAPI_KEY="k 1"\nPLAIN=p\n',
      'environments/dev.yml':
        'name: dev\nvariables:\n  - name: key\n    value: "{{process.env.PLAIN}}"\n',
      'sub/r.yml': ymlRequest('a={{process.env.PLAIN}}&b={{key}}'),
    });

    const { result, urls } = await run(root, { environment: 'dev' });

    expect(urls).toEqual(['https://api.example.com/x?a=p&b=p']);
    expect(warningsOf(result)).toBe('[[[]]]');
  });

  it('never answers from the server\'s own environment, and says the name is unresolved', async () => {
    process.env.ROOT_VARS_SERVER_SECRET = 'leaked';
    try {
      const root = await collection({
        'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
        '.env': 'OTHER=1\n',
        'r.yml': ymlRequest('s={{process.env.ROOT_VARS_SERVER_SECRET}}'),
      });

      const { result, urls } = await run(root);

      expect(urls).toHaveLength(1);
      expect(urls[0]).not.toContain('leaked');
      expect(warningsOf(result)).toContain('process.env.ROOT_VARS_SERVER_SECRET');
    } finally {
      delete process.env.ROOT_VARS_SERVER_SECRET;
    }
  });

  it('reads the .env of collectionRoot when a subfolder is run', async () => {
    const root = await collection({
      'opencollection.yml': YML_ROOT(yv('colv', 'COL')),
      '.env': 'K=root\n',
      'sub/r.yml': ymlRequest('k={{process.env.K}}&c={{colv}}'),
    });

    expect((await run(join(root, 'sub'), { collectionRoot: root })).urls).toEqual([
      'https://api.example.com/x?k=root&c=COL',
    ]);
  });
});

describe('a request that never got an answer still says which settings it lost', () => {
  const NOTE = '.env could not be read (EISDIR)';
  const failing = async (request: string) => {
    const root = await collection({
      'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: c\n',
      '.env/placeholder': '',
      'r.yml': request,
    });
    const { result } = await run(root);
    return result.groups[0].results[0];
  };

  it('when the oauth2 token could not be obtained', async () => {
    mockFetch.mockRejectedValue(new Error('token endpoint down'));

    const outcome = await failing(
      ymlRequest(
        'x=1',
        '  auth:\n    type: oauth2\n    grantType: client_credentials\n'
          + '    accessTokenUrl: https://auth.example.com/token\n'
          + '    clientId: id\n    clientSecret: "{{process.env.S}}"\n',
      ),
    );

    expect(outcome.error).toContain('The request was not sent');
    expect(outcome.warnings).toEqual([expect.stringContaining(NOTE)]);
  });

  it('when a pre-request script threw', async () => {
    const outcome = await failing(ymlRequest(
      'x=1',
      'runtime:\n  scripts:\n    - type: before-request\n      code: throw new Error("no")\n',
    ));

    expect(outcome.error).toContain('no');
    expect(outcome.warnings).toEqual([expect.stringContaining(NOTE)]);
  });

  it('when the target was refused, naming the variable that spoiled it', async () => {
    jest.mocked(validateUrl).mockResolvedValueOnce({ valid: false, reason: 'bad target' });

    const outcome = await failing(ymlRequest('x={{process.env.S}}'));

    expect(outcome.error).toContain('bad target');
    expect(outcome.warnings).toEqual([
      expect.stringContaining(NOTE),
      'unresolved variable: {{process.env.S}}',
    ]);
  });

  it('when the network failed', async () => {
    mockFetch.mockRejectedValue(new Error('refused'));

    const outcome = await failing(ymlRequest('x=1'));

    expect(outcome.error).toBeDefined();
    expect(outcome.warnings).toEqual([expect.stringContaining(NOTE)]);
  });
});
