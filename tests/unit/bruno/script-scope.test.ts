/**
 * What a script is told about where it runs, with and without a run's variable store.
 */
import { currentVariables, recordScript, scriptOptions, type ScriptSurroundings } from '../../../src/bruno/script-scope';
import type { YamlRequest } from '../../../src/bruno/types';
import { VariableScope } from '../../../src/bruno/variable-scope';
import { VariableStore } from '../../../src/bruno/variable-store';

const surroundings = (variableStore?: VariableStore): ScriptSurroundings => ({
  yaml: { info: { name: 'r', type: 'http' } } as YamlRequest,
  variableStore,
  baseVars: () => {
    const vars = new VariableScope();
    vars.set('host', 'a.test');
    vars.set('url', 'https://{{host}}');
    vars.layers.collection.set('url', 'https://{{host}}');
    return vars;
  },
  envVars: new Map([['base', '{{url}}/v1']]),
  flow: {},
});

describe('without a variable store', () => {
  it('gives a script the authored layers, filled in', () => {
    const given = surroundings();
    const options = scriptOptions(given, currentVariables(given));
    expect(options.envVariables).toEqual({ base: 'https://a.test/v1' });
    expect(options.scope).toMatchObject({ runtime: {}, hidden: {}, collection: { url: 'https://a.test' } });
  });

  it('keeps where the script sent the run, and reports no variable changed', () => {
    const given = surroundings();
    expect(recordScript(given, { variables: { a: 1 }, results: [], flow: { stop: true } })).toBe(false);
    expect(given.flow).toEqual({ stop: true });
  });
});

describe('with a variable store', () => {
  it('names as hidden only the authored values a script has covered', () => {
    const store = new VariableStore();
    store.set('url', 'https://b.test');
    store.set('unrelated', '1');
    const given = surroundings(store);
    expect(scriptOptions(given, currentVariables(given)).scope).toMatchObject({
      runtime: { url: 'https://b.test', unrelated: '1' },
      hidden: { url: 'https://a.test' },
    });
    expect(Object.keys(scriptOptions(given, currentVariables(given)).scope!.hidden!)).toEqual(['url']);
  });

  it('puts what a script wrote over the authored layers, and leaves out what it deleted', () => {
    const store = new VariableStore();
    const given = surroundings(store);
    expect(recordScript(given, {
      variables: {}, results: [], environment: { base: null, added: '{{host}}' }, collection: { url: { deep: 1 } },
    })).toBe(true);
    const options = scriptOptions(given, currentVariables(given));
    expect(options.envVariables).toEqual({ added: '{{host}}' });
    expect(options.scope?.collection).toEqual({ url: { deep: 1 } });
  });
});
