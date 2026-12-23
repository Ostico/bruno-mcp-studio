/**
 * Applying a request's `vars` blocks.
 *
 * The two halves are asymmetric, and reproducing that asymmetry is the point:
 *
 *   `vars:pre-request`  — RAW text, folded into the variable map used for
 *                         interpolation before the request is built. Handled
 *                         here.
 *   `vars:post-response` — JS EXPRESSIONS evaluated against the response and
 *                         stored via bru.setVar. Handled in sandbox-assert.ts,
 *                         because it needs the sandbox.
 *
 * Extracted from request-executor.ts, which crossed the repo-wide max-lines
 * ceiling.
 */

import { expandDynamicVariables } from './dynamic-variables.js';
import type { RootChain } from './collection-roots.js';
import type { BruVar, BruVarSets, SandboxAssertion, YamlRequest, YamlVar, YamlVars } from './types.js';
import { VariableScope, type DataRow } from './variable-scope.js';
import type { WrittenLayers } from './variable-store.js';

/**
 * Every authored variable in scope for one request, weakest first:
 * collection < environment < folder < request < data row, plus `process.env`,
 * which has a namespace of its own. The runtime store goes over all of them in
 * `prepareVariables`. Bruno's order, with one difference: it puts the data row
 * above the runtime store, while here `bru.setVar` always wins.
 *
 * `environment` holds the environment file with the run's `variables` over it,
 * so a folder variable beats a run variable of the same name. That is upstream's
 * rule too: `--env-var` writes into the environment.
 *
 * Values are RAW text, not the JS expressions `vars:post-response` holds, and a
 * reference to another variable is left standing here. `prepareVariables`
 * expands it once every layer is known, so `p-{{user}}` gets the `user` that
 * wins for this request. Expanding it here would freeze whichever `user` was in
 * scope at that point, and one URL could then carry two different ones.
 *
 * Two things are settled here because later is too late:
 *
 * - A folder or request variable naming ITSELF, `host: {{host}}/v2`, means the
 *   layer below, which is gone once this layer replaces it.
 * - A generator such as `{{$guid}}` in a collection, folder or request variable
 *   runs once, so the request and its scripts see one value however many times
 *   the variables are prepared.
 *
 * The environment and the data row are taken as they are, so neither holds for
 * a value written there: it behaves as it does under `bru run`.
 *
 * The row is part of `environment` already, for a script asking `getEnvVar`. It
 * goes in again here because the layers in between would otherwise bury it, and
 * iterations that all send one folder default are the same request repeated.
 */
export function scopeVariables(
  environment: Map<string, string>,
  request: YamlRequest,
  roots?: RootChain,
  row: DataRow = {},
): VariableScope {
  return variableLayers(environment, request, roots, row)();
}

/**
 * The same, for a request whose scripts can write into the environment and the
 * collection's variables: call the result again after a script to get the layers
 * with what it wrote. The generators run here, once, whatever the number of calls.
 */
export function variableLayers(
  environment: Map<string, string>,
  request: YamlRequest,
  roots?: RootChain,
  row: DataRow = {},
): (written?: WrittenLayers) => VariableScope {
  const settle = (vars: YamlVar[] = []): YamlVar[] => vars
    .filter(({ disabled }) => disabled !== true)
    .map((entry) => ({ ...entry, value: expandDynamicVariables(entry.value) }));
  const collection = settle(roots?.collectionVars);
  const folder = settle(roots?.folderVars);
  const own = settle(request.vars?.preRequest);
  return (written) => layerVariables({ collection, environment, folder, request: own, row, roots, written });
}

