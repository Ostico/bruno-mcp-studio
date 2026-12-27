/**
 * OAuth 2.0 token acquisition for the grants a headless server can actually do.
 *
 * `client_credentials` and `password` are machine-to-machine: everything the
 * token endpoint needs is already in the request file, so this can fetch a
 * token and put it on the request without anyone present.
 *
 * `authorization_code` and `implicit` are NOT implemented, and not because of
 * effort. Both are defined around redirecting a human's browser to the
 * provider, having them approve, and catching the redirect back. An MCP server
 * has no browser and no redirect target. Bruno's GUI does this by opening a
 * window; there is no equivalent here, and faking one would mean inventing a
 * flow upstream does not have. Those two keep reporting that they were not
 * applied, which is the honest answer rather than a silent 401.
 *
 * SSRF: the token endpoint is an outbound request to a URL out of the
 * collection, exactly like the request itself, so it gets the same treatment:
 * the `validateUrl` gate, a connection held to the addresses that gate checked,
 * a deadline and a limit on the answer. A second DNS lookup or a redirect would
 * each reach an address nobody checked, `http://169.254.169.254/` included.
 */
import { createHash } from 'node:crypto';
import { checkedFetch } from './checked-fetch.js';
import { buildDispatcher, type DispatcherResult } from './fetch-dispatcher.js';
import { readBodyCapped } from './response-wrapper.js';
import { validateUrl } from './url-validator.js';
import { substitute } from './env-loader.js';
import { effectiveAuth } from './effective-auth.js';
import { readOAuth2, readTokenParameters, type TokenParameter } from './oauth2-config.js';
import type { HeaderChanges, YamlRequest } from './types.js';
import type { RootChain } from './collection-roots.js';

/** The oauth2 block as the internal model carries it. */
export interface OAuth2Config {
  grantType?: string;
  accessTokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  username?: string;
  password?: string;
  credentialsPlacement?: string;
  /** Which token of the answer to use: `access_token` unless the file says `id_token`. */
  tokenSource?: string;
  /** `written` is the name as the file has it, with its placeholders. */
  parameters?: (TokenParameter & { written: string })[];
}

export interface TokenOutcome {
  /** The token to send, when one was obtained. */
  token?: string;
  /** Why no token was obtained. The request is not sent without it. */
  error?: string;
  /** Why the request is sent without one all the same. */
  warning?: string;
}

/** Bruno's file format has no timeout for the token request, so this is fixed. */
const TOKEN_TIMEOUT_MS = 30_000;

/** Far above any real token answer, which is a few kilobytes. */
const MAX_TOKEN_RESPONSE_BYTES = 1024 * 1024;

/** Why a token request without an address is refused. */
export const NO_TOKEN_URL = 'oauth2 has no access token URL, so no token could be fetched';

const NOT_FETCHED = 'the oauth2 token was not fetched because the auth has autoFetchToken: false, and no earlier '
  + 'request of the group fetched it; the request was sent without it';

/** Grants that can complete without a human at a browser. */
const AUTOMATABLE = new Set(['client_credentials', 'password']);

export function isAutomatableGrant(grantType: string | undefined): boolean {
  return AUTOMATABLE.has(grantType ?? '');
}

/** Bruno sends the client in the body unless the file names the Basic header. */
function clientInHeader({ credentialsPlacement }: OAuth2Config): boolean {
  return credentialsPlacement === 'basic_auth_header';
}

/** The field of the answer that holds the token. */
function tokenField({ tokenSource }: OAuth2Config): 'id_token' | 'access_token' {
  return tokenSource === 'id_token' ? 'id_token' : 'access_token';
}

