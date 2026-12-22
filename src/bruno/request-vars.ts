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

import { substitute } from './env-loader.js';
import type { RootChain } from './collection-roots.js';
import type { BruVar, BruVarSets, SandboxAssertion, YamlRequest, YamlVar, YamlVars } from './types.js';
import { VariableScope, type DataRow } from './variable-scope.js';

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
  const scope = new VariableScope();
  const layer = (vars: YamlVar[] = []): void => {
    for (const { name, value, disabled } of vars) {
      if (disabled === true) continue;
      const below = scope.get(name);
      scope.set(name, substitute(value, new Map(below === undefined ? [] : [[name, below]])));
    }
  };

  layer(roots?.collectionVars);
  for (const [name, value] of environment) scope.set(name, value);
  layer(roots?.folderVars);
  layer(request.vars?.preRequest);
  for (const [name, value] of Object.entries(row)) {
    if (typeof value === 'object') scope.setNested(name, value);
    else scope.set(name, value);
  }
  for (const [name, value] of Object.entries(roots?.dotEnv ?? {})) {
    scope.set(`process.env.${name}`, value);
  }
  return scope;
}

/**
 * The environment layer as `bru.getEnvVar` answers it: that layer's names only,
 * with the placeholders in each value resolved. A generator such as `{{$guid}}`
 * written in the environment runs again for each script, so it does not match
 * the value the request was sent with.
 *
 * `prepared` is already fully expanded, so one pass is enough, and it must be
 * only one: a captured response value in there is text, not a template.
 */
export function environmentForScripts(
  environment: Map<string, string>,
  prepared: Map<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Array.from(environment, ([name, value]) => [name, substitute(value, prepared)]),
  );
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
 * The assertions to evaluate for one request, each with the values its paths lead to.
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
    .map(({ name, value }) => {
      // `has` knows exact names only, and those cross to the sandbox by themselves.
      const paths = Array.from(value.matchAll(/\{\{([^}]+)\}\}/g), ([, path]) => path!)
        .filter((path) => !prepared.has(path))
        .flatMap((path) => {
          const found = prepared.get(path);
          return found === undefined ? [] : [[path, found] as const];
        });
      return { name, value, ...(paths.length > 0 ? { paths: Object.fromEntries(paths) } : {}) };
    });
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