function layerVariables({ collection, environment, folder, request, row, roots, written }: {
  collection: YamlVar[];
  environment: Map<string, string>;
  folder: YamlVar[];
  request: YamlVar[];
  row: DataRow;
  roots?: RootChain;
  written?: WrittenLayers;
}): VariableScope {
  const scope = new VariableScope();
  const layer = (own: Map<string, string>, vars: YamlVar[]): void => {
    for (const { name, value } of vars) {
      const settled = withValueBelow(scope, name, value);
      scope.set(name, settled);
      own.set(name, settled);
    }
  };

  layer(scope.layers.collection, collection);
  for (const [name, value] of written?.collection ?? []) {
    if (value === null) scope.delete(name);
    else scope.setVerbatim(name, value);
  }
  for (const [name, value] of environment) {
    if (!written?.environment.has(name)) scope.set(name, value);
  }
  for (const [name, value] of written?.environment ?? []) {
    if (value !== null) scope.setVerbatim(name, value);
  }
  layer(scope.layers.folder, folder);
  layer(scope.layers.request, request);
  for (const [name, value] of Object.entries(row)) {
    if (typeof value === 'string') scope.set(name, value);
    else scope.setNested(name, value);
  }
  for (const [name, value] of Object.entries(roots?.dotEnv ?? {})) {
    scope.set(`process.env.${name}`, value);
  }
  return scope;
}

/**
 * `host: {{host}}/v2`, with the value the layer below gives to `host`.
 *
 * One a script wrote cannot be pasted in, since what surrounds it is a template and
 * would be expanded with it. It is kept under a name of its own instead, which no
 * file can write, and the placeholder points there.
 */
function withValueBelow(scope: VariableScope, name: string, value: string): string {
  const below = scope.get(name);
  if (below === undefined || !value.includes(`{{${name}}}`)) return value;
  if (!scope.isVerbatim(name)) return value.replaceAll(`{{${name}}}`, () => below);
  const kept = `${name}\0below`;
  scope.setVerbatim(kept, below);
  return value.replaceAll(`{{${name}}}`, () => `{{${kept}}}`);
}

/**
 * The post-response variables to evaluate for one request: every root's, then
 * its own. Values are JS expressions, evaluated in the sandbox.
 *
 * One entry per name, the nearest definition winning, because upstream collects
 * them in a Map: a folder overriding a collection's expression must also stop
 * the collection's from being evaluated, since it may throw on this response.
 */
export function postResponseVarsInScope(
  request: YamlRequest,
  roots?: RootChain,
): { name: string; value: string }[] {
  const byName = new Map<string, string>();
  for (const entry of [...(roots?.postResponseVars ?? []), ...(request.vars?.postResponse ?? [])]) {
    if (entry.disabled !== true) byName.set(entry.name, entry.value);
  }
  return Array.from(byName, ([name, value]) => ({ name, value }));
}

/**
 * The assertions to evaluate for one request, each with the values its placeholders stand for.
 *
 * One the author switched off is dropped here rather than carried with a flag, so
 * nothing downstream can evaluate or report it.
 */
export function assertionsInScope(
  request: YamlRequest,
  prepared: Map<string, string>,
): SandboxAssertion[] {
  return (request.assert ?? [])
    .filter((assertion) => assertion.disabled !== true)
    .map(({ name, value }) => ({
      name,
      value,
      placeholders: Object.fromEntries(
        Array.from(value.matchAll(/\{\{([^}]+)\}\}/g), ([, path]) => [path!, prepared.get(path!)]),
      ),
    }));
}

/**
 * Convert parsed `.bru` vars into the shape the executor applies.
 *
 * Inverts the enabled/disabled polarity and renames req/res to
 * preRequest/postResponse. Returns undefined when there is nothing to carry, so
 * a request without vars produces a byte-identical YamlRequest to before.
 */
export function bruVarSetsToYamlVars(
  varSets: BruVarSets | undefined,
): YamlVars | undefined {
  if (!varSets) {
    return undefined;
  }
  const convert = (entries: BruVar[]): YamlVar[] =>
    entries.map((entry) => ({
      name: entry.name,
      value: entry.value,
      ...(entry.enabled === false ? { disabled: true } : {}),
      ...(entry.local === true ? { local: true } : {}),
    }));
  const vars: YamlVars = {};
  if (varSets.req && varSets.req.length > 0) vars.preRequest = convert(varSets.req);
  if (varSets.res && varSets.res.length > 0) vars.postResponse = convert(varSets.res);
  return vars.preRequest || vars.postResponse ? vars : undefined;
}
