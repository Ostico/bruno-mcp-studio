import { types } from 'node:util';
import vm from 'node:vm';

/**
 * Evaluate an expression that serialises something inside the sandbox, and parse
 * the text it gives back.
 *
 * Throws unless the answer is a string. The serialiser is a sandbox global a
 * script can replace, and `JSON.parse` calls `toString` on an object: that would
 * run script code on the host stack, after `runInContext` returned and with no
 * timeout left to stop it.
 *
 * `displayErrors` is off for the same reason. With it on, Node reads `stack` of
 * whatever was thrown, on the host stack, to add the failing line to it.
 */
export function readSandboxJson(context: vm.Context, expression: string, timeout: number): unknown {
  const json: unknown = vm.runInContext(expression, context, { timeout, displayErrors: false });
  if (typeof json !== 'string') throw new TypeError('the sandbox returned no JSON text');
  return JSON.parse(json);
}

/**
 * Read one part of what a script did, or record in `lost` that it could not be
 * read and why.
 *
 * The thrown value can be the script's own object, and a getter on it would run
 * on the host stack with no timeout left to stop it. So nothing here reads a
 * property of it; `isInterrupt` looks at a descriptor instead.
 */
export function readOrReportLost(
  context: vm.Context,
  expression: string,
  timeout: number,
  part: string,
  lost: string[],
): unknown {
  try {
    return readSandboxJson(context, expression, timeout);
  } catch (error: unknown) {
    lost.push(
      isInterrupt(error)
        ? `${part} (reading them took longer than ${timeout}ms)`
        : `${part} (they could not be serialised; a circular object or a BigInt does that)`,
    );
    return undefined;
  }
}

/**
 * Whether Node stopped the read because its timeout ran out.
 *
 * `isNativeError` is false for a proxy, so no trap can run, and a descriptor is
 * read without calling a getter.
 */
export function isInterrupt(error: unknown): boolean {
  return types.isNativeError(error)
    && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
}

/** The sentence for the parts that were lost. */
export function describeLost(lost: string[]): string {
  return `Could not read back what the script did: ${lost.join('; ')}`;
}
