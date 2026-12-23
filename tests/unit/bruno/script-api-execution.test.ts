/**
 * What the script API does to a run: the changes a pre-request script asks for,
 * read off what was handed to fetch, and the layers it reads, taken from real
 * collection files.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { TestRunner } from '../../../src/bruno/test-runner';

const mockFetch = jest.fn();
(global as { fetch: unknown }).fetch = mockFetch;

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockReturnValue({ valid: true }),
  ssrfRemediation: jest.fn(),
}));
jest.mock('../../../src/bruno/fetch-dispatcher', () => ({
  buildDispatcher: jest.fn().mockResolvedValue(undefined),
}));

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'script-api-'));
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function files(contents: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(contents)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
}

const indent = (script: string) => script.split('\n').map((line) => `        ${line}`).join('\n');

interface Parts { seq?: number; before?: string; after?: string; tests?: string; http?: string; settings?: string; tail?: string }

const request = (name: string, { seq = 1, before, after, tests, http = '', settings = '', tail = '' }: Parts): string => `info:
  name: ${name}
  type: http
  seq: ${seq}
  tags: [smoke]
http:
  method: POST
  url: "https://api.test/items"
  headers:
    - name: X-Own
      value: authored
  body:
    type: json
    data: '{"n":1}'
${http}${settings}runtime:
  scripts:
    - type: before-request
      code: |
${indent(before ?? 'const none = 1;')}
    - type: after-response
      code: |
${indent(after ?? 'const none = 1;')}
    - type: tests
      code: |
${indent(tests ?? 'const none = 1;')}
${tail}`;

const run = (options: Parameters<typeof RequestExecutor.executeCollection>[1] = {}) =>
  RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, ...options });

async function runOne(parts: Parts, options?: Parameters<typeof run>[0]) {
  await files({ 'r.yml': request('Item', parts) });
  const result = await run(options);
  return result.groups[0].results[0];
}

const sent = (call = 0): { url: string; options: RequestInit & { headers: Record<string, string> } } => ({
  url: String(mockFetch.mock.calls[call][0]),
  options: mockFetch.mock.calls[call][1],
});

describe('what a pre-request script changes on an HTTP request', () => {
  it('sends another method, in upper case', async () => {
    const result = await runOne({ before: 'req.setMethod("patch");' });
    expect(sent().options.method).toBe('PATCH');
    expect(result.method).toBe('PATCH');
  });

  it('sends one Content-Type when the script writes it in another case', async () => {
    await runOne({ before: 'req.setHeader("content-type", "application/merge-patch+json");' });
    expect(sent().options.headers).toEqual({ 'X-Own': 'authored', 'content-type': 'application/merge-patch+json' });
  });

  it('removes and replaces headers', async () => {
    await runOne({ before: 'req.deleteHeader("x-own");' });
    expect(sent().options.headers).toEqual({ 'Content-Type': 'application/json' });
    await runOne({ before: 'req.setHeaders({ A: "1" });' });
    expect(sent(1).options.headers).toEqual({ A: '1' });
  });

  it('keeps the changes when a variable makes the request be built again', async () => {
    await runOne({ before: 'bru.setVar("v", 1); req.deleteHeader("X-Own"); req.setMethod("PUT");' });
    expect(sent().options.method).toBe('PUT');
    expect(sent().options.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  const neverAnswers = () => mockFetch.mockImplementation((_url, { signal }: RequestInit) => new Promise((_resolve, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason));
  }));

  it('says a limit in the settings won, also when the request ran into it', async () => {
    neverAnswers();
    // The same setting is the budget of the script and of reading back what it
    // changed, so it has to be long enough for both on a loaded machine.
    const slow = await runOne({ settings: 'settings:\n  timeout: 500\n', before: 'req.setTimeout(5000);' });
    expect(slow.error).toContain('settings.timeout = 500ms');
    expect(slow.warnings).toEqual([expect.stringContaining('req.setTimeout()')]);

    mockFetch.mockImplementation(async () => new Response(null, { status: 302, headers: { location: '/next' } }));
    const looping = await runOne({ settings: 'settings:\n  maxRedirects: 1\n', before: 'req.setMaxRedirects(9);' });
    expect(looping.error).toBe('Too many redirects (max 1)');
    expect(looping.warnings).toEqual([expect.stringContaining('req.setMaxRedirects()')]);
  });

  it('does not send the request when the changes cannot be read back', async () => {
    const result = await runOne({ before: "const o = {}; o.o = o; req.setHeader('x-sign', '1'); req.setBody(o);" });
    expect(result.error).toContain('Could not read back what the script did: the changes to the request');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('puts a deadline on the request', async () => {
    neverAnswers();
    const result = await runOne({ before: 'req.setTimeout(20);' });
    expect(result.error).toContain('req.setTimeout() = 20ms');
  });

  it('lets the settings block win over the script, and says so', async () => {
    const result = await runOne({
      settings: 'settings:\n  timeout: 5000\n  maxRedirects: 3\n',
      before: 'req.setTimeout(1); req.setMaxRedirects(0);',
    });
    expect(result.error).toBeUndefined();
    expect(result.warnings).toEqual([
      expect.stringContaining('settings.timeout in the request file takes precedence over req.setTimeout()'),
      expect.stringContaining('settings.maxRedirects in the request file takes precedence over req.setMaxRedirects()'),
    ]);
  });

  it('stops following redirects where the script says', async () => {
    mockFetch.mockImplementation(async () => new Response(null, { status: 302, headers: { location: 'https://api.test/next' } }));
    await runOne({ before: 'req.setMaxRedirects(2);' });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

describe('what the scripts after the response read', () => {
  it('req is the request that was sent, script changes and variables included', async () => {
    const result = await runOne({
      before: 'bru.setVar("n", 2); req.setMethod("PUT"); req.setHeader("X-Own", "changed"); req.setUrl("https://api.test/other?a=1");',
      tests: `test("req", function () {
  expect(JSON.stringify([req.getMethod(), req.getHeader("X-Own"), req.getPath(), req.getQueryString(), req.getName(), req.getTimeout(), req.body.n]))
    .to.equal(JSON.stringify(["PUT", "changed", "/other", "a=1", "Item", 30000, 1]));
  expect(JSON.stringify(req.getTags())).to.equal(JSON.stringify(["smoke"]));
});`,
    });
    expect(result.tests).toEqual([expect.objectContaining({ status: 'pass' })]);
  });

  it('res.getUrl is the last URL asked', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/next' } }));
    const result = await runOne({
      tests: 'test("url", function () { expect(JSON.stringify([res.getUrl(), req.getUrl()])).to.equal(JSON.stringify(["https://api.test/next", "https://api.test/items"])); });',
    });
    expect(result.tests).toEqual([expect.objectContaining({ status: 'pass' })]);
  });

  it('req does not show a cookie that only a later hop carried', async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/next', 'set-cookie': 'sid=1' } }));
    const result = await runOne({
      tests: 'test("cookie", function () { expect(JSON.stringify(req.getHeaders())).to.not.contain("sid"); });',
    });
    expect(sent(1).options.headers.Cookie).toBe('sid=1');
    expect(result.tests).toEqual([expect.objectContaining({ status: 'pass' })]);
  });

  it('res.getSize counts bytes, not characters', async () => {
    mockFetch.mockResolvedValue(new Response('"è"'));
    const result = await runOne({ tests: 'test("size", function () { expect(res.getSize().body).to.equal(4); });' });
    expect(result.tests).toEqual([expect.objectContaining({ status: 'pass' })]);
  });
});

describe('the layers bru reads', () => {
  const LAYERS = 'JSON.stringify([bru.getCollectionVar("who"), bru.getFolderVar("who"), bru.getRequestVar("who"), bru.getVar("who")])';

  it('answers each layer by itself, from the files of a .bru collection', async () => {
    await files({
      'bruno.json': JSON.stringify({ version: '1', name: 'Layered', type: 'collection' }),
      'collection.bru': 'vars:pre-request {\n  who: collection\n  greeting: hi {{who}}\n}\n',
      '.env': 'API_KEY=from-dot-env\n',
      'environments/Staging.bru': 'vars {\n  region: eu\n}\n',
      'sub/folder.bru': 'meta {\n  name: sub\n}\n\nvars:pre-request {\n  who: folder\n}\n',
      'sub/r.bru': `meta {
  name: R
  type: http
  seq: 1
}

post {
  url: https://api.test/users/:id
  body: none
  auth: bearer
}

params:path {
  id: {{who}}
}

auth:bearer {
  token: t
}

vars:pre-request {
  who: request
}

script:pre-request {
  bru.setVar("layers", ${LAYERS});
  bru.setVar("greeting", bru.getCollectionVar("greeting"));
  bru.setVar("place", JSON.stringify([bru.getEnvName(), bru.getCollectionName(), bru.cwd(), bru.getProcessEnv("API_KEY"), bru.getAllEnvVars()]));
  bru.setVar("req", JSON.stringify([req.getAuthMode(), req.getPathParams()]));
}
`,
    });
    const result = await run({
      environment: 'Staging',
      captureVariables: ['layers', 'greeting', 'place', 'req'],
    });
    const captured = result.groups[0].capturedVariables!;
    expect(JSON.parse(captured.layers!)).toEqual(['collection', 'folder', 'request', 'request']);
    // Resolved with the values in force for this request, as the request itself is.
    expect(captured.greeting).toBe('hi request');
    expect(JSON.parse(captured.place!)).toEqual(['Staging', 'Layered', root, 'from-dot-env', { region: 'eu' }]);
    expect(JSON.parse(captured.req!)).toEqual(['bearer', [{ name: 'id', value: 'request', type: 'path' }]]);
  });

  it('lists the path parameters in use, not the query or a disabled one', async () => {
    await runOne({
      http: '  params:\n    - { name: id, value: "7", type: path }\n    - { name: old, value: "1", type: path, disabled: true }\n    - { name: q, value: "1", type: query }\n',
      before: 'req.setHeader("X-Params", JSON.stringify(req.getPathParams()));',
    });
    expect(sent().options.headers['X-Params']).toBe('[{"name":"id","value":"7","type":"path"}]');
  });

  it('has no name for a .yml collection whose root file gives none', async () => {
    await files({ 'opencollection.yml': 'opencollection: 1.0.0\n' });
    await runOne({ before: 'req.setHeader("X-Name", String(bru.getCollectionName()));' });
    expect(sent().options.headers['X-Name']).toBe('undefined');
  });

  it('names a .yml collection from its root file', async () => {
    await files({ 'opencollection.yml': 'opencollection: 1.0.0\ninfo:\n  name: Yaml API\n' });
    await runOne({ before: 'req.setHeader("X-Name", bru.getCollectionName());' });
    expect(sent().options.headers['X-Name']).toBe('Yaml API');
  });
});

describe('runtime variables across a run', () => {
  const SEEN = 'req.setHeader("X-Seen", JSON.stringify([bru.hasVar("token"), bru.getVar("token")]));';

  it('a later request has a variable an earlier one set, and deleting it restores the authored value', async () => {
    await files({
      'a.yml': request('A', { seq: 1, after: 'bru.setVar("token", "scripted");' }),
      'b.yml': request('B', { seq: 2, before: SEEN, after: 'bru.deleteVar("token");' }),
      'c.yml': request('C', { seq: 3, before: SEEN }),
    });
    await run({ variables: { token: 'authored' } });
    expect(sent(1).options.headers['X-Seen']).toBe('[true,"scripted"]');
    expect(sent(2).options.headers['X-Seen']).toBe('[false,"authored"]');
  });

  it('the script that deletes a variable reads the authored value at once', async () => {
    await files({
      'a.yml': request('A', { seq: 1, after: 'bru.setVar("token", "scripted");' }),
      'b.yml': request('B', { seq: 2, before: `bru.deleteVar("token"); ${SEEN}` }),
    });
    await run({ variables: { token: 'authored-{{part}}', part: 'x' } });
    expect(sent(1).options.headers['X-Seen']).toBe('[false,"authored-x"]');
  });

  it('deleting before the request changes this request\'s own placeholders', async () => {
    await files({
      'a.yml': request('A', { seq: 1, after: 'bru.setVar("token", "scripted");' }),
      'b.yml': request('B', { seq: 2, before: 'bru.deleteAllVars();' }).replace('value: authored', 'value: "{{token}}"'),
    });
    await run({ variables: { token: 'authored' } });
    expect(sent(1).options.headers['X-Own']).toBe('authored');
  });

  it('setting a variable from a field the response lacks clears the older value', async () => {
    await files({
      'a.yml': request('A', { seq: 1, after: 'bru.setVar("next", "page-2");' }),
      'b.yml': request('B', { seq: 2, after: 'bru.setVar("next", res.body.cursor);' }),
      'c.yml': request('C', { seq: 3, before: 'req.setHeader("X-Seen", String(bru.getVar("next")));' }),
    });
    await run();
    expect(sent(2).options.headers['X-Seen']).toBe('undefined');
  });

  it('stays inside its group', async () => {
    await files({
      'a.yml': request('A', { seq: 1, after: 'bru.setVar("token", "scripted");' }),
      'b.yml': request('B', { seq: 2, before: SEEN }),
    });
    await run({ groups: [{ name: 'one', requests: ['a.yml'] }, { name: 'two', requests: ['b.yml'] }] });
    expect(sent(1).options.headers['X-Seen']).toBe('[false,null]');
  });
});

describe('a digest answer after a script', () => {
  it('uses the credential the script wrote', async () => {
    mockFetch.mockResolvedValueOnce(new Response('', {
      status: 401, headers: { 'www-authenticate': 'Digest realm="v", nonce="N"' },
    }));
    await runOne({
      http: '  auth:\n    type: digest\n    username: "{{user}}"\n    password: p\n',
      before: 'bru.setVar("user", "from-script");',
    }, { variables: { user: 'authored' } });
    expect(new Headers(sent(1).options.headers).get('authorization')).toContain('username="from-script"');
  });
});
