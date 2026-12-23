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
  it.each(['stack', 'message', 'name', 'constructor', 'toString'])(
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

  it('says nothing when everything was read', () => {
    const result = runTestJob("bru.setVar('a', 1); test('t', function () {});", response, 1000);
    expect(result.variables).toEqual({ a: 1 });
    expect(result.warnings).toBeUndefined();
  });
});
