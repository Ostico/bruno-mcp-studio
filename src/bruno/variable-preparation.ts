import { interpolate } from '@usebruno/common';
import { substitute } from './env-loader.js';
import { expandDynamicVariables } from './dynamic-variables.js';
import { VariableScope } from './variable-scope.js';

/**
 * Resolve the variables a request is built from, by where their values came
 * from rather than by name alone.
 *
 * Bruno expands a placeholder recursively: a variable whose value is
 * `key={{apiKey}}` yields `key=s3cret`, because the value is scanned again
 * after it is inserted. This server used a single pass instead — deliberately,
 * as a template-injection mitigation — and that cost real parity: an
 * environment variable built out of other environment variables came out with
 * the inner placeholder still in it.
 *
 * The distinction that makes both possible is provenance, not syntax:
 *
 * - **Authored** values — environment, collection, folder and request vars —
 *   are written by whoever owns the collection, at the same trust level as its
 *   scripts. They get `interpolate`, Bruno's own function from
 *   `@usebruno/common`, so nesting behaves exactly as it does under `bru run`.
 *
 * - **Runtime** values — whatever `bru.setVar` and post-response variable
 *   capture put in the store — come from a response body, which the collection
 *   does not control. They are inserted verbatim, once, and never scanned
 *   again. A captured value reading `key={{apiKey}}` stays that text instead of
 *   reaching for a secret the response was never given.
 *
 * The order below is what keeps both true at once. Each authored value is first
 * expanded against the other authored values (recursively, upstream's
 * semantics), and only then are runtime values substituted into it in a single
 * pass. So an authored `Bearer {{token}}` picks up a captured token, while a
 * captured value carrying a placeholder is inserted as text and stops there.
 *
 * A runtime variable wins over an authored one of the same name, also inside
 * another authored value. Such a name is therefore withheld from the first pass:
 * folded in there, the authored value would already have replaced the
 * placeholder the runtime value belongs in.
 *
 * A runtime variable can also be named like a path, `user.name`, and then it wins
 * over the path into an authored `user`. It stands for itself in the first pass,
 * which finds an exact name before it walks a path, so its placeholder is still
 * there for the second.
 *
 * Any value of a JSON data row that is not text goes to `interpolate` as itself, and
 * is walked when a path into it is looked up. Its JSON text would be walked too, by
 * character: `{{tags[0]}}` of an empty list would come out as `[`.
 */
export function prepareVariables(
  authored: Map<string, string>,
  store: Map<string, string>,
): Map<string, string> {
  // A copy: paths are expanded when they are read, which can be after a script
  // has written to the store.
  const runtime = new VariableScope();
  // What a script wrote into the environment or the collection's variables has a
  // runtime value's origin, so it is inserted the same way, while its layer still
  // decides what covers it: only the winning value of each name is here.
  if (authored instanceof VariableScope) {
    for (const [name, value] of authored.verbatimValues) runtime.setVerbatim(name, value);
  }
  for (const [name, value] of store) runtime.setVerbatim(name, value);
  const authoredValues: Record<string, unknown> = Object.fromEntries(
    Array.from(authored).filter(([name]) => !runtime.has(name)),
  );
  const nested = authored instanceof VariableScope
    ? Array.from(authored.nestedValues).filter(([name]) => !runtime.has(name))
      .map(([name, value]) => [name, generateOnce(value)] as const)
    : [];
  Object.assign(authoredValues, Object.fromEntries(nested));
  for (const name of runtime.keys()) {
    if (/[.[]/.test(name)) authoredValues[name] = `{{${name}}}`;
  }

  // `interpolate` copies every variable on each call, so a value with nothing to
  // expand skips it.
  const expand = (value: string): string => substitute(
    value.includes('{{') ? interpolate(value, authoredValues) : value,
    runtime,
  );

  const prepared = new VariableScope(expand);
  for (const [name, value] of authored) {
    prepared.set(name, expand(value));
  }
  for (const [name, value] of nested) {
    prepared.setNested(name, value);
  }

  // After the authored pass, so a name in both tiers resolves to the runtime
  // value, and so that value is never itself expanded.
  for (const [name, value] of runtime.verbatimValues) {
    prepared.setVerbatim(name, value);
  }

  return prepared;
}

/**
 * Run the generators written inside a nested value, so that every path into it sees
 * one result. One reached through another variable runs at each read, as it does
 * upstream. Unlike upstream, those inside a list or a key run too: Bruno would send
 * the literal `{{$guid}}`.
 */
function generateOnce(value: unknown): unknown {
  const text = JSON.stringify(value);
  return text.includes('{{$') ? JSON.parse(expandDynamicVariables(text, true)) : value;
}
