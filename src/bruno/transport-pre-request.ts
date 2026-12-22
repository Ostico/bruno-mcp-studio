/**
 * The pre-request phase for a request that reaches the wire through a transport
 * of its own rather than through fetch.
 *
 * gRPC and WebSocket requests are executed by a branch that returns before the
 * HTTP path's pre-request block is reached, so for both of them a pre-request
 * script simply did not run: `bru.setVar` wrote nothing, `req.setUrl` changed
 * nothing, and a script that threw did not stop the request. Post-response and
 * test scripts always did run, which is why this stayed invisible — the phase
 * that was missing is the one whose whole job is to happen *before*
 * substitution.
 *
 * What a script can and cannot reach here is decided once, in this module,
 * rather than twice in the two transport branches:
 *
 * - `bru.setVar` is honoured, and the transport's variables are re-derived from
 *   the store afterwards so the value reaches this request's own
 *   `{{placeholders}}` — the same re-substitution the HTTP path performs.
 * - `req.setUrl` replaces the transport's target.
 * - `req.setTimeout` is a gRPC call's deadline. A WebSocket session is bounded by
 *   the run instead, so there it is reported as not applied.
 * - `req.setHeader` and its siblings write the transport's own header surface: a WebSocket's
 *   handshake headers, or a gRPC call's metadata. Metadata is not a second-class
 *   analogue here — `grpc-transport` already merges auth-produced HTTP headers
 *   into the metadata it sends, and grpc-js puts metadata on the wire as HTTP/2
 *   headers.
 * - `req.setMethod` and `req.setMaxRedirects` have nothing to act on, and say so
 *   in a warning.
 * - `req.setBody` is NOT honoured either, with a warning too. Neither transport
 *   sends "a body": a WebSocket session sends a list of messages and a unary
 *   gRPC call sends one typed message, so there is no single value a body could
 *   replace. Guessing one would send bytes the file never authored.
 */
import type { HeaderChanges, MockRequestData } from './types.js';
import type { ScriptRunner } from './sandbox-host.js';
import { mergePreRequest, ownPreRequestScript } from './script-merge.js';
import { describeRequest, scriptOptions, type ScriptSurroundings } from './script-scope.js';
import { transportHeaders } from './header-changes.js';

/** How the transport is named in results, and what `req.getMethod()` reports. */
export type TransportLabel = 'GRPC' | 'WS';

export interface TransportPreRequestInput extends ScriptSurroundings {
  scriptRunner: ScriptRunner;
  /** The effective variables the transport substitutes with. */
  vars: Map<string, string>;
  label: TransportLabel;
  /**
   * The URL and the transport's own header surface, substituted with the given
   * values: a WebSocket's authored handshake headers, or a gRPC call's metadata.
   * Asked twice when a script writes a variable: what the script reads, and what
   * is sent.
   *
   * Credentials the transport computes for itself are absent: auth is applied
   * inside the transport, after this phase, so a script reads what the file
   * authored rather than what will finally be sent.
   */
  target: (values: Map<string, string>) => { url: string; headers: Record<string, string> };
  /** A gRPC call's deadline in milliseconds. A WebSocket session has none of its own. */
  timeoutMs?: number;
}

export interface TransportPreRequestResult {
  /** The variables to execute with — re-derived if the script wrote any. */
  vars: Map<string, string>;
  /** From `req.setUrl`. Absent when the script did not call it. */
  urlOverride?: string;
  /** Applied over the transport's own header surface. */
  headerChanges?: HeaderChanges;
  /** From `req.setTimeout`, on a gRPC request. */
  timeout?: number;
  /** The request with the script's changes, for the scripts after it to read as `req`. */
  request: MockRequestData;
  warnings: string[];
  /** The script threw. The caller must not enter the transport. */
  error?: string;
}

/**
 * Run the merged pre-request script for a transport request.
 *
 * Returns the variables to execute with even when there is no script, so the
 * caller has one value to pass on either way.
 */
export async function runTransportPreRequest(
  input: TransportPreRequestInput,
): Promise<TransportPreRequestResult> {
  const { yaml, rootChain, scriptRunner, variableStore, baseVars, vars, label } = input;

  const describe = (values: Map<string, string>): MockRequestData => ({
    ...describeRequest(yaml, rootChain, values),
    ...input.target(values),
    method: label,
    // Not the message list: `req.getBody()` is a single value, and handing it one
    // of several messages would make a script that read it and wrote it back
    // silently drop the rest.
    body: null,
    timeout: input.timeoutMs,
  });
  const request = describe(vars);

  const preScript = mergePreRequest(rootChain?.scripts ?? [], ownPreRequestScript(yaml));
  // Said here because both transports pass through, script or not: neither
  // reads the root chain's own notes, so a root that was skipped went unreported.
  const warnings = [...(rootChain?.unapplied ?? [])];
  if (!preScript) return { vars, warnings, request };

  const { variables, mutations, error } = await scriptRunner.runPreRequestScript(
    preScript,
    request,
    scriptOptions(input, vars),
  );

  // Into the store first, so the value is visible both to later requests and,
  // via the re-derivation below, to this request's own placeholders.
  if (variableStore) {
    for (const [name, value] of Object.entries(variables)) {
      variableStore.set(name, value as string | number | boolean | null);
    }
  }

  // Substitution happens inside the transport, after this returns, so handing
  // back the merged set is the whole of the re-substitution: there is no built
  // request to rebuild.
  const executionVars = variableStore && Object.keys(variables).length > 0
    ? variableStore.merge(baseVars)
    : vars;

  // Described again with the values it is sent with, the script's own included.
  const sent = describe(executionVars);
  const { url: urlOverride, method, body, timeout, maxRedirects, ...headerChanges } = mutations;
  if (body !== undefined) {
    warnings.push(
      `A pre-request script called req.setBody() on a ${label} request, which sends no single `
        + 'body: a WebSocket session sends a list of messages and a unary gRPC call sends one '
        + 'typed message. The value was not applied — edit the request\'s messages instead.',
    );
  }
  const unused = [
    ...(method !== undefined ? ['req.setMethod()'] : []),
    ...(maxRedirects !== undefined ? ['req.setMaxRedirects()'] : []),
    ...(timeout !== undefined && label === 'WS' ? ['req.setTimeout()'] : []),
  ];
  if (unused.length > 0) {
    warnings.push(`A pre-request script called ${unused.join(', ')}, which a ${label} request has no use for`);
  }

  return {
    vars: executionVars,
    ...(urlOverride !== undefined ? { urlOverride } : {}),
    headerChanges,
    ...(label === 'GRPC' ? { timeout } : {}),
    request: {
      ...sent,
      url: urlOverride ?? sent.url,
      headers: transportHeaders(sent.headers, {}, headerChanges),
    },
    warnings,
    ...(error !== undefined ? { error } : {}),
  };
}
