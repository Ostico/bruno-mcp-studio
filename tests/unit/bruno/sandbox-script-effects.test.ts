/**
 * What a script writes besides runtime variables, and what it can ask about the
 * run: environment and collection variables, where the run goes next, the data
 * row, `bru.interpolate` and the test results. One sandbox job at a time.
 */
import { TestRunner } from '../../../src/bruno/test-runner';
import type { MockRequestData, MockResponseData, TestRunnerOptions } from '../../../src/bruno/types';

const request: MockRequestData = { url: 'https://api.test/', method: 'GET', headers: {}, body: null };
const response: MockResponseData = {
  status: 200, statusText: 'OK', headers: {}, body: {}, rawBody: '{}', responseTime: 3,
};

const seeded: TestRunnerOptions = {
  variables: {
    token: 'runtime-token', both: 'env', region: 'eu', base: 'coll', covered: 'folder', asked: 'request', plan: 'row',
  },
  envVariables: { both: 'env', region: 'eu', token: 'env-token', covered: 'env', asked: 'env', plan: 'env' },
  scope: {
    runtime: { token: 'runtime-token' },
    hidden: { token: 'env-token' },
    collection: { both: 'coll', base: 'coll' },
    folder: { covered: 'folder' },
    request: { asked: 'request' },
    processEnv: {},
    iteration: { index: 2, total: 5, data: { plan: 'row', user: { name: 'Ada', tags: ['x', '{{region}}'] } } },
  } as TestRunnerOptions['scope'],
};

const pre = (script: string, options: TestRunnerOptions = seeded) =>
  TestRunner.runPreRequestScript(script, request, options);

async function ask(body: string, options?: TestRunnerOptions): Promise<unknown> {
  const outcome = await pre(`bru.setVar("out", JSON.stringify({ v: (function () { ${body} })() }));`, options);
  expect(outcome.error).toBeUndefined();
  return JSON.parse(outcome.variables.out as string).v;
}

