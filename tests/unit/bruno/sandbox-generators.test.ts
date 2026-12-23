/**
 * Bruno's generators, compiled inside the sandbox.
 */
import vm from 'node:vm';
import { mockDataFunctions } from '@usebruno/common';
import { buildGeneratorsLib, sandboxGeneratorsLib } from '../../../src/bruno/sandbox-generators';
import { runTestJob } from '../../../src/bruno/sandbox-worker';
import { TestRunner } from '../../../src/bruno/test-runner';

const load = (lib: string) => {
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(lib, context);
  return context;
};

describe('the generators in the sandbox', () => {
  it('offers every one the package has, and each gives a value', async () => {
    const names = Object.keys(mockDataFunctions);
    expect(names.length).toBeGreaterThan(100);
    // Repeated, since some take a different path from one call to the next.
    const outcome = await TestRunner.runPreRequestScript(`
      const failed = {};
      for (const name of ${JSON.stringify(names)}) {
        for (let i = 0; i < 50; i++) {
          const text = bru.interpolate("{{$" + name + "}}");
          if (text === "" || text === "undefined" || text.includes("{{$")) failed[name] = text;
        }
      }
      bru.setVar("failed", failed);`, { url: 'https://x.test', method: 'GET', headers: {}, body: null }, { timeout: 20_000 });
    expect(outcome.error).toBeUndefined();
    expect(outcome.variables.failed).toEqual({});
  });

  describe('when no script asks for one', () => {
    const response = { status: 200, statusText: 'OK', headers: {}, body: null, responseTime: 1 };
    const guid = 'bru.interpolate("{{$guid}}")';

    it('works in a declared assertion', () => {
      const { results } = runTestJob('', response, 5000, undefined, [{ name: `${guid}.length`, value: 'eq 36' }]);
      expect(results).toEqual([expect.objectContaining({ status: 'pass' })]);
    });

    it('works in a post-response variable', () => {
      const { variables } = runTestJob('', response, 5000, undefined, undefined, [{ name: 'id', value: guid }]);
      expect(variables.id).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  it('gives a script no way out of the sandbox', () => {
    const context = load(sandboxGeneratorsLib(['interpolate']));
    expect(vm.runInContext('typeof process + typeof require + typeof crypto + typeof TextEncoder', context))
      .toBe('undefined'.repeat(4));
    expect(() => vm.runInContext('__bruGenerators.guid.constructor("return process")()', context)).toThrow(/Code generation/);
  });

  it('is left out of a job that never mentions interpolate', () => {
    const read = jest.fn();
    expect(sandboxGeneratorsLib(['bru.setVar("a", 1)', undefined], read)).toBe('');
    expect(read).not.toHaveBeenCalled();
  });

  it('is read once', () => {
    const first = sandboxGeneratorsLib(['interpolate']);
    const read = jest.fn();
    expect(sandboxGeneratorsLib([undefined, 'interpolate'], read)).toBe(first);
    expect(read).not.toHaveBeenCalled();
  });

  it('is empty when the package cannot be read, and tried again', async () => {
    await jest.isolateModulesAsync(async () => {
      const fresh = await import('../../../src/bruno/sandbox-generators');
      expect(fresh.sandboxGeneratorsLib(['interpolate'], () => { throw new Error('gone'); })).toBe('');
      expect(fresh.sandboxGeneratorsLib(['interpolate'], () => 'module.exports.mockDataFunctions = {};'))
        .toBe(buildGeneratorsLib('module.exports.mockDataFunctions = {};'));
    });
  });
});
