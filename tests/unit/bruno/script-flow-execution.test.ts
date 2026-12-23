/**
 * What a script's environment and collection variables, and the way it steers the
 * run, do to the requests that follow. Read off what was handed to fetch.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  root = await mkdtemp(join(tmpdir(), 'script-flow-'));
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => new Response('{"leak":"{{apiKey}}"}', { headers: { 'content-type': 'application/json' } }));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function files(contents: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(contents)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
}

const block = (script: string) => script.split('\n').map((line) => `  ${line}`).join('\n');

interface Parts { before?: string; after?: string; tests?: string; vars?: Record<string, string>; asserts?: string; seen?: string }

/** A request that shows `{{seen}}` in a header. */
const bru = (name: string, seq: number, { before, after, tests, vars, asserts, seen = '{{who}}' }: Parts = {}): string => [
  `meta {\n  name: ${name}\n  type: http\n  seq: ${seq}\n}`,
  `get {\n  url: https://api.test/${name}\n  body: none\n  auth: none\n}`,
  `headers {\n  X-Seen: ${seen}\n}`,
  vars && `vars:pre-request {\n${Object.entries(vars).map(([key, value]) => `  ${key}: ${value}`).join('\n')}\n}`,
  asserts && `assert {\n  ${asserts}\n}`,
  before && `script:pre-request {\n${block(before)}\n}`,
  after && `script:post-response {\n${block(after)}\n}`,
  tests && `tests {\n${block(tests)}\n}`,
].filter(Boolean).join('\n\n') + '\n';

const manifest = { 'bruno.json': JSON.stringify({ version: '1', name: 'Flow', type: 'collection' }) };

const run = (options: Parameters<typeof RequestExecutor.executeCollection>[1] = {}) =>
  RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, ...options });

/** `name=header` of every request sent, in order. */
const wire = () => mockFetch.mock.calls.map(([url, options]) => `${String(url).split('/').pop()}=${options.headers['X-Seen']}`);
const order = () => mockFetch.mock.calls.map(([url]) => String(url).split('/').pop()).join('');
const reported = (results: Array<{ name: string; skipReason?: string }>) =>
  results.map((r) => r.name + (r.skipReason ? `:${r.skipReason}` : '')).join(' ');