describe('environment and collection variables a script writes', () => {
  it('hands over each layer, keeping the type of a value', async () => {
    const outcome = await pre(`bru.setEnvVar("n", 1); bru.setEnvVar("o", { a: [1] });
      bru.setCollectionVar("c", true);`);
    expect(outcome.environment).toEqual({ n: 1, o: { a: [1] } });
    expect(outcome.collection).toEqual({ c: true });
    expect(outcome.variables).toEqual({});
  });

  it('leaves the parts out when a script wrote nothing', async () => {
    const outcome = await pre('bru.getEnvVar("both");');
    expect(outcome).not.toHaveProperty('environment');
    expect(outcome).not.toHaveProperty('collection');
    expect(outcome).not.toHaveProperty('flow');
  });

  it('spells a removal, and a write of undefined, as null', async () => {
    const outcome = await pre(`bru.deleteEnvVar("both"); bru.deleteEnvVar("absent");
      bru.setEnvVar("u", undefined); bru.deleteCollectionVar("base"); bru.deleteCollectionVar("absent");`);
    expect(outcome.environment).toEqual({ both: null, u: null });
    expect(outcome.collection).toEqual({ base: null });
  });

  it('removes all of a layer', async () => {
    const outcome = await pre('bru.deleteAllEnvVars(); bru.deleteAllCollectionVars();');
    expect(outcome.environment).toEqual({
      both: null, region: null, token: null, covered: null, asked: null, plan: null,
    });
    expect(outcome.collection).toEqual({ both: null, base: null });
  });

  it.each([
    ['an environment value goes over a collection one', 'bru.setCollectionVar("both", "c2"); return bru.getVar("both");', 'env'],
    ['a collection value alone is what the name means', 'bru.setCollectionVar("base", "c2"); return bru.getVar("base");', 'c2'],
    ['a new environment value is what the name means', 'bru.setEnvVar("region", "us"); return bru.getVar("region");', 'us'],
    ['removing the environment value uncovers the collection one', 'bru.deleteEnvVar("both"); return bru.getVar("both");', 'coll'],
    ['removing the only value leaves none', 'bru.deleteEnvVar("region"); return typeof bru.getVar("region");', 'undefined'],
    ['a runtime value stays on top', 'bru.setEnvVar("token", "e2"); return [bru.getVar("token"), bru.getEnvVar("token")];', ['runtime-token', 'e2']],
    ['and uncovers the new one when removed', 'bru.setEnvVar("token", "e2"); bru.deleteVar("token"); return bru.getVar("token");', 'e2'],
    ['a folder value stays on top', 'bru.setEnvVar("covered", "e2"); return bru.getVar("covered");', 'folder'],
    ['a request value stays on top', 'bru.setEnvVar("asked", "e2"); return bru.getVar("asked");', 'request'],
    ['a data row value stays on top', 'bru.setEnvVar("plan", "e2"); return bru.getVar("plan");', 'row'],
  ])('%s', async (_name, body, expected) => {
    expect(await ask(body)).toEqual(expected);
  });

  it('works with nothing seeded', async () => {
    expect(await ask(`bru.setCollectionVar("c", 1); bru.setEnvVar("e", 2);
      return [bru.getCollectionVar("c"), bru.getVar("c"), bru.getEnvVar("e"), bru.getVar("e")];`, {})).toEqual([1, 1, 2, 2]);
  });

  it.each([
    ['bru.setEnvVar("", 1)', 'Creating a env variable without specifying a name'],
    ['bru.setCollectionVar("", 1)', 'Creating a variable without specifying a name'],
    ['bru.setEnvVar("a b", 1)', 'Variable name: "a b" contains invalid characters!'],
    ['bru.setCollectionVar("a/b", 1)', 'Variable name: "a/b" contains invalid characters!'],
  ])('refuses %s', async (script, message) => {
    const outcome = await pre(script);
    expect(outcome.error).toContain(message);
    expect(outcome.environment).toBeUndefined();
    expect(outcome.collection).toBeUndefined();
  });

  it.each(['(function () { var o = {}; o.o = o; return o; })()', 'BigInt(1)'])(
    'fails at once on %s, which JSON cannot hold, and keeps the rest', async (value) => {
      const outcome = await pre(`bru.setEnvVar("ok", 1); bru.setNextRequest("X"); bru.setEnvVar("bad", ${value});`);
      expect(outcome.error).toMatch(/circular|BigInt/);
      expect(outcome.environment).toEqual({ ok: 1 });
      expect(outcome.flow).toEqual({ nextRequest: 'X' });
    });

  it('accepts every character a name may have', async () => {
    expect((await pre('bru.setEnvVar("a-b_c.D9", 1);')).environment).toEqual({ 'a-b_c.D9': 1 });
  });

  it('keeps what a script did before it threw, in both phases', async () => {
    const script = 'bru.setEnvVar("a", 1); bru.setCollectionVar("b", 2); bru.setNextRequest("X"); throw new Error("boom");';
    const kept = { environment: { a: 1 }, collection: { b: 2 }, flow: { nextRequest: 'X' } };
    expect(await pre(script)).toMatchObject({ ...kept, error: expect.stringContaining('boom') });
    expect(await TestRunner.runScript(script, response, seeded)).toMatchObject(kept);
  });

  it('takes only plain data from a script that replaces the reader', async () => {
    const odd = await pre(`__bruEffects = function () {
      return '{"environment":{"__proto__":{"x":1},"a":1},"collection":[1],"flow":{"nextRequest":7,"stop":"yes","skip":1}}'; };`);
    expect(odd.environment).toEqual({ a: 1 });
    expect(odd).not.toHaveProperty('collection');
    expect(odd.flow).toEqual({ nextRequest: '7' });
    for (const answer of ['"not json"', '"null"', '{}', '(function () { throw 1; })()']) {
      const outcome = await pre(`bru.setEnvVar("a", 1); __bruEffects = function () { return ${answer}; };`);
      expect(outcome).not.toHaveProperty('environment');
      expect(outcome).not.toHaveProperty('flow');
    }
  });
});

describe('where a script sends the run', () => {
  it.each([
    ['bru.setNextRequest("Login")', { nextRequest: 'Login' }],
    ['bru.runner.setNextRequest("Login")', { nextRequest: 'Login' }],
    ['bru.setNextRequest("A"); bru.setNextRequest("B")', { nextRequest: 'B' }],
    ['bru.setNextRequest(null)', { nextRequest: null }],
    ['bru.setNextRequest(BigInt(7))', { nextRequest: '7' }],
    ['bru.setNextRequest(undefined)', undefined],
    ['bru.runner.skipRequest()', { skip: true }],
    ['bru.runner.stopExecution()', { stop: true }],
  ])('%s', async (script, flow) => {
    expect((await pre(script)).flow).toEqual(flow);
    expect((await TestRunner.runScript(script, response, seeded)).flow).toEqual(flow);
  });
});