/**
 * A key identifying "the same token" within one group.
 *
 * Two requests naming the same endpoint, client and scope share a token rather
 * than each fetching their own: a provider that rate-limits token issuance is
 * ordinary, and a group of forty requests should not look like forty logins.
 * Distinct scopes stay distinct, because a token issued for one is not valid
 * for the other.
 *
 * THE SECRET IS PART OF THE IDENTITY, AND IT IS HASHED
 *
 * `clientSecret` and `password` are in the key because two callers presenting
 * different secrets are not the same principal, whatever else about them
 * matches. Leaving them out collided the two cases that matter: a
 * `client_credentials` pair sharing one `clientId`, and a `password` grant
 * checking a rotated password for one `username`. The second caller was handed
 * the first one's token, never contacted the provider at all, and passed its
 * assertions on a credential it had never sent — in the rotation case, one that
 * had just been revoked. No warning, and nothing in the provider's audit log.
 *
 * Hashed rather than keyed raw: a Map key is legible in a heap dump, and a
 * token cache is not somewhere a password should be readable.
 */
function cacheKey(config: OAuth2Config): string {
  // `written` is for an error message: two spellings of one name ask for the same token.
  // So do two spellings of a header name that differ only in letter case.
  const parameters = config.parameters?.map(
    ({ name, value, sendIn }) => [sendIn === 'header' ? name.toLowerCase() : name, value, sendIn],
  );
  const secret = createHash('sha256')
    .update([config.clientSecret ?? '', config.password ?? '', JSON.stringify(parameters)].join('\0'))
    .digest('hex');

  return [
    config.grantType,
    config.accessTokenUrl,
    config.clientId,
    config.scope,
    config.username,
    // As they are sent: a field left out and its default written out ask for the same token.
    clientInHeader(config),
    tokenField(config),
    secret,
  // Written as an escape, not as a literal NUL byte. The byte itself was in the
  // source until now, which made git classify the whole file as binary: every
  // diff of it read "Bin 9588 -> 9945 bytes" and no change to it could be
  // reviewed. Same separator, same key, same behaviour.
  ].join('\0');
}

/**
 * Per-group token cache; a group holds one, and nothing outlives the group.
 *
 * Per group, not per run. A bearer token is credential-shaped state exactly
 * like the variable store and the cookie jar it sits beside, so it has to share
 * their lifetime. A run-wide cache handed alice's token to bob, which is the
 * one thing groups exist to prevent.
 */
export type TokenCache = Map<string, Promise<TokenOutcome>>;

export function createTokenCache(): TokenCache {
  return new Map();
}

function parametersIn(part: TokenParameter['sendIn'], config: OAuth2Config): NonNullable<OAuth2Config['parameters']> {
  return (config.parameters ?? []).filter(({ sendIn }) => sendIn === part);
}

function formBody(config: OAuth2Config, useHeaderForClient: boolean): URLSearchParams {
  const body = new URLSearchParams();
  body.set('grant_type', config.grantType!);
  if (config.scope) {
    body.set('scope', config.scope);
  }
  if (config.grantType === 'password') {
    body.set('username', config.username ?? '');
    body.set('password', config.password ?? '');
  }
  if (!useHeaderForClient) {
    if (config.clientId) body.set('client_id', config.clientId);
    if (config.clientSecret) body.set('client_secret', config.clientSecret);
  }
  for (const { name, value } of parametersIn('body', config)) body.set(name, value);
  return body;
}

/** The parameter that no header can hold, named as the file writes it: a variable in the name can hold a credential. */
function unsendableParameter(config: OAuth2Config): string | undefined {
  return parametersIn('header', config).find(({ name, value }) => {
    try {
      new Headers([[name, value]]);
      return false;
    } catch {
      return true;
    }
  })?.written;
}

/**
 * Fetch an access token, or explain why not.
 *
 * Never throws: a token endpoint that is down, refuses, or answers with
 * something that is not JSON is a warning on the request, not a crash of the
 * run. The request still goes out without the header, and the 401 that follows
 * is accompanied by the reason.
 */
export async function fetchAccessToken(
  config: OAuth2Config,
  fetchFn: typeof fetch,
  cache: TokenCache,
): Promise<TokenOutcome> {
  // Before the cache, which would answer with the name that another request has for it.
  const unsendable = unsendableParameter(config);
  if (unsendable !== undefined) {
    return { error: `oauth2 token request failed: the additional parameter "${unsendable}" cannot be sent as a header` };
  }
  const key = cacheKey(config);
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }

  const pending = requestToken(config, fetchFn);
  cache.set(key, pending);
  return pending;
}

