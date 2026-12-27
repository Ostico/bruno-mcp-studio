/**
 * The pre-request phase of an HTTP request: run the script, rebuild the request
 * from what it wrote, get the oauth2 token with it, and apply what it changed.
 *
 * Its counterpart for gRPC and WebSocket is `transport-pre-request.ts`, which
 * has no built request to rebuild.
 */
import { mergePreRequest, ownPreRequestScript } from './script-merge.js';
import { transportHeaders } from './header-changes.js';
import { applyAuth } from './auth-apply.js';
import type { TokenOutcome } from './auth-oauth2.js';
import { findUnresolvedPlaceholders, substitute } from './env-loader.js';
import { buildFetchOptions } from './fetch-options.js';
import { resolveTimeout } from './request-limits.js';
import {
  currentVariables,
  describeRequest,
  recordScript,
  scriptOptions,
  type ScriptSurroundings,
} from './script-scope.js';
import type { ScriptRunner } from './sandbox-host.js';
import type { HeaderChanges, MockRequestData } from './types.js';

type BuiltRequest = Awaited<ReturnType<typeof buildFetchOptions>>;

export interface HttpPreRequestInput extends ScriptSurroundings {
  scriptRunner: ScriptRunner;
  /** The variables to build the request with. */
  prepared: Map<string, string>;
  collectionRoot?: string;
  /** Asks for the oauth2 token, given the variables, the header changes of the script and the headers it was shown. */
  token: (
    vars: Map<string, string>, changes?: HeaderChanges, shown?: Record<string, string>,
  ) => Promise<TokenOutcome & { changes: HeaderChanges }>;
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

/** The warnings of a result, each once, left out when there are none. */
function withWarnings(...warnings: Array<string | undefined>): Pick<BuiltRequest, 'warnings'> {
  const given = [...new Set(warnings.filter((warning) => warning !== undefined))];
  return given.length > 0 ? { warnings: given } : {};
}

export async function runHttpPreRequest(input: HttpPreRequestInput): Promise<HttpPreRequestResult> {
  const { yaml, rootChain, scriptRunner } = input;
  let { prepared } = input;
  const build = (token?: string): Promise<BuiltRequest> =>
    buildFetchOptions(yaml, prepared, input.collectionRoot, rootChain, token);

  const preScript = mergePreRequest(rootChain?.scripts ?? [], ownPreRequestScript(yaml));
  if (!preScript) {
    const { token, error, warning } = await input.token(prepared);
    if (error !== undefined) {
      return {
        url: substitute(yaml.http?.url ?? '', prepared),
        options: { method: yaml.http?.method },
        prepared,
        refused: error,
        ...withWarnings(...(rootChain?.unapplied ?? [])),
      };
    }
    const request = await build(token);
    return { ...request, prepared, ...withWarnings(...(request.warnings ?? []), warning) };
  }

  let request = await build();
  const shown = describeHttpRequest(input, request, prepared, resolveTimeout(yaml.settings?.timeout).timeoutMs);
  const result = await scriptRunner.runPreRequestScript(
    preScript,
    shown,
    scriptOptions(input, prepared),
  );

  // Recorded FIRST, so the values are visible both to later requests and, via the
  // rebuild below, to THIS request's own {{placeholders}}.
  if (recordScript(input, result)) {
    // The request was built BEFORE this script ran, so a `bru.setVar('x', …)`
    // here could not fill its own `{{x}}`. Building it again from the ORIGINAL
    // templates is still a SINGLE pass over them (never a second expansion over
    // already-substituted output), so the template-injection mitigation is
    // unchanged, and it re-derives auth, warnings and the credential names from
    // the new variables rather than leaving them computed from the stale set.
    prepared = currentVariables(input);
    request = await build();
  }

  const { mutations } = result;
  // A request that will not be sent asks for no token.
  const oauth = result.error !== undefined || input.flow.skip
    ? { changes: mutations }
    : await input.token(prepared, mutations, shown.headers);
  // Put on the request as it is, not with one more build: a `{{$guid}}` in the body
  // would come out different from the one that the script read, and may have signed.
  const credential = placeToken(input, prepared, oauth.token);

  // The script's own changes go on LAST, so they win over template and variable
  // values whether or not the request was rebuilt.
  const { options } = request;
  // Upper case, as it goes out under Bruno; fetch leaves a lower-case `patch` as it is.
  if (mutations.method) options.method = mutations.method.toUpperCase();
  options.headers = transportHeaders(options.headers as Record<string, string>, credential.headers, oauth.changes);
  if (mutations.body !== undefined) {
    options.body = typeof mutations.body === 'string' ? mutations.body : JSON.stringify(mutations.body);
  }
  const refused = oauth.error ?? credential.refused ?? request.refused;
  return {
    ...request,
    // A refusal keeps only the notes on the collection: the others are about a request that is sent.
    ...(oauth.error !== undefined
      ? { warnings: rootChain?.unapplied }
      : withWarnings(...(request.warnings ?? []), ...credential.warnings, oauth.warning)),
    authHeaderNames: [...(request.authHeaderNames ?? []), ...credential.names],
    ...(refused !== undefined ? { refused } : {}),
    prepared,
    url: mutations.url || request.url,
    timeout: mutations.timeout,
    maxRedirects: mutations.maxRedirects,
    error: result.error,
  };
}

/** The header that holds an oauth2 token, and what is to be said about it. */
function placeToken(
  { yaml, rootChain }: ScriptSurroundings,
  vars: Map<string, string>,
  token: string | undefined,
): { headers: Record<string, string>; names: string[]; warnings: string[]; refused?: string } {
  const headers: Record<string, string> = {};
  const names: string[] = [];
  const warnings: string[] = [];
  if (token === undefined) return { headers, names, warnings };

  const unresolved = new Set<string>();
  const outcome = applyAuth(yaml.http?.auth, headers, (template) => {
    for (const name of findUnresolvedPlaceholders(template, vars)) unresolved.add(name);
    return substitute(template, vars);
  }, warnings, names, rootChain?.auth, token);
  warnings.push(...[...unresolved].map((name) => `unresolved variable: {{${name}}}`));
  return { headers, names, warnings, ...(outcome.outcome === 'refused' ? { refused: outcome.reason } : {}) };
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
