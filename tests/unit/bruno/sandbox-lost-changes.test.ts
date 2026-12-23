/**
 * What a script did is read back after it ends. When that read fails, the caller
 * has to hear about it: a request sent without the header its script set looks
 * exactly like one whose script never set it.
 */
import { runPreRequestJob, runTestJob } from '../../../src/bruno/sandbox-worker';
import type { MockRequestData, MockResponseData } from '../../../src/bruno/types';

const request: MockRequestData = { url: 'https://example.test/', method: 'POST', headers: {} };
const response = { status: 200, statusText: 'OK', headers: {}, body: {} } as unknown as MockResponseData;

const CIRCULAR = 'var o = {}; o.o = o;';
/** A value whose serialising keeps the sandbox busy for `ms`. */
const slow = (ms: number) => `{ toJSON: function () { var e = Date.now() + ${ms}; while (Date.now() < e) {} return 1; } }`;

const NOT_JSON = 'they could not be serialised; a circular object or a BigInt does that';

describe('a pre-request script', () => {
  it('keeps its changes when it ends with little of its budget left', () => {
    const result = runPreRequestJob(
      `var t = Date.now(); req.setHeader('x-sign', '1'); req.setBody(${slow(400)});
       while (Date.now() < t + 700) {}`,
      request,
      1000,
    );
    expect(result.error).toBeUndefined();
    expect(result.mutations.headers).toEqual({ 'x-sign': '1' });
  });

  it.each([
    ['the changes to the request', `${CIRCULAR} req.setHeader('x-sign', '1'); req.setBody(o);`],
    ['the variables', `${CIRCULAR} bru.setVar('o', o);`],
    ['the environment and flow changes', '__bruEffects = function () { throw new Error("no"); };'],
  ])('fails when %s cannot be read', (what, script) => {
    expect(runPreRequestJob(script, request, 1000).error)
      .toBe(`Could not read back what the script did: ${what} (${NOT_JSON})`);
  });

  it('names every part that was lost', () => {
    expect(runPreRequestJob(`${CIRCULAR} bru.setVar('o', o); req.setBody(o);`, request, 1000).error)
      .toBe(`Could not read back what the script did: the variables (${NOT_JSON}); the changes to the request (${NOT_JSON})`);
  });

  it('says so when reading takes longer than the budget', () => {
    expect(runPreRequestJob(`req.setBody(${slow(5000)});`, request, 100).error)
      .toBe('Could not read back what the script did: the changes to the request (reading them took longer than 100ms)');
  });

  // The interrupt can fire a moment before the host's clock shows the budget gone.
  it('says so whatever the clock shows', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      expect(runPreRequestJob('req.setBody({ toJSON: function () { for (;;) {} } });', request, 100).error)
        .toContain('reading them took longer than 100ms');
    } finally {
      now.mockRestore();
    }
  });

  // What was set before a throw is kept for later requests, so its loss matters
  // there too.
  it('names what was lost after its own error', () => {
    expect(runPreRequestJob(`${CIRCULAR} bru.setVar('o', o); throw new Error('mine');`, request, 1000).error)
      .toBe(`Error: mine. Could not read back what the script did: the variables (${NOT_JSON})`);
  });

  it('reports only its own error when the rest was read', () => {
    const result = runPreRequestJob("bru.setVar('a', 1); throw new Error('mine');", request, 1000);
    expect(result).toEqual({ variables: { a: 1 }, mutations: {}, error: 'Error: mine' });
  });

  // The thrown value belongs to the script. Looking at it on the host would run
  // this getter where no timeout can stop it.
  it.each(['stack', 'message', 'name', 'constructor', 'toString', 'code'])(
    'never reads %s of what the failed read threw',
    (property) => {
      const started = Date.now();
      const result = runPreRequestJob(
        `req.setBody({ toJSON: function () {
          throw { get ${property}() { var e = Date.now() + 3000; while (Date.now() < e) {} } };
        } });`,
        request,
        1000,
      );
      expect(result.error).toContain('the changes to the request');
      expect(Date.now() - started).toBeLessThan(2500);
    },
  );

  it.each([
    ['a getter on an error', "Object.defineProperty(new Error('x'), 'code', { get: spin })"],
    ['a proxy of an error', "new Proxy(new Error('x'), { getOwnPropertyDescriptor: spin, get: spin, getPrototypeOf: spin })"],
  ])('never runs %s that the failed read threw', (_what, thrown) => {
    const started = Date.now();
    const result = runPreRequestJob(
      `function spin() { var e = Date.now() + 3000; while (Date.now() < e) {} }
       req.setBody({ toJSON: function () { throw ${thrown}; } });`,
      request,
      1000,
    );
    expect(result.error).toContain(NOT_JSON);
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

describe('a test script', () => {
  it('warns about variables that were lost, and keeps its results', () => {
    const result = runTestJob(`${CIRCULAR} bru.setVar('o', o); test('t', function () {});`, response, 1000);
    expect(result.results).toEqual([expect.objectContaining({ description: 't', status: 'pass' })]);
    expect(result.warnings).toEqual([`Could not read back what the script did: the variables (${NOT_JSON})`]);
  });

  it('warns about them after its own error too', () => {
    const result = runTestJob(`${CIRCULAR} bru.setVar('o', o); undefinedName();`, response, 1000);
    expect(result.results).toEqual([expect.objectContaining({ description: 'Script error', status: 'fail' })]);
    expect(result.warnings).toEqual([`Could not read back what the script did: the variables (${NOT_JSON})`]);
  });

  it('does not warn when it failed and nothing was lost', () => {
    const result = runTestJob("bru.setVar('a', 1); undefinedName();", response, 1000);
    expect(result.variables).toEqual({ a: 1 });
    expect(result.warnings).toBeUndefined();
  });

  it('warns about them when it ran out of time', () => {
    const result = runTestJob(`${CIRCULAR} bru.setVar('o', o); for (;;) {}`, response, 200);
    expect(result.results).toEqual([expect.objectContaining({ description: 'Script timeout' })]);
    expect(result.warnings).toEqual([`Could not read back what the script did: the variables (${NOT_JSON})`]);
  });

  it('keeps its results when it ends with little of its budget left', () => {
    const result = runTestJob(
      `var t = Date.now(); test('t', function () {});
       var read = __resultsJson;
       __resultsJson = function () { var e = Date.now() + 400; while (Date.now() < e) {} return read(); };
       while (Date.now() < t + 700) {}`,
      response,
      1000,
    );
    expect(result.results).toEqual([expect.objectContaining({ description: 't', status: 'pass' })]);
  });

  // An empty list would read as a script with nothing to check.
  it('fails when its results cannot be read, and keeps its variables', () => {
    const result = runTestJob(
      `bru.setVar('a', 1); test('t', function () { expect(1).to.equal(1); });
       test('u', function () { expect(1).to.equal(1); }); expect(1).to.equal(1);
       __resultsJson = function () { for (;;) {} };`,
      response,
      200,
    );
    expect(result.results).toEqual([{
      description: 'Script error',
      status: 'fail',
      error: 'Could not read back what the script did: the test results (reading them took longer than 200ms)',
    }]);
    expect(result.variables).toEqual({ a: 1 });
    expect(result.warnings).toBeUndefined();
  });

  it('keeps its results when one of them holds an error that is not text', () => {
    const result = runTestJob(
      "test('b', function () { throw { message: { toString: 1 } }; }); test('c', function () {});",
      response,
      1000,
    );
    expect(result.results.map(r => [r.description, r.status])).toEqual([['b', 'fail'], ['c', 'pass']]);
  });

  it('accepts a test name that is not text', () => {
    const result = runTestJob('test(7, function () {}); test(undefined, function () {});', response, 1000);
    expect(result.results).toEqual([{ description: 7, status: 'pass' }, { status: 'pass' }]);
  });

  // A failed check must not vanish because another entry cannot be serialised.
  it.each([
    ['a BigInt in an error', `test('b', function () { throw { message: BigInt(1) }; });`, NOT_JSON],
    ['a circular description', `${CIRCULAR} test(o, function () {});`, NOT_JSON],
    ['a list replaced with null', '__results = null;', 'they are not a list of results'],
    ['a list replaced with an object', '__results = {};', 'they are not a list of results'],
    ['a list that holds null', '__results = [null];', 'they are not a list of results'],
    ['an entry with no status', '__results = [{}];', 'they are not a list of results'],
    ['an entry with an unknown status', '__results = [{ description: "t", status: "ok" }];', 'they are not a list of results'],
    ['a list that holds text', '__results = ["pass"];', 'they are not a list of results'],
  ])('fails on %s', (_what, script, why) => {
    const result = runTestJob(
      `bru.setVar('a', 1); test('real', function () { expect(1).to.equal(2); }); ${script}`,
      response,
      1000,
    );
    expect(result.results).toEqual([{
      description: 'Script error',
      status: 'fail',
      error: `Could not read back what the script did: the test results (${why})`,
    }]);
    expect(result.variables).toEqual({ a: 1 });
    expect(result.warnings).toBeUndefined();
  });

  it('says nothing when everything was read', () => {
    const result = runTestJob("bru.setVar('a', 1); test('t', function () {});", response, 1000);
    expect(result.variables).toEqual({ a: 1 });
    expect(result.warnings).toBeUndefined();
  });
});