/**
 * Get a token for a request, if its auth is an oauth2 grant that can be run.
 *
 * Resolves `inherit` against the root chain first, so a collection-level oauth2
 * block covers the requests under it the way every other inherited mode does.
 * `{{placeholders}}` are substituted in the config, because a client secret
 * belongs in an environment or an injected variable rather than in the file.
 *
 * Returns nothing at all for any other auth mode, which is the common case and
 * must not cost a request anything.
 */
export async function resolveOAuth2(
  yaml: YamlRequest,
  rootChain: RootChain | undefined,
  vars: Map<string, string>,
  cache: TokenCache,
  fetchFn: typeof fetch = fetch,
): Promise<TokenOutcome> {
  const effective = effectiveAuth(yaml, rootChain);
  if (effective?.type !== 'oauth2') {
    return {};
  }

  const { autoFetchToken, ...raw } = readOAuth2(effective);
  if (!isAutomatableGrant(raw.grantType)) {
    // The unsupported-grant warning belongs with the other auth warnings, which
    // applyAuth already emits; saying it twice would double every report.
    return {};
  }

  const resolve = (value: string | undefined): string | undefined =>
    typeof value === 'string' ? substitute(value, vars) : undefined;

  const config: OAuth2Config = {
    grantType: raw.grantType,
    accessTokenUrl: resolve(raw.accessTokenUrl),
    clientId: resolve(raw.clientId),
    clientSecret: resolve(raw.clientSecret),
    scope: resolve(raw.scope),
    username: resolve(raw.username),
    password: resolve(raw.password),
    credentialsPlacement: raw.credentialsPlacement,
    tokenSource: raw.tokenSource,
    parameters: readTokenParameters(effective).map((parameter) => ({
      ...parameter,
      written: parameter.name,
      name: substitute(parameter.name, vars),
      value: substitute(parameter.value, vars),
    // As in Bruno: a variable can leave a parameter without a name, and then it is not sent.
    })).filter(({ name }) => name !== ''),
  };
  if (autoFetchToken === false && config.accessTokenUrl) {
    // The file asks for no token request, but a token that the group already has is still used.
    const known = await cache.get(cacheKey(config));
    return known?.token === undefined ? { warning: NOT_FETCHED } : known;
  }
  return fetchAccessToken(config, fetchFn, cache);
}

/**
 * The token of a request whose pre-request script has run, and the header changes of
 * that script to send with it.
 *
 * A script can bring its own `Authorization` header, for a provider that needs
 * something this server cannot do. That header is the one sent, so the request
 * does not depend on the token and goes out when there is none.
 *
 * A header that the script only copied is not its own: `setHeaders({ ...getHeaders() })`
 * gives back the value of the file, which the token replaces. Taken for a choice, it
 * would send the request as somebody else. `shown` holds the headers the script was given.
 */
export async function tokenAfterScript(
  yaml: YamlRequest,
  rootChain: RootChain | undefined,
  vars: Map<string, string>,
  cache: TokenCache,
  changes: HeaderChanges = {},
  shown: Record<string, string> = {},
): Promise<TokenOutcome & { changes: HeaderChanges }> {
  const { token, error, warning } = await resolveOAuth2(yaml, rootChain, vars, cache);
  // Another auth type, or no token to be fetched: nothing takes the place of a header.
  if (token === undefined && error === undefined) return { warning, changes };

  const isCredential = (name: string): boolean => name.toLowerCase() === 'authorization';
  const before = Object.entries(shown).filter(([name]) => isCredential(name)).map(([, value]) => value.trim());
  const given = Object.entries(changes.headers ?? {});
  const own = given.filter(([name, value]) => !isCredential(name) || !before.includes(value.trim()));
  const copied = own.length < given.length;
  // A header that is set again after it was taken off is there, so the token is too.
  const deletedHeaders = copied ? changes.deletedHeaders?.filter((name) => !isCredential(name)) : changes.deletedHeaders;
  const kept: HeaderChanges = { ...changes, headers: Object.fromEntries(own), deletedHeaders };

  if (own.some(([name]) => isCredential(name))) {
    return {
      changes: kept,
      ...(error !== undefined
        ? { warning: `${error}; the request was sent with the Authorization header that the pre-request script set` }
        : {}),
    };
  }
  // A script that takes the header off asks for no credential, but not for a failure to pass.
  return { error, changes: kept, ...(deletedHeaders?.some(isCredential) ? {} : { token }) };
}