describe('environment and collection variables written by a script', () => {
  it('fill this request and the next ones, and no file changes', async () => {
    const environment = 'vars {\n  who: file\n}\n';
    await files({
      ...manifest,
      'environments/Dev.bru': environment,
      'a.bru': bru('A', 1, { before: 'bru.setEnvVar("who", "script");' }),
      'b.bru': bru('B', 2, { after: 'bru.setEnvVar("who", "later");' }),
      'c.bru': bru('C', 3, { before: 'req.setHeader("X-Layer", bru.getEnvVar("who"));' }),
    });
    await run({ environment: 'Dev' });
    expect(wire()).toEqual(['A=script', 'B=script', 'C=later']);
    expect(mockFetch.mock.calls[2][1].headers['X-Layer']).toBe('later');
    expect(await readFile(join(root, 'environments/Dev.bru'), 'utf8')).toBe(environment);
  });

  it('stay at their own layer', async () => {
    await files({
      ...manifest,
      'collection.bru': 'vars:pre-request {\n  who: collection-file\n}\n',
      'a.bru': bru('A', 1, { after: 'bru.setCollectionVar("who", "collection");' }),
      'b.bru': bru('B', 2, { after: 'bru.setEnvVar("who", "env");' }),
      'c.bru': bru('C', 3, { after: 'bru.setCollectionVar("who", "collection-2");' }),
      'd.bru': bru('D', 4, { vars: { who: 'request' } }),
      'e.bru': bru('E', 5, { after: 'bru.deleteEnvVar("who");' }),
      'f.bru': bru('F', 6, { after: 'bru.setVar("who", "runtime");' }),
      'g.bru': bru('G', 7, { before: 'bru.setEnvVar("who", "env-2");' }),
    });
    await run();
    expect(wire()).toEqual([
      'A=collection-file', 'B=collection', 'C=env', 'D=request', 'E=env', 'F=collection-2', 'G=runtime',
    ]);
  });

  it('deleting a value the file gave leaves the placeholder unfilled', async () => {
    await files({
      ...manifest,
      'environments/Dev.bru': 'vars {\n  who: file\n}\n',
      'a.bru': bru('A', 1, { after: 'bru.deleteAllEnvVars();' }),
      'b.bru': bru('B', 2),
    });
    await run({ environment: 'Dev' });
    expect(wire()).toEqual(['A=file', 'B={{who}}']);
  });

  it('a deleted value is gone for later requests, their scripts and the captures', async () => {
    await files({
      ...manifest,
      'environments/Dev.bru': 'vars {\n  region: eu\n}\n',
      'collection.bru': 'vars:pre-request {\n  who: file\n}\n',
      'a.bru': bru('A', 1, { after: 'bru.deleteCollectionVar("who"); bru.deleteEnvVar("region");' }),
      'b.bru': bru('B', 2, { before: 'req.setHeader("X-Has", String([bru.hasCollectionVar("who"), bru.hasEnvVar("region")]));' }),
    });
    const result = await run({ environment: 'Dev', captureVariables: ['who', 'region'] });
    expect(wire()).toEqual(['A=file', 'B={{who}}']);
    expect(mockFetch.mock.calls[1][1].headers['X-Has']).toBe('false,false');
    expect(result.groups[0].capturedVariables).toBeUndefined();
  });

  it('other variables that mention one follow it', async () => {
    await files({
      ...manifest,
      'collection.bru': 'vars:pre-request {\n  greeting: hi {{who}}\n}\n',
      'a.bru': bru('A', 1, { before: 'bru.setEnvVar("who", "Ada");', seen: '{{greeting}}' }),
    });
    await run();
    expect(wire()).toEqual(['A=hi Ada']);
  });

  it('go in as they are, so a value from a response cannot name another variable', async () => {
    await files({
      ...manifest,
      'a.bru': bru('A', 1, { seen: 'x', after: 'bru.setEnvVar("who", res.body.leak); bru.setCollectionVar("part", res.body.leak);' }),
      'b.bru': bru('B', 2),
      'c.bru': bru('C', 3, { vars: { who: 'me {{who}}' } }),
      'd.bru': bru('D', 4, { vars: { all: '{{part}}' }, seen: '{{all}}' }),
    });
    await run({ variables: { apiKey: 'S3CRET' } });
    expect(wire()).toEqual(['A=x', 'B={{apiKey}}', 'C=me {{apiKey}}', 'D={{apiKey}}']);
  });

  it('an object is its JSON in a placeholder and itself in a script', async () => {
    await files({
      ...manifest,
      'a.bru': bru('A', 1, { seen: 'x', after: 'bru.setEnvVar("who", { id: 7 });' }),
      'b.bru': bru('B', 2, { before: 'req.setHeader("X-Id", String(bru.getEnvVar("who").id));' }),
    });
    await run();
    expect(wire()[1]).toBe('B={"id":7}');
    expect(mockFetch.mock.calls[1][1].headers['X-Id']).toBe('7');
  });

  it('a path reads into an object, whose own text is never expanded', async () => {
    await files({
      ...manifest,
      'environments/Dev.bru': 'vars {\n  line: <{{who.list[0]}}>\n}\n',
      'a.bru': bru('A', 1, { seen: 'x', after: 'bru.setEnvVar("who", { id: 7, list: [res.body.leak] }); bru.setCollectionVar("c", { d: res.body.leak });' }),
      'b.bru': bru('B', 2, { seen: '{{who.id}} {{who.list[0]}} {{line}} {{c.d}} {{who.none}}', before: `
req.setHeader("X-Script", bru.interpolate("{{who.id}} {{who.list[0]}} {{c.d}} {{who.none}}"));` }),
      'c.bru': bru('C', 3, { vars: { who: 'text' }, seen: '{{who.id}}', before: 'req.setHeader("X-Script", bru.interpolate("{{who.id}}"));' }),
    });
    await run({ environment: 'Dev', variables: { apiKey: 'S3CRET' } });
    const script = mockFetch.mock.calls.map(([, options]) => options.headers['X-Script']);
    expect(wire()[1]).toBe('B=7 {{apiKey}} <{{apiKey}}> {{apiKey}} {{who.none}}');
    expect(script[1]).toBe('7 {{apiKey}} {{apiKey}} {{who.none}}');
    // The request's own variable covers the object, so there is nothing to walk.
    expect(wire()[2]).toBe('C={{who.id}}');
    expect(script[2]).toBe('{{who.id}}');
  });

  it.each(['setEnvVar', 'setCollectionVar'])('%s: a dotted name for itself does not expand what a response held', async (setter) => {
    await files({
      ...manifest,
      'a.bru': bru('A', 1, { seen: 'x', after: `bru.${setter}("session", { token: res.body.leak });` }),
      'b.bru': bru('B', 2, { vars: { 'session.token': 'Bearer {{session.token}}' }, seen: '{{session.token}}' }),
    });
    await run({ variables: { apiKey: 'S3CRET' } });
    expect(wire()[1]).toBe('B=Bearer {{apiKey}}');
  });

  it('leave a data row of the same name as it was, filled in', async () => {
    await files({
      ...manifest,
      'a.bru': bru('A', 1, { seen: 'x', after: 'bru.setEnvVar("user", "zz"); bru.setEnvVar("mine", { a: 1 });' }),
      'b.bru': bru('B', 2, {
        seen: '{{user.name}} {{user.id}} {{user}}',
        before: 'req.setHeader("X-Script", bru.interpolate("{{user.name}} {{user.id}} {{user}}")); req.setHeader("X-Type", typeof bru.getVar("mine"));',
      }),
    });
    await run({ data: [{ first: 'Ada', user: { name: '{{first}}', id: '{{$guid}}' } }] });
    const { headers } = mockFetch.mock.calls[1][1];
    const [name, id, whole] = headers['X-Seen'].split(' ');
    expect(name).toBe('Ada');
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(whole)).toEqual({ name, id });
    expect(headers['X-Script']).toBe(headers['X-Seen']);
    expect(headers['X-Type']).toBe('object');
  });

  it('stay inside their group', async () => {
    await files({
      ...manifest,
      'a.bru': bru('A', 1, { seen: 'x', after: 'bru.setEnvVar("who", "script"); bru.setCollectionVar("who", "script");' }),
      'b.bru': bru('B', 2),
    });
    await run({ groups: [{ name: 'one', requests: ['a.bru'] }, { name: 'two', requests: ['b.bru'] }] });
    expect(wire()).toEqual(['A=x', 'B={{who}}']);
  });

  it('can be captured, and are kept when the script then throws', async () => {
    await files({ ...manifest, 'a.bru': bru('A', 1, { after: 'bru.setEnvVar("who", "kept"); throw new Error("boom");' }), 'b.bru': bru('B', 2) });
    const result = await run({ captureVariables: ['who'] });
    expect(result.groups[0].capturedVariables).toEqual({ who: 'kept' });
    expect(wire()[1]).toBe('B=kept');
  });

  it('a generator in a collection variable keeps its one value for the request when a script writes', async () => {
    await files({
      ...manifest,
      'collection.bru': 'vars:pre-request {\n  id: {{$guid}}\n}\n',
      'a.bru': bru('A', 1, { seen: '{{id}}', before: 'req.setHeader("X-Id", bru.getVar("id")); bru.setEnvVar("other", 1);' }),
    });
    await run();
    const { headers } = mockFetch.mock.calls[0][1];
    expect(headers['X-Seen']).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers['X-Id']).toBe(headers['X-Seen']);
  });
});

