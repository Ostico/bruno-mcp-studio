/**
 * What a script can ask about its surroundings, gathered for the sandbox.
 *
 * Both phases and all three transports go through here, so a name means the same
 * thing wherever a script runs.
 */
import { substitute } from './env-loader.js';
import type { RootChain } from './collection-roots.js';
import { effectiveAuth } from './effective-auth.js';
import type {
  MockRequestData,
  PreRequestScriptResult,
  ScriptFlow,
  ScriptResult,
  ScriptScope,
  TestRunnerOptions,
  YamlRequest,
} from './types.js';
import { prepareVariables } from './variable-preparation.js';
import { VariableScope } from './variable-scope.js';
import type { VariableStore } from './variable-store.js';
import { scriptTimeoutMs } from './script-timeout.js';

export interface ScriptSurroundings {
  yaml: YamlRequest;
  rootChain?: RootChain;
  variableStore?: VariableStore;
  /**
   * The authored variables, before the runtime store goes over them, as they are
   * now: a script can write the environment and the collection's variables, so
   * this is asked again after one ran. Building from these, rather than from the
   * environment alone, is what keeps a `vars:pre-request` entry when a script
   * writes a variable.
   */
  baseVars: () => VariableScope;
  /**
   * The environment layer alone: the environment file plus this group's
   * overrides. `baseVars` already contains these values and more, so this is not
   * a fallback for it: it is the narrower question a script asks when it means
   * "what was configured", not "what is in scope".
   */
  envVars: Map<string, string>;
  /** The environment the group named, if it named one. */
  environmentName?: string;
  iteration?: ScriptScope['iteration'];
  /** Where this request's scripts sent the run. Filled in as they run. */
  flow: ScriptFlow;
}

/**
 * Keep what a script did: its variables, for the rest of the group, and where it
 * sent the run. Both hold for a script that threw, up to where it did. Returns
 * whether any variable changed.
 */
export function recordScript(
  { variableStore, flow }: Pick<ScriptSurroundings, 'variableStore' | 'flow'>,
  result: PreRequestScriptResult | ScriptResult,
): boolean {
  Object.assign(flow, result.flow);
  return variableStore?.record(result) ?? false;
}

/** The variables a request is filled with, as they are now. */
export function currentVariables(
  { variableStore, baseVars }: Pick<ScriptSurroundings, 'variableStore' | 'baseVars'>,
): Map<string, string> {
  // Not baseVars as it stands when there is no store: authored values still have
  // to be expanded against each other, which is what prepareVariables does with
  // an empty runtime tier.
  return variableStore ? variableStore.merge(baseVars()) : prepareVariables(baseVars(), new Map());
}

/**
 * The options every script of a request runs with. `prepared` is the map the
 * request itself is substituted with, so `bru.getVar` and `{{placeholder}}` see
 * one consistent view.
 */
export function scriptOptions(
  surroundings: ScriptSurroundings,
  prepared: Map<string, string>,
): TestRunnerOptions {
  const { yaml, rootChain, variableStore, envVars, environmentName, iteration } = surroundings;
  const baseVars = surroundings.baseVars();
  // The placeholders in each value, resolved. `prepared` is already fully
  // expanded, so one pass is enough, and it must be only one: a captured
  // response value in there is text, not a template. A generator such as
  // `{{$guid}}` written in the environment runs again for each script, so it
  // does not match the value the request was sent with.
  const resolve = (layer: Iterable<[string, string]>): Record<string, string> =>
    Object.fromEntries(Array.from(layer, ([name, value]) => [name, substitute(value, prepared)]));

  // What scripts wrote goes in as they gave it, objects included, and unresolved.
  const withWritten = (
    layer: Record<string, unknown>,
    written: ReadonlyMap<string, unknown> = new Map(),
  ): Record<string, unknown> => Object.fromEntries(
    [...Object.entries(layer), ...written]
      .filter(([name]) => written.get(name) !== null),
  );

  const runtime = variableStore?.getAll() ?? new Map<string, string>();
  const scope: ScriptScope = {
    runtime: Object.fromEntries(runtime),
    hidden: Object.fromEntries(Array.from(baseVars)
      .filter(([name]) => runtime.has(name))
      .map(([name, value]) => [name, baseVars.isVerbatim(name) ? value : substitute(value, prepared)])),
    collection: withWritten(resolve(baseVars.layers.collection), variableStore?.written.collection),
    folder: resolve(baseVars.layers.folder),
    request: resolve(baseVars.layers.request),
    processEnv: rootChain?.dotEnv ?? {},
    environmentName,
    collectionName: rootChain?.collectionName,
    collectionPath: rootChain?.collectionPath,
    iteration,
  };
  return {
    timeout: scriptTimeoutMs(yaml.settings),
    // Object.fromEntries defines every entry as an OWN data property, so a
    // variable literally named "__proto__" is a plain key, not a prototype
    // write; the sandbox seeder then skips that key.
    variables: {
      ...Object.fromEntries(prepared),
      // An object a script wrote is an object again for the next one.
      ...(prepared instanceof VariableScope ? Object.fromEntries(prepared.verbatimValues) : {}),
    },
    envVariables: withWritten(resolve(envVars), variableStore?.written.environment),
    scope,
  };
}

/** What `req` reports that the request file states and no transport changes. */
export function describeRequest(
  yaml: YamlRequest,
  rootChain: RootChain | undefined,
  prepared: Map<string, string>,
): Pick<MockRequestData, 'name' | 'tags' | 'authMode' | 'pathParams'> {
  return {
    name: yaml.info.name,
    tags: yaml.info.tags ?? [],
    authMode: effectiveAuth(yaml, rootChain)?.type,
    pathParams: (yaml.http?.params ?? [])
      .filter((param) => param.type === 'path' && param.disabled !== true)
      .map(({ name, value }) => ({ name, value: substitute(value, prepared), type: 'path' })),
  };
}
