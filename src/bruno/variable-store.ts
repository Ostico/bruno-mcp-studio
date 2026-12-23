import { prepareVariables } from './variable-preparation.js';
import type { ScriptEffects } from './types.js';
import { asText } from './variable-scope.js';

/**
 * The environment and collection variables scripts wrote, by layer. A value is as
 * the script gave it, and `null` marks a variable a script removed.
 */
export interface WrittenLayers {
  environment: ReadonlyMap<string, unknown>;
  collection: ReadonlyMap<string, unknown>;
}

/**
 * Run-scoped variable store for cross-request variable propagation.
 *
 * Created once per executeCollection() call — variables set by
 * bru.setVar() in one request's after-response script are available
 * to subsequent requests via {{substitution}}.
 *
 * Not persisted between runs.
 */
export class VariableStore {
  private vars: Map<string, string> = new Map();
  private readonly layers = {
    environment: new Map<string, unknown>(),
    collection: new Map<string, unknown>(),
  };

  /**
   * What `bru.setEnvVar` and `bru.setCollectionVar` wrote. It lasts as long as this
   * store, one group's run, and never reaches a file.
   */
  get written(): WrittenLayers {
    return this.layers;
  }

  /** Keep everything a script wrote. Returns whether it wrote anything. */
  record({ variables, environment = {}, collection = {} }: ScriptEffects & {
    variables: Record<string, unknown>;
  }): boolean {
    for (const [name, value] of Object.entries(variables)) {
      this.set(name, value as string | number | boolean | null);
    }
    for (const [name, value] of Object.entries(environment)) this.layers.environment.set(name, value);
    for (const [name, value] of Object.entries(collection)) this.layers.collection.set(name, value);
    return [variables, environment, collection].some((layer) => Object.keys(layer).length > 0);
  }

  /** Every variable scripts set and did not remove, as text, the strongest layer winning. */
  allWritten(): Map<string, string> {
    const { collection, environment } = this.layers;
    const all = new Map<string, string>();
    for (const [name, value] of [...collection, ...environment]) {
      if (value !== null) all.set(name, asText(value));
    }
    for (const [name, value] of this.vars) all.set(name, value);
    return all;
  }

  set(name: string, value: string | number | boolean | null | undefined): void {
    // An undefined/null value means "unset": scripts routinely do
    // bru.setVar('token', res.body.token) where the field is absent. Coercing
    // via String() would store the literal "undefined"/"null" and ship it on
    // the wire through {{token}}. Delete the key so {{token}} follows the
    // normal unresolved path instead.
    if (value === undefined || value === null) {
      this.vars.delete(name);
      return;
    }
    this.vars.set(name, String(value));
  }

  get(name: string): string | undefined {
    return this.vars.get(name);
  }

  getAll(): Map<string, string> {
    return new Map(this.vars);
  }

  /**
   * Merge authored variables with the runtime ones, resolving both.
   * Runtime variables take precedence over authored variables.
   * Returns a new Map suitable for passing to substitute().
   *
   * The resolution rules — recursive expansion for authored values, one verbatim
   * pass for runtime ones — are prepareVariables', which explains why.
   */
  merge(envVars: Map<string, string>): Map<string, string> {
    return prepareVariables(envVars, this.vars);
  }

  clear(): void {
    this.vars.clear();
    this.layers.environment.clear();
    this.layers.collection.clear();
  }
}