describe('the data row', () => {
  it.each([
    ['return [bru.runner.iterationIndex, bru.runner.totalIterations];', [2, 5]],
    ['return bru.runner.iterationData.get("plan");', 'row'],
    ['return bru.runner.iterationData.get("user").name;', 'Ada'],
    ['return typeof bru.runner.iterationData.get("toString");', 'undefined'],
    ['return bru.runner.iterationData.has("plan");', true],
    ['return bru.runner.iterationData.has("region");', false],
    ['return Object.keys(bru.runner.iterationData.get());', ['plan', 'user']],
    ['bru.runner.iterationData.get().plan = "x"; return bru.runner.iterationData.get("plan");', 'row'],
    ['return JSON.parse(bru.runner.iterationData.stringify()).plan;', 'row'],
  ])('%s', async (body, expected) => {
    expect(await ask(body)).toEqual(expected);
  });

  it('counts one iteration without a data file', async () => {
    expect(await ask(`return [bru.runner.iterationIndex, bru.runner.totalIterations, bru.runner.iterationData.get(),
      bru.runner.iterationData.has("a"), bru.runner.iterationData.stringify()];`, {})).toEqual([0, 1, {}, false, '{}']);
  });
});

describe('bru.interpolate', () => {
  it.each([
    ['return bru.interpolate("{{region}}/{{base}}/{{none}}");', 'eu/coll/{{none}}'],
    ['bru.setVar("o", { a: { b: [1, { c: "deep" }] } }); return bru.interpolate("{{o.a.b[1].c}} {{o.a.b.0}} {{o.a.x}} {{o.a.b.0.z.y}}");', 'deep 1 {{o.a.x}} {{o.a.b.0.z.y}}'],
    ['bru.setVar("o", { a: null }); return bru.interpolate("{{o.a}} {{o.a.b}} {{o}}");', 'null {{o.a.b}} {"a":null}'],
    ['bru.setVar("o", { "a b": 1 }); return bru.interpolate("{{o[\\"a b\\"]}}{{o[\'a b\']}}");', '11'],
    ['bru.setVar("o", { "a b": 1 }); return bru.interpolate({ k: "{{o[\\"a b\\"]}}" });', { k: '1' }],
    ['return bru.interpolate("{{user.name}} {{user.tags[1]}}");', 'Ada eu'],
    ['bru.setVar("t", "{{region}}"); return bru.interpolate("{{t}}");', '{{region}}'],
    ['bru.setVar("q", "say \\"hi\\"\\\\n"); return bru.interpolate({ a: "{{q}}", b: ["{{region}}", 1] });', { a: 'say "hi"\\n', b: ['eu', 1] }],
    ['return bru.interpolate({ "{{region}}": 1 });', { eu: 1 }],
    ['bru.setVar("d", "$& $1"); return bru.interpolate("{{d}}");', '$& $1'],
    ['return bru.interpolate("{{region.length}}");', '{{region.length}}'],
    ['return [bru.interpolate(""), bru.interpolate(null), bru.interpolate(5), bru.interpolate(true)];', ['', null, 5, true]],
  ])('%s', async (body, expected) => {
    expect(await ask(body)).toEqual(expected);
  });

  it('runs a generator in the text and leaves an unknown one', async () => {
    const [guid, other, object] = await ask(`return [bru.interpolate("{{$guid}}"), bru.interpolate("{{$nope}}{{$constructor}}"),
      bru.interpolate({ n: "{{$randomInt}}" })];`) as [string, string, { n: string }];
    expect(guid).toMatch(/^[0-9a-f-]{36}$/);
    expect(other).toBe('{{$nope}}{{$constructor}}');
    expect(object.n).toMatch(/^\d+$/);
  });

  it('works in the test phase too', async () => {
    const outcome = await TestRunner.runScript(
      'test("t", function () { expect(bru.interpolate("{{region}} {{$guid}}")).to.match(/^eu [0-9a-f-]{36}$/); });', response, seeded);
    expect(outcome.results).toEqual([{ description: 't', status: 'pass' }]);
  });
});

describe('bru.getTestResults', () => {
  it('lists the tests that ran so far', async () => {
    const outcome = await TestRunner.runScript(`
      test("good", function () {});
      test("bad", function () { throw new Error("no"); });
      const found = await bru.getTestResults();
      bru.setVar("out", JSON.stringify(found));`, response, seeded);
    const found = JSON.parse(outcome.variables.out as string);
    expect(found.summary).toMatchObject({ total: 2, passed: 1, failed: 1 });
    expect(found.results).toMatchObject([
      { description: 'good', status: 'pass' }, { description: 'bad', status: 'fail', error: expect.stringContaining('no') },
    ]);
  });
});