async function requestToken(config: OAuth2Config, fetchFn: typeof fetch): Promise<TokenOutcome> {
  if (!config.accessTokenUrl) {
    return { error: NO_TOKEN_URL };
  }

  const check = await validateUrl(config.accessTokenUrl);
  if (!check.valid) {
    return { error: `oauth2 token endpoint blocked: ${check.reason}` };
  }

  // Bruno offers the client credentials in the body or as HTTP Basic; body is
  // its default and the one RFC 6749 calls out for clients without a registered
  // secret, so an unset value follows it.
  const useHeaderForClient = clientInHeader(config);
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  if (useHeaderForClient) {
    const pair = `${config.clientId ?? ''}:${config.clientSecret ?? ''}`;
    headers.Authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
  }

  for (const { name, value } of parametersIn('header', config)) {
    // One name in two spellings would be sent as one header with both values.
    const same = Object.keys(headers).find((known) => known.toLowerCase() === name.toLowerCase());
    if (same !== undefined) delete headers[same];
    headers[name] = value;
  }
  const inQuery = parametersIn('query', config);
  let url = config.accessTokenUrl;
  if (inQuery.length > 0) {
    const extended = new URL(url);
    for (const { name, value } of inQuery) extended.searchParams.append(name, value);
    url = extended.toString();
  }

  let response: Response;
  let answer: { text: string; truncated: boolean };
  let pinned: DispatcherResult | undefined;
  try {
    pinned = await buildDispatcher({}, new URL(config.accessTokenUrl).hostname, check.addresses);
    response = await checkedFetch(pinned?.fetch ?? fetchFn)(url, {
      method: 'POST',
      headers,
      body: formBody(config, useHeaderForClient).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      ...(pinned ? { dispatcher: pinned.dispatcher } : {}),
    } as RequestInit);
    if (response.status >= 300 && response.status < 400) {
      // Nothing else ends it when no dispatcher was built for the request.
      await response.body?.cancel().catch(() => {});
      return {
        error:
          `oauth2 token endpoint answered with a redirect (${response.status}), which is not followed because ` +
          'the client credentials would go with it; set the access token URL to the final address',
      };
    }
    answer = await readBodyCapped(response, MAX_TOKEN_RESPONSE_BYTES);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'TimeoutError') {
      return {
        error:
          `oauth2 token endpoint gave no complete answer within ${TOKEN_TIMEOUT_MS}ms; ` +
          'this limit is fixed, and settings.timeout does not change it',
      };
    }
    const reason = error instanceof Error ? error.message : String(error);
    return { error: `oauth2 token request failed: ${reason}` };
  } finally {
    await pinned?.close();
  }
  if (answer.truncated) {
    return { error: `oauth2 token endpoint answered with more than ${MAX_TOKEN_RESPONSE_BYTES} bytes` };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(answer.text);
  } catch {
    return {
      error: `oauth2 token endpoint returned ${response.status} with a body that is not JSON`,
    };
  }

  const source = tokenField(config);
  const token = (payload as Partial<Record<typeof source, unknown>> | null)?.[source];
  // A header cannot begin or end with a space or a line break, and an endpoint can add one to its token.
  const bare = typeof token === 'string' ? token.trim() : '';
  if (bare === '') {
    // The error field is the provider's own words about what is wrong with the
    // credentials, and is worth more than a status code alone.
    const described = (payload as { error?: unknown } | null)?.error;
    const detail = typeof described === 'string' ? `: ${described}` : '';
    return { error: `oauth2 token endpoint returned ${response.status} and no ${source}${detail}` };
  }

  return { token: bare };
}
