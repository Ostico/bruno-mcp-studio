import vm from 'node:vm';

/**
 * Evaluate an expression that serialises something inside the sandbox, and parse
 * the text it gives back.
 *
 * Throws unless the answer is a string. The serialiser is a sandbox global a
 * script can replace, and `JSON.parse` calls `toString` on an object: that would
 * run script code on the host stack, after `runInContext` returned and with no
 * timeout left to stop it.
 */
export function readSandboxJson(context: vm.Context, expression: string, timeout: number): unknown {
  const json: unknown = vm.runInContext(expression, context, { timeout });
  if (typeof json !== 'string') throw new TypeError('the sandbox returned no JSON text');
  return JSON.parse(json);
}
