/**
 * The pre-request phase of an HTTP request: run the script, then rebuild the
 * request from what it wrote and apply what it changed.
 *
 * Its counterpart for gRPC and WebSocket is `transport-pre-request.ts`, which
 * has no built request to rebuild.
 */
import { mergePreRequest, ownPreRequestScript } from './script-merge.js';
import { applyHeaderChanges } from './header-changes.js';
import { buildFetchOptions } from './fetch-options.js';
import { resolveTimeout } from './request-limits.js';
import { describeRequest, scriptOptions, type ScriptSurroundings } from './script-scope.js';
import type { ScriptRunner } from './sandbox-host.js';
import type { MockRequestData } from './types.js';

type BuiltRequest = Awaited<ReturnType<typeof buildFetchOptions>>;

export interface HttpPreRequestInput extends ScriptSurroundings {
  scriptRunner: ScriptRunner;
  /** The request as built from the templates, which the script sees and may change. */
  built: BuiltRequest;
  /** The variables it was built with. */
  prepared: Map<string, string>;
  collectionRoot?: string;
  oauth2Token?: string;
}

export interface HttpPreRequestResult extends BuiltRequest {
  /** The variables the request was built with in the end, the script's own included. */
  prepared: Map<string, string>;
  /** From `req.setTimeout` and `req.setMaxRedirects`. */
  timeout?: number;
  maxRedirects?: number;
  /** The script threw. The request must not be sent. */
  error?: string;
}

export async function runHttpPreRequest(input: HttpPreRequestInput): Promise<HttpPreRequestResult> {
  const { yaml, rootChain, scriptRunner, variableStore, baseVars } = input;
  let { built: request, prepared } = input;
  const preScript = mergePreRequest(rootChain?.scripts ?? [], ownPreRequestScript(yaml));
  if (!preScript) return { ...request, prepared };

  const result = await scriptRunner.runPreRequestScript(
    preScript,
    describeHttpRequest(input, request, prepared, resolveTimeout(yaml.settings?.timeout).timeoutMs),
    scriptOptions(input, prepared),
  );

  if (variableStore && Object.keys(result.variables).length > 0) {
    // Into the store FIRST, so the values are visible both to later requests and,
    // via the rebuild below, to THIS request's own {{placeholders}}.
    for (const [name, value] of Object.entries(result.variables)) {
      variableStore.set(name, value as string | number | boolean | null);
    }
    // The request was built BEFORE this script ran, so a `bru.setVar('x', …)`
    // here could not fill its own `{{x}}`. Building it again from the ORIGINAL
    // templates is still a SINGLE pass over them (never a second expansion over
    // already-substituted output), so the template-injection mitigation is
    // unchanged, and it re-derives auth, warnings and the credential names from
    // the new variables rather than leaving them computed from the stale set.
    //
    // The oauth2 token goes in again: it was fetched before this script ran and
    // is not part of any template, so a rebuild that omits it rebuilds the
    // request as nobody. That failure is silent, since the request still goes
    // out, and against an endpoint permitting anonymous access it passes.
    prepared = variableStore.merge(baseVars);
    request = await buildFetchOptions(
      yaml,
      prepared,
      input.collectionRoot,
      rootChain,
      input.oauth2Token,
    );
  }

  // The script's own changes go on LAST, so they win over template and variable
  // values whether or not the request was rebuilt.
  const { mutations } = result;
  const { options } = request;
  // Upper case, as it goes out under Bruno; fetch leaves a lower-case `patch` as it is.
  if (mutations.method) options.method = mutations.method.toUpperCase();
  applyHeaderChanges(options.headers as Record<string, string>, mutations);
  if (mutations.body !== undefined) {
    options.body = typeof mutations.body === 'string' ? mutations.body : JSON.stringify(mutations.body);
  }
  return {
    ...request,
    prepared,
    url: mutations.url || request.url,
    timeout: mutations.timeout,
    maxRedirects: mutations.maxRedirects,
    error: result.error,
  };
}

/** The request as `req` shows it. */
export function describeHttpRequest(
  { yaml, rootChain }: Pick<ScriptSurroundings, 'yaml' | 'rootChain'>,
  { url, options }: Pick<BuiltRequest, 'url' | 'options'>,
  prepared: Map<string, string>,
  timeout: number,
): MockRequestData {
  return {
    ...describeRequest(yaml, rootChain, prepared),
    url,
    method: options.method as string,
    headers: { ...(options.headers as Record<string, string>) },
    body: options.body ?? null,
    timeout,
  };
}