describe('scripts that steer the run', () => {
  const four = (parts: Record<string, Parts>) => files({
    ...manifest,
    ...Object.fromEntries(['A', 'B', 'C', 'D'].map((name, i) => [`${name.toLowerCase()}.bru`, bru(name, i + 1, { seen: 'x', ...parts[name] })])),
  });

  it.each([
    ['a pre-request script', { before: 'bru.setNextRequest("D");' }],
    ['a post-response script', { after: 'bru.setNextRequest("D");' }],
    ['a test script', { tests: 'bru.runner.setNextRequest("D");' }],
  ])('%s can name the next request', async (_name, parts) => {
    await four({ A: parts });
    const result = await run();
    expect(order()).toBe('AD');
    expect(reported(result.groups[0].results)).toBe('A D B:script C:script');
    expect(result.groups[0].results[2]).toMatchObject({ skipped: true, path: join(root, 'b.bru') });
    expect(result.bail).toBeUndefined();
  });

  it('the last script to name one decides', async () => {
    await four({ A: { before: 'bru.setNextRequest("C");', tests: 'bru.setNextRequest("D");' } });
    await run();
    expect(order()).toBe('AD');
  });

  it('polls until an answer comes', async () => {
    await four({ B: { after: 'const n = Number(bru.getVar("n") || 0) + 1; bru.setVar("n", n);\nif (n < 3) bru.setNextRequest("B");' } });
    await run();
    expect(order()).toBe('ABBBCD');
  });

  it('skipRequest sends nothing, runs no later script and goes on', async () => {
    await four({ B: { before: 'bru.runner.skipRequest(); bru.setVar("v", 1);', tests: 'test("t", function () {});', asserts: 'res.status: eq 200' } });
    const result = await run({ captureVariables: ['v'] });
    expect(order()).toBe('ACD');
    expect(result.groups[0].results[1]).toMatchObject({ name: 'B', status: 0, skipped: true, skipReason: 'script', tests: [] });
    expect(result.groups[0].capturedVariables).toEqual({ v: '1' });
    expect(result.summary.failed).toBe(0);
  });

  it('a skipped request keeps its warnings', async () => {
    await four({ A: { before: 'bru.runner.skipRequest();', seen: '{{missing}}' } });
    const result = await run();
    expect(result.groups[0].results[0]).toMatchObject({ skipReason: 'script', warnings: [expect.stringContaining('missing')] });
  });

  it('skipRequest after the response does nothing', async () => {
    await four({ A: { after: 'bru.runner.skipRequest();' } });
    const result = await run();
    expect(result.groups[0].results[0].skipped).toBeUndefined();
    expect(order()).toBe('ABCD');
  });

  it('stopExecution ends this group only', async () => {
    await four({ A: { after: 'bru.runner.stopExecution();' } });
    const result = await run({ groups: [{ requests: ['a.bru', 'b.bru'] }, { requests: ['c.bru', 'd.bru'] }] });
    expect(order()).toBe('ACD');
    expect(reported(result.groups[0].results)).toBe('A B:script');
  });

  it('a failure that ends the run outranks a jump', async () => {
    await four({ A: { after: 'bru.setNextRequest("C");' }, C: { tests: 'bru.setNextRequest("A");\ntest("t", function () { throw new Error("no"); });' } });
    const result = await run({ bail: true });
    expect(order()).toBe('AC');
    expect(reported(result.groups[0].results)).toBe('A C B:script D:bail');
    expect(result.bail).toMatchObject({ at: 'C', skipped: 1 });
  });

  it('a parallel group ignores a jump and says so', async () => {
    await four({ A: { before: 'bru.setNextRequest("D");' } });
    const result = await run({ groups: [{ requests: ['a.bru', 'b.bru'], parallel: true }] });
    expect(result.groups[0].results.map((r) => r.warnings?.length ?? 0)).toEqual([1, 0]);
    expect(result.groups[0].results[0].warnings![0]).toContain('no effect in a parallel group');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['stopExecution', { after: 'bru.runner.stopExecution();' }, {}, 'script'],
    ['a failure under bail', { tests: 'test("t", function () { throw new Error("no"); });' }, { bail: true }, 'bail'],
  ])('%s holds back what a parallel group has not started', async (_name, parts, options, reason) => {
    await four({ A: parts });
    const result = await run({ ...options, maxConcurrency: 1, groups: [{ requests: ['a.bru', 'b.bru', 'c.bru'], parallel: true }] });
    expect(order()).toBe('A');
    expect(reported(result.groups[0].results)).toBe(`A B:${reason} C:${reason}`);
  });

  it('a gate waits for the position, however often a request before it runs', async () => {
    await four({ A: { after: 'const n = Number(bru.getVar("n") || 0) + 1; bru.setVar("n", n);\nif (n < 4) bru.setNextRequest("A");' } });
    await run({
      parallel: true,
      groups: [
        { name: 'listener', requests: ['a.bru', 'b.bru'] },
        { name: 'trigger', requests: ['c.bru'], startAfter: { group: 'listener', requestsCompleted: 2 } },
      ],
    });
    expect(order()).toBe('AAAABC');
  });

  it('a gate on a parallel group counts what has run', async () => {
    await four({});
    const result = await run({
      parallel: true,
      groups: [
        { name: 'listener', requests: ['a.bru', 'b.bru'], parallel: true },
        { name: 'trigger', requests: ['c.bru'], startAfter: { group: 'listener', requestsCompleted: 2 } },
      ],
    });
    expect(result.groups[1].error).toBeUndefined();
    expect(order()).toBe('ABC');
  });

  it('a group that never stops jumping ends with an error, counted as a failure', async () => {
    await files({ ...manifest, 'a.bru': bru('A', 1, { seen: 'x', before: 'x' }) });
    const scriptRunner = {
      runPreRequestScript: async () => ({ variables: {}, mutations: {}, flow: { nextRequest: 'A', skip: true } }),
      runScript: jest.fn(),
    } as unknown as typeof TestRunner;
    const result = await run({ scriptRunner });
    expect(result.groups[0].error).toContain('Stopped after 10000 jumps');
    expect(result.groups[0].results).toHaveLength(1);
    expect(result.summary.failed).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('bail stops at a group that never stops jumping', async () => {
    await files({ ...manifest, 'a.bru': bru('A', 1, { seen: 'x', before: 'x' }), 'b.bru': bru('B', 2, { seen: 'x' }) });
    const scriptRunner = {
      runPreRequestScript: async () => ({ variables: {}, mutations: {}, flow: { nextRequest: 'A', skip: true } }),
      runScript: jest.fn(),
    } as unknown as typeof TestRunner;
    const result = await run({
      scriptRunner,
      bail: true,
      groups: [{ name: 'endless', requests: ['a.bru'] }, { name: 'next', requests: ['b.bru'] }],
    });
    expect(result.bail).toEqual({ reason: 'group failure', at: 'endless', group: 0, skipped: 1 });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

it('a declared assertion and a post-response variable can use a generator', async () => {
  await files({
    ...manifest,
    'a.bru': bru('A', 1, { seen: 'x', asserts: 'bru.interpolate("{{$guid}}").length: eq 36' })
      + '\nvars:post-response {\n  id: bru.interpolate("{{$guid}}")\n}\n',
  });
  const result = await run({ captureVariables: ['id'] });
  expect(result.groups[0].results[0].tests).toEqual([expect.objectContaining({ status: 'pass' })]);
  expect(result.groups[0].capturedVariables!.id).toMatch(/^[0-9a-f-]{36}$/);
});

it('a script knows its data row and its place among them', async () => {
  await files({
    ...manifest,
    'a.bru': bru('A', 1, { seen: 'x', before: 'const it = bru.runner; req.setHeader("X-Seen", [it.iterationIndex, it.totalIterations, it.iterationData.get("who")].join("/"));' }),
  });
  await run({ data: [{ who: 'Ada' }, { who: 'Bob' }] });
  expect(wire()).toEqual(['A=0/2/Ada', 'A=1/2/Bob']);
  mockFetch.mockClear();
  await run();
  expect(wire()).toEqual(['A=0/1/']);
});
