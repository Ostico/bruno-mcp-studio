import { loadEnvironment, substitute } from './env-loader.js';
import { resetUploadDirsCache } from './upload-path.js';
import { forkingScriptRunner, type ScriptRunner } from './sandbox-host.js';
import { wrapFetchResponse } from './response-wrapper.js';
import {
  applyHeaderCapture,
  collectResponseHeaders,
  resolveHeaderCapture,
} from './response-headers.js';
import { validateUrl, ssrfRemediation } from './url-validator.js';
import { VariableStore } from './variable-store.js';
import { runHttpPreRequest, describeHttpRequest } from './http-pre-request.js';
import { resolveMaxRedirects, resolveTimeout } from './request-limits.js';
import { currentVariables, recordScript, scriptOptions, type ScriptSurroundings } from './script-scope.js';
import { runInSequence, withWarning, type SerialRun } from './serial-group.js';
import {
  authoredPreRequestVarNames,
  collectCapturedVariables,
  reconcileCapturedVariables,
} from './captured-variables.js';
import type { CapturedVariableReport } from './captured-variables.js';
import {
  mergePostResponse,
  ownPostScripts,
} from './script-merge.js';
import { awsScopeWarnings, signAwsRequest } from './auth-aws4.js';
import { digestRetryHeader } from './auth-digest.js';
import { createTokenCache, resolveOAuth2, type TokenCache } from './auth-oauth2.js';
import { buildDispatcher, type DispatcherResult } from './fetch-dispatcher.js';
import { describeNetworkError } from './network-error.js';
import {
  assertionsInScope, postResponseVarsInScope, variableLayers,
} from './request-vars.js';
import { bruFileToYamlRequest, bruAuthToYamlAuth } from './bru-to-yaml.js';
import type { ExecutionOptions } from './execution-options.js';
import { type ParsedRequest } from './request-discovery.js';
import { buildRunPlan, type ResolvedGroup } from './run-plan.js';
import { createGateRegistry } from './group-gates.js';
import { createSemaphore } from './concurrency.js';
import { applyDerivedConcurrency, withReservedConcurrency } from './sandbox-host.js';
import { createRootLoader, type RootChain, type RootLoader } from './collection-roots.js';
import { applyVariableOverrides } from './runtime-variables.js';
import {
  applyCookiesToHeaders,
  createRunCookieJar,
  storeResponseCookies,
  shadowedCookieWarning,
  type RunCookieJar,
} from './cookie-jar.js';
import { apiKeyNames } from './auth-apply.js';
import { redactUrl, stripCredentialHeaders } from './request-redaction.js';
import { checkedFetch, holdsUserinfo } from './checked-fetch.js';
import { encodeRequestUrl, shouldEncodeUrl, hasExplicitScheme } from './url-encoder.js';
import { buildFetchOptions } from './fetch-options.js';
import { buildMetadata, executeGrpcRequest } from './grpc-transport.js';
import type { TransportOutcome } from './transport-verification.js';
import { runTransportPreRequest } from './transport-pre-request.js';
import { executeWebsocketRequest, handshakeHeaders, type WebsocketRunOptions } from './ws-transport.js';
import { withRunReports } from './run-reports.js';
import {
  crashedRequestResult,
  skippedGroupResult,
  skippedRequestResult,
  summarise,
} from './run-result-builders.js';

// Re-exported from its new home so existing importers keep working. The move was
// made to free `max-lines` headroom in this file, not to change its surface.
export { buildFetchOptions } from './fetch-options.js';
import type {
  YamlRequest,
  MockRequestData,
  ScriptFlow,
  CollectionRunResult,
  GroupRunResult,
  BailInfo,
  RequestExecutionResult,
  TestResult,
  MockResponseData,
} from './types.js';

// The .bru -> YamlRequest translation, the credential-redaction helpers and the
// upload-path confinement moved to their own modules when this file hit the
// repo-wide max-lines ceiling. Re-exported because tests (and any future caller)
// import these names from here.
export { bruFileToYamlRequest, bruAuthToYamlAuth };
export { redactUrl, stripCredentialHeaders };
export { resetUploadDirsCache };

const DEFAULT_MAX_RESPONSE_BODY_BYTES = 10240;

interface BodyCaptureOptions {
  includeResponseBody: boolean;
  maxResponseBodyBytes: number;
}


/** Truncate a response body to a maximum byte length (UTF-8). */
function capResponseBody(
  rawBody: string,
  maxBytes: number,
): { body: string; truncated: boolean } {
  const buf = Buffer.from(rawBody, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { body: rawBody, truncated: false };
  }
  return { body: buf.subarray(0, maxBytes).toString('utf8'), truncated: true };
}

/** What a request's post-response work produced. */
interface VerificationOutcome {
  tests: TestResult[];
  warnings?: string[];
  /** Set when declared assertions were handed over and nothing came back. */
  droppedAssertions?: string;
}

/**
 * Run a request's post-response script, its `test()` blocks and its assertions.
 *
 * Extracted so the three transports share one copy. It began as HTTP's alone, and
 * the gRPC and WebSocket paths returned before reaching it — which is why neither
 * could fail an assertion. Two copies would have drifted; the accumulated rules
 * below are exactly the kind that only get fixed once.
 */
async function runVerification(params: ScriptSurroundings & {
  scriptRunner: ScriptRunner;
  /** The request that was sent, for a script to read as `req`. */
  request: MockRequestData;
  response: MockResponseData;
}): Promise<VerificationOutcome> {
  const { yaml, rootChain, scriptRunner, request, response } = params;

  const testScript = mergePostResponse(
    rootChain?.scripts ?? [],
    ownPostScripts(yaml),
    rootChain?.scriptFlow ?? 'sandwich',
  );
  const prepared = currentVariables(params);
  const assertions = assertionsInScope(yaml, prepared);
  // Same drop-not-flag treatment for vars:post-response. Unlike pre-request
  // vars these values are JS EXPRESSIONS, evaluated in the sandbox with res
  // and bru in scope — which is why they travel with the sandbox job rather
  // than being folded into the interpolation map here.
  const postResponseVars = postResponseVarsInScope(yaml, rootChain);

  // The gate is script OR assertions. Gating on the script alone meant a
  // request that declared assertions but no post-response script never invoked
  // the sandbox, so its declared checks were parsed, written back faithfully,
  // and never evaluated — the run reported zero assertions and looked green.
  // postResponseVars joins the gate for the same reason assertions did: a
  // request that declares only vars still has sandbox work to do, and gating it
  // out would leave those vars parsed, written back and never evaluated.
  if (!testScript && assertions.length === 0 && postResponseVars.length === 0) {
    return { tests: [] };
  }

  const scriptResult = await scriptRunner.runScript(testScript ?? '', response, {
    // The same options the pre-request script gets, its time budget included:
    // omitting that would pin these scripts to the runner's own 5000ms default
    // whatever the request's settings.timeout says. The variables are read again
    // from the store, so they hold what the pre-request script wrote.
    ...scriptOptions(params, prepared),
    request,
    assertions,
    postResponseVars,
  });

  // An enabled assertion always yields one result. Handing the sandbox N of
  // them and getting nothing back therefore means the evaluation was lost
  // somewhere between here and the result, and the caller must not be told
  // the request was fine: with no results to fail, the request would
  // otherwise be counted as passed precisely because nothing was checked.
  const droppedAssertions = assertions.length > 0 && scriptResult.results.length === 0
    ? `${assertions.length} declared assertion(s) produced no result; `
      + 'they were not evaluated, so this request was not verified'
    : undefined;

  // Kept for the requests after this one.
  recordScript(params, scriptResult);

  return {
    tests: scriptResult.results,
    ...(scriptResult.warnings && scriptResult.warnings.length > 0
      ? { warnings: scriptResult.warnings }
      : {}),
    ...(droppedAssertions ? { droppedAssertions } : {}),
  };
}

/**
 * Attach a transport's verification outcome to its result.
 *
 * The transports report a session that happened; a failed assertion about it is a
 * separate fact, and `status` stays the refusal sentinel either way. `error` is
 * only taken over when the transport itself did not already fail — its own failure
 * is the earlier and more specific cause, exactly as a pre-request script error
 * outranks a dropped assertion on the HTTP path.
 */
async function verifyTransport(params: ScriptSurroundings & {
  outcome: TransportOutcome;
  scriptRunner: ScriptRunner;
  request: MockRequestData;
  extraWarnings: string[];
}): Promise<RequestExecutionResult> {
  const { outcome, extraWarnings, ...rest } = params;
  const { result, response } = outcome;

  // No response means the request never happened — refused, blocked, or a
  // handshake that failed. It already carries its own error, and running the
  // author's assertions against a request that was never sent would report the
  // same single failure a second time in the wrong vocabulary.
  const verification = response
    ? await runVerification({ ...rest, response: { ...response, url: rest.request.url } })
    : { tests: [] as TestResult[] };

  const warnings = [
    ...(result.warnings ?? []),
    ...extraWarnings,
    ...(verification.warnings ?? []),
  ];

  return {
    ...result,
    tests: verification.tests,
    ...(warnings.length > 0 ? { warnings } : {}),
    // The transport's own failure is the earlier and more specific cause, so it
    // outranks a dropped assertion — the same precedence the HTTP path gives a
    // pre-request script error.
    ...(result.error ?? verification.droppedAssertions
      ? { error: result.error ?? verification.droppedAssertions }
      : {}),
  };
}

async function executeSingleRequest(
  yaml: YamlRequest,
  vars: Map<string, string>,
  scriptRunner: ScriptRunner,
  variableStore?: VariableStore,
  bodyCapture?: BodyCaptureOptions,
  collectionRoot?: string,
  cookieJar?: RunCookieJar,
  rootChain?: RootChain,
  tokenCache: TokenCache = createTokenCache(),
  websocketOptions?: WebsocketRunOptions,
  group?: Pick<ResolvedGroup, 'row' | 'environment' | 'iterationIndex' | 'iterationCount'>,
  flow: ScriptFlow = {},
): Promise<RequestExecutionResult> {
  // Every authored layer, below the runtime store: a request var overrides the
  // environment, and anything bru.setVar wrote still overrides the request var.
  const layers = variableLayers(vars, yaml, rootChain, group?.row);
  const surroundings: ScriptSurroundings = {
    yaml,
    rootChain,
    variableStore,
    baseVars: () => layers(variableStore?.written),
    envVars: vars,
    environmentName: group?.environment,
    iteration: {
      index: group?.iterationIndex ?? 0,
      total: group?.iterationCount ?? 1,
      data: group?.row ?? {},
    },
    flow,
  };

  // Merge env + request vars with runtime vars (runtime takes precedence)
  const effectiveVars = currentVariables(surroundings);

  // The result for a request whose intended oauth2 credential could not be obtained,
  // or is one that a header cannot hold.
  //
  // This used to be a warning on a request that went out anyway, which is a quiet
  // identity substitution: the file says "as this principal", the wire says "as
  // nobody". A 401 back at least looks like a problem, but an endpoint that permits
  // anonymous access answers 200 and the run goes green having tested the one
  // identity nobody asked about. Authorization testing is the main thing this server
  // is for, so that outcome is worse than a failure.
  //
  // A refusal, not a throw, and per request: the rest of the group still runs. Only
  // an automatable grant whose exchange actually failed reaches here — a grant that
  // needs a browser resolves with no error at all and still sends, as before.
  //
  // The url is carried so the refusal names its target, and redacted here rather
  // than at each call site: it has been substituted from the environment by then,
  // so it can hold the very secret the refusal is about.
  const oauth2Refused = (
    oauthError: string,
    method: string,
    url: string,
  ): RequestExecutionResult => ({
    name: yaml.info.name,
    method,
    url: redactUrl(url),
    status: 0,
    duration_ms: 0,
    tests: [],
    error: `${oauthError}. The request was not sent: it authored an oauth2 credential that `
      + 'could not be used, and sending it unauthenticated would exercise an identity the '
      + 'file never asked for — against an endpoint that permits anonymous access it would '
      + 'pass, proving only that anonymous access works. Set the auth type to "none" if the '
      + 'unauthenticated case is what you meant to test.',
    ...(rootChain?.unapplied.length ? { warnings: rootChain.unapplied } : {}),
  });

  // A pre-request script that threw must stop a transport request the same way it
  // stops an HTTP one: nothing is dialled, and the failure is reported as itself
  // rather than as whatever the half-prepared request would have done. Shaped like
  // the oauth2 refusal above — `status: 0`, no tests — because it is the same kind
  // of event: a request that was never sent.
  const transportScriptFailed = (
    method: string,
    url: string,
    error: string,
    warnings: string[],
    secretNames?: readonly string[],
  ): RequestExecutionResult => ({
    name: yaml.info.name,
    method,
    url: redactUrl(url, secretNames),
    status: 0,
    duration_ms: 0,
    tests: [],
    error: `Pre-request script failed: ${error}. The request was not sent.`,
    ...(warnings.length > 0 ? { warnings } : {}),
  });

  // `bru.runner.skipRequest()` in the pre-request script: nothing is sent, and the
  // result says so rather than reading as a pass.
  const skippedByScript = (method: string, url: string, warnings?: string[]): RequestExecutionResult => ({
    name: yaml.info.name,
    method,
    url,
    status: 0,
    duration_ms: 0,
    tests: [],
    skipped: true,
    skipReason: 'script',
    ...(warnings?.length ? { warnings } : {}),
  });

  // A kind with no http block cannot go down this pipeline: every step from the
  // URL onwards is HTTP-shaped. Each such kind either has a transport of its own
  // below, or is refused as a result rather than a throw — so one unsupported
  // request in a collection fails by name and the rest of the group still runs.
  // `status: 0` is this codebase's refusal sentinel.
  if (!yaml.http) {
    if (yaml.grpc) {
      // The same variable and oauth2 preparation the HTTP path does, in the same
      // order, because the transport substitutes into a target and a message the
      // same way a URL and a body are substituted into.
      const grpcOauth = await resolveOAuth2(yaml, rootChain, effectiveVars, tokenCache);
      const grpcTarget = (values: Map<string, string>) => ({
        url: substitute(yaml.grpc?.url ?? '', values),
        headers: buildMetadata(yaml, (value) => substitute(value, values)),
      });
      if (grpcOauth.error) {
        return oauth2Refused(grpcOauth.error, 'GRPC', grpcTarget(effectiveVars).url);
      }
      // Before the transport, as on the HTTP path: this is the phase whose whole
      // point is to run before substitution, so a variable it writes reaches this
      // request's own placeholders through the vars it hands back.
      const pre = await runTransportPreRequest({
        ...surroundings,
        scriptRunner,
        vars: effectiveVars,
        label: 'GRPC',
        target: grpcTarget,
        timeoutMs: resolveTimeout(yaml.settings?.timeout).timeoutMs,
      });
      const { timeoutMs, warning } = resolveTimeout(yaml.settings?.timeout, pre.timeout);
      const grpcWarnings = warning ? [warning, ...pre.warnings] : pre.warnings;
      if (pre.error) {
        return transportScriptFailed('GRPC', pre.request.url, pre.error, grpcWarnings);
      }
      if (flow.skip) return skippedByScript('GRPC', redactUrl(pre.request.url), grpcWarnings);
      const outcome = await executeGrpcRequest({
        request: yaml,
        vars: pre.vars,
        collectionRoot,
        rootChain,
        timeoutMs,
        oauth2Token: grpcOauth.token,
        urlOverride: pre.urlOverride,
        metadataChanges: pre.headerChanges,
      });
      return verifyTransport({
        ...surroundings,
        outcome,
        scriptRunner,
        request: { ...pre.request, timeout: timeoutMs },
        extraWarnings: grpcWarnings,
      });
    }

    if (yaml.websocket) {
      const wsOauth = await resolveOAuth2(yaml, rootChain, effectiveVars, tokenCache);
      const wsTarget = (values: Map<string, string>) => ({
        url: substitute(yaml.websocket?.url ?? '', values),
        // No auth headers: they are applied inside the transport, after the script.
        headers: handshakeHeaders(yaml, (value) => substitute(value, values)),
      });
      if (wsOauth.error) {
        return oauth2Refused(wsOauth.error, 'WS', wsTarget(effectiveVars).url);
      }
      const pre = await runTransportPreRequest({
        ...surroundings,
        scriptRunner,
        vars: effectiveVars,
        label: 'WS',
        target: wsTarget,
      });
      const keyNames = apiKeyNames(yaml.websocket.auth, (value) => substitute(value, pre.vars), rootChain?.auth);
      if (pre.error) {
        return transportScriptFailed('WS', pre.request.url, pre.error, pre.warnings, keyNames);
      }
      if (flow.skip) return skippedByScript('WS', redactUrl(pre.request.url, keyNames), pre.warnings);
      const outcome = await executeWebsocketRequest({
        request: yaml,
        vars: pre.vars,
        rootChain,
        oauth2Token: wsOauth.token,
        options: websocketOptions,
        urlOverride: pre.urlOverride,
        headerChanges: pre.headerChanges,
      });
      return verifyTransport({
        ...surroundings,
        outcome,
        scriptRunner,
        request: pre.request,
        extraWarnings: pre.warnings,
      });
    }

    const kind = yaml.info.type ?? 'unknown';
    return {
      name: yaml.info.name,
      method: kind.toUpperCase(),
      url: '',
      status: 0,
      duration_ms: 0,
      tests: [],
      error: `Cannot execute a "${kind}" request: this server runs http, graphql, grpc and `
        + 'websocket requests only',
    };
  }

  // Before the request is built, because the token becomes one of its headers.
  // Its own fetch, not the pinned dispatcher below: the token endpoint is a
  // different host and gets its own SSRF check inside.
  const oauth = await resolveOAuth2(yaml, rootChain, effectiveVars, tokenCache);
  if (oauth.error) {
    return oauth2Refused(oauth.error, yaml.http.method, substitute(yaml.http.url ?? '', effectiveVars));
  }

  const built = await buildFetchOptions(yaml, effectiveVars, collectionRoot, rootChain, oauth.token);
  const {
    error: preScriptError, timeout: scriptedTimeout, maxRedirects: scriptedRedirects, ...sent
  } = await runHttpPreRequest({
    ...surroundings, scriptRunner, built, prepared: effectiveVars, collectionRoot, oauth2Token: oauth.token,
  });
  let { url } = sent;
  const { options, prepared, warnings: authWarnings, authQueryNames = [], aws } = sent;
  // Reassignable: answering a digest challenge adds the name it was sent under.
  let authHeaderNames = sent.authHeaderNames ?? [];
  const name = yaml.info.name;
  const method = options.method as string;

  // `settings.encodeUrl` is applied here and nowhere else, matching where Bruno
  // applies it: on the finished URL, after interpolation, after path parameters
  // and after any pre-request script rewrite. Doing it earlier would encode a URL
  // a script then replaces, and doing it per-value would send different bytes
  // than Bruno for the same collection.
  if (shouldEncodeUrl(yaml.settings)) {
    // A scheme has to be present first or the port colon in a `host:port`
    // authority is encoded as path data. Confined to this branch so a schemeless
    // URL reaches validateUrl unchanged when the setting is off.
    url = encodeRequestUrl(hasExplicitScheme(url) ? url : `http://${url}`);
  }

  // The URL is finalized here (post pre-request mutation). `url` keeps any
  // substituted secrets and is what we actually fetch; `shownUrl` is the
  // redacted form used everywhere a URL crosses back to the caller — results
  // and error messages.
  // authQueryNames carries the parameter name a query-placed credential was
  // written under, which redactUrl's built-in list cannot know: the collection
  // chooses that name.
  const shownUrl = redactUrl(url, authQueryNames);

  // A failing pre-request script must HALT the request: the HTTP
  // call must not fire. Return a failed result carrying the script error before
  // the SSRF check and fetch, using the already-redacted URL so no substituted
  // secret crosses back to the caller.
  if (preScriptError) {
    return {
      name,
      method,
      url: shownUrl,
      status: 0,
      duration_ms: 0,
      tests: [],
      error: preScriptError,
      ...(authWarnings?.length ? { warnings: authWarnings } : {}),
    };
  }

  if (flow.skip) return skippedByScript(method, shownUrl, authWarnings);
  // After the script, which can set the variable that a prefix comes from.
  if (sent.refused) return { ...oauth2Refused(sent.refused, method, shownUrl), warnings: authWarnings };

  // SSRF protection: validate URL before making the request
  const urlCheck = await validateUrl(url);
  if (!urlCheck.valid) {
    return {
      name,
      method,
      url: shownUrl,
      status: 0,
      duration_ms: 0,
      tests: [],
      error:
        'SSRF blocked: ' +
        urlCheck.reason +
        (urlCheck.allowlistOverridable ? '. ' + ssrfRemediation() : ''),
      ...(authWarnings?.length ? { warnings: authWarnings } : {}),
    };
  }

  const { timeoutMs, warning: timeoutWarning } = resolveTimeout(yaml.settings?.timeout, scriptedTimeout);
  const { maxRedirects, warning: redirectWarning } = resolveMaxRedirects(yaml.settings, scriptedRedirects);
  // Reported whichever way the request ends: a limit the script could not move
  // matters most when the request ran into it.
  const sendWarnings = [
    ...(authWarnings ?? []),
    ...(aws ? awsScopeWarnings(url, aws) : []),
    ...(timeoutWarning ? [timeoutWarning] : []),
    ...(redirectWarning ? [redirectWarning] : []),
  ];
  const withSendWarnings = sendWarnings.length > 0 ? { warnings: sendWarnings } : {};
  const fetchOpts: RequestInit = { ...options, redirect: 'manual' as RequestRedirect };

  // Build a custom dispatcher for TLS/proxy settings and, above all, to pin the
  // addresses validateUrl just approved. The target host gates the operator
  // trust boundary (a collection's TLS-downgrade/CA/proxy overrides are honoured
  // only for allowlisted hosts).
  //
  // A dispatcher is built for every hop, not only when the collection carries
  // TLS/proxy settings: without one the request would go through global fetch(),
  // which re-resolves the hostname and can land on an address the SSRF check
  // never saw. Each hop gets its own, so a socket is never reused for a
  // target it was not validated against.
  const openDispatchers: DispatcherResult[] = [];
  const dispatcherFor = async (
    target: string,
    addresses: string[] | undefined,
  ): Promise<DispatcherResult | undefined> => {
    // Deciding a target is unusable belongs to validateUrl, not here; an
    // unparseable one simply has no host to check the operator allowlists
    // against, which denies the privileged TLS/proxy overrides.
    let host: string | undefined;
    try {
      host = new URL(target).hostname;
    } catch {
      host = undefined;
    }
    const built = await buildDispatcher(yaml.settings ?? {}, host, addresses);
    if (built) openDispatchers.push(built);
    return built;
  };

  const dispatcherResult = await dispatcherFor(url, urlCheck.addresses);

  const fetchFn = checkedFetch(dispatcherResult ? dispatcherResult.fetch : fetch);
  if (dispatcherResult) {
    (fetchOpts as { dispatcher?: unknown }).dispatcher = dispatcherResult.dispatcher;
  }

  const startTime = Date.now();

  // Redirect handling honors request settings:
  //   followRedirects === false -> return the 3xx response as-is (no follow)
  //   maxRedirects -> hop cap (defaults to 5 when unset)
  //
  // The default and the clamp are Bruno's, not a choice made here: its runner
  // resolves the cap as `settings?.maxRedirects ?? 5`, replaces anything negative
  // with 5, then zeroes it when redirects are not followed, so a chain dies at the
  // same hop under `bru run` as it does here. That last rule is expressed by the
  // `followRedirects &&` guard on the loop below rather than by a value, so a
  // follow-disabled request still reports its cap honestly instead of zero.
  const followRedirects = yaml.settings?.followRedirects !== false;

  try {
    // Built inside the try on purpose. AbortSignal.timeout throws synchronously
    // for a delay it cannot represent, and resolveTimeout above cannot rule out
    // every future platform limit; a throw here has to surface as this request's
    // error, not as a rejection escaping the whole run.
    let currentOpts = fetchOpts;
    if (timeoutMs > 0) {
      currentOpts = { ...fetchOpts, signal: AbortSignal.timeout(timeoutMs) };
    }
    // Collected across every hop and reported once: a redirect chain to the same
    // host re-applies the jar on each hop, and the same name three times over is
    // one fact, not three warnings.
    const shadowedCookies = new Set<string>();
    if (cookieJar) {
      for (const shadowedName of applyCookiesToHeaders(
        currentOpts.headers as Record<string, string>,
        url,
        cookieJar,
      )) {
        shadowedCookies.add(shadowedName);
      }
    }
    let response = await fetchFn(...(aws ? await signAwsRequest(url, currentOpts, aws) : [url, currentOpts] as const));

    // Digest is the one scheme whose credential cannot be computed until the
    // server refuses once: the 401 carries the nonce it must be hashed against.
    // One retry only — a second 401 is a wrong password, not a new challenge,
    // and looping on it would hammer the endpoint.
    const digestRetry = digestRetryHeader(
      yaml, rootChain, response, url, String(currentOpts.method ?? 'GET'), prepared,
    );
    if (digestRetry) {
      currentOpts = {
        ...currentOpts,
        headers: { ...(currentOpts.headers as Record<string, string>), Authorization: digestRetry },
      };
      authHeaderNames = [...authHeaderNames, 'Authorization'];
      response = await fetchFn(url, currentOpts);
    }

    // Stored even for a 4XX/5XX, as upstream does: a failed login still sets
    // the cookie the next request needs.
    if (cookieJar) {
      storeResponseCookies(cookieJar, url, response);
    }
    let currentUrl = url;
    let redirectCount = 0;
    let signing = true;

    while (
      followRedirects &&
      response.status >= 300 &&
      response.status < 400 &&
      redirectCount < maxRedirects
    ) {
      const location = response.headers.get('location');
      if (!location) break;

      // Resolve relative redirects against current URL
      const redirectUrl = new URL(location, currentUrl).toString();

      // SSRF check on redirect target
      const redirectCheck = await validateUrl(redirectUrl);
      if (!redirectCheck.valid || holdsUserinfo(redirectUrl)) {
        return {
          name,
          method,
          url: shownUrl,
          status: 0,
          duration_ms: Date.now() - startTime,
          tests: [],
          error:
            `Redirect to ${redactUrl(redirectUrl, authQueryNames)} blocked: ` +
            (redirectCheck.valid
              ? 'the server put a user name or password in the address, and a request cannot be sent to such a URL'
              : redirectCheck.reason),
          ...withSendWarnings,
        };
      }

      // RFC 9110: following a 303 (always) and a 301/302 (near-universal
      // browser and fetch behaviour) with a method other than GET/HEAD must
      // switch the method to GET and drop the request body on the redirected
      // hop. 307/308 preserve method and body, so they are left untouched.
      const st = response.status;
      if (st === 301 || st === 302 || st === 303) {
        const m = String(currentOpts.method ?? 'GET').toUpperCase();
        if (m !== 'GET' && m !== 'HEAD') {
          currentOpts = { ...currentOpts, method: 'GET' };
          delete (currentOpts as { body?: unknown }).body;
        }
      }

      // Strip credential headers when the hop crosses origin, so a
      // redirect to another host cannot harvest the caller's Authorization,
      // api-key, or cookies. Once stripped they stay stripped for later hops.
      // A copy either way: a cookie for this hop must not show up in the
      // request a script reads as `req`, which is the first one.
      const hopHeaders = currentOpts.headers as Record<string, string>;
      currentOpts = {
        ...currentOpts,
        headers: new URL(redirectUrl).origin !== new URL(currentUrl).origin
          ? stripCredentialHeaders(hopHeaders, authHeaderNames)
          : { ...hopHeaders },
      };

      // Pin this hop to the addresses redirectCheck approved for it. The
      // previous hop's dispatcher is pinned to a different host's addresses, so
      // it must be replaced — or cleared, when this hop has nothing to pin.
      // After the cross-origin strip above, never before it: the jar decides
      // what this hop's host may receive, which is the whole point of following
      // a login redirect. A hop to another origin gets that origin's cookies,
      // or none.
      if (cookieJar) {
        for (const shadowedName of applyCookiesToHeaders(
          currentOpts.headers as Record<string, string>,
          redirectUrl,
          cookieJar,
        )) {
          shadowedCookies.add(shadowedName);
        }
      }

      // Nothing reads the 3xx any more. Left alone until the end, each hop of a
      // chain keeps a socket open with its body still arriving.
      await response.body?.cancel().catch(() => {});
      await Promise.all(openDispatchers.splice(0).map((d) => d.close()));

      const hop = await dispatcherFor(redirectUrl, redirectCheck.addresses);
      currentOpts = { ...currentOpts };
      if (hop) {
        (currentOpts as { dispatcher?: unknown }).dispatcher = hop.dispatcher;
      } else {
        delete (currentOpts as { dispatcher?: unknown }).dispatcher;
      }

      // Signed again for the same origin only, and by where the chain began: a
      // host it left and came back through chose this address.
      signing = signing && new URL(redirectUrl).origin === new URL(url).origin;
      response = await checkedFetch(hop ? hop.fetch : fetch)(
        ...(aws && signing ? await signAwsRequest(redirectUrl, currentOpts, aws) : [redirectUrl, currentOpts] as const),
      );
      if (cookieJar) {
        storeResponseCookies(cookieJar, redirectUrl, response);
      }
      currentUrl = redirectUrl;
      redirectCount++;
    }

    // The cap is only exceeded when the loop stopped at the limit while the
    // response is STILL a redirect that would need following. A final non-3xx
    // response reached within the cap (including maxRedirects: 0 with no
    // redirect at all) is a success, not a "too many redirects" error.
    if (
      followRedirects &&
      redirectCount >= maxRedirects &&
      response.status >= 300 &&
      response.status < 400
    ) {
      return {
        name,
        method,
        url: shownUrl,
        status: 0,
        duration_ms: Date.now() - startTime,
        tests: [],
        error: `Too many redirects (max ${maxRedirects})`,
        ...withSendWarnings,
      };
    }

    const durationMs = Date.now() - startTime;

    const wrappedResponse = {
      ...(await wrapFetchResponse(response, durationMs)),
      url: currentUrl,
    };

    const verification = await runVerification({
      ...surroundings,
      scriptRunner,
      request: describeHttpRequest(surroundings, { url, options }, prepared, timeoutMs),
      response: wrappedResponse,
    });
    const tests = verification.tests;
    const scriptWarnings = verification.warnings;
    const droppedAssertions = verification.droppedAssertions;

    const combinedWarnings = [
      ...sendWarnings,
      ...(shadowedCookies.size > 0 ? [shadowedCookieWarning([...shadowedCookies])] : []),
      ...(scriptWarnings ?? []),
    ];
    const result: RequestExecutionResult = {
      name,
      method,
      url: shownUrl,
      status: response.status,
      duration_ms: durationMs,
      tests,
      ...(combinedWarnings.length > 0 ? { warnings: combinedWarnings } : {}),
      // preScriptError first: a pre-request failure is the earlier and more
      // specific cause, and it is also why the assertions never ran.
      error: preScriptError ?? droppedAssertions,
    };

    result.response_headers = collectResponseHeaders(wrappedResponse);

    if (bodyCapture?.includeResponseBody) {
      const rawBody = wrappedResponse.rawBody ?? '';
      const { body, truncated } = capResponseBody(rawBody, bodyCapture.maxResponseBodyBytes);
      result.response_body = body;
      result.response_body_truncated = truncated;
      result.response_content_type = wrappedResponse.headers['content-type'] ?? '';
    }

    return result;
  } catch (error: unknown) {
    const durationMs = Date.now() - startTime;

    return {
      name,
      method,
      url: shownUrl,
      status: 0,
      duration_ms: durationMs,
      tests: [],
      error: describeNetworkError(error, {
        url: shownUrl,
        timeoutMs,
        elapsedMs: durationMs,
        scripted: scriptedTimeout !== undefined && !timeoutWarning,
      }),
      ...withSendWarnings,
    };
  } finally {
    // The response body is fully materialised by wrapFetchResponse above, so
    // the last hop's dispatcher can be torn down here. Skipping this would leak
    // a socket pool per request now that a dispatcher is always built.
    await Promise.all(openDispatchers.map((d) => d.close()));
  }
}

export class RequestExecutor {
  static async executeCollection(
    collectionPath: string,
    options?: ExecutionOptions,
  ): Promise<CollectionRunResult> {
    const startTime = Date.now();

    const bodyCapture: BodyCaptureOptions = {
      includeResponseBody: options?.includeResponseBody ?? true,
      maxResponseBodyBytes: options?.maxResponseBodyBytes ?? DEFAULT_MAX_RESPONSE_BODY_BYTES,
    };

    const headerCapture = resolveHeaderCapture(options);

    // Fails closed: omitting scriptRunner gets the process boundary, not a
    // silent opt-out of it. The in-process runner is reachable only by naming
    // it, and a caller that names it in production is visible in review.
    // Forking needs the built worker, so a caller that omits this in a context
    // without dist/ fails loudly on the first non-empty script rather than
    // quietly running it here.
    const scriptRunner = options?.scriptRunner ?? forkingScriptRunner;

    // On unless refused, as upstream's `--disable-cookies` is off unless given.
    const cookiesEnabled = options?.cookieJar !== false;

    const plan = await buildRunPlan(collectionPath, {
      requests: options?.requests,
      groups: options?.groups,
      parallel: options?.parallel,
      environment: options?.environment,
      variables: options?.variables,
      data: options?.data,
      dataFile: options?.dataFile,
    });

    // The same ceiling governs both resources a run can exhaust: the forked
    // script workers, which cost memory and a scheduler slot, and the in-flight
    // requests themselves. This semaphore is the run's own; the fork semaphore
    // is shared with every other run in the process, so this run's ceiling is
    // reserved there for the duration of the groups below rather than written
    // into it.
    const machineCeiling = await applyDerivedConcurrency();
    const slots = createSemaphore(options?.maxConcurrency ?? machineCeiling);

    // One loader for the run: its cache holds parsed collection and folder root
    // files, which are read-only, so sharing it across concurrent groups saves
    // the re-parse without letting anything cross between them.
    //
    // The token cache is NOT here. It is per group, below, beside the store and
    // the jar — see the comment there.
    const rootLoader: RootLoader = createRootLoader(options?.collectionRoot ?? collectionPath);

    const runOne = async (
      req: ParsedRequest,
      vars: Map<string, string>,
      store: VariableStore,
      jar: ReturnType<typeof createRunCookieJar> | undefined,
      tokenCache: TokenCache,
      group: ResolvedGroup,
      flow: ScriptFlow,
    ): Promise<RequestExecutionResult> => applyHeaderCapture(
      await executeSingleRequest(
        req.yaml, vars, scriptRunner, store, bodyCapture, collectionPath,
        jar, await rootLoader.forRequest(req.filePath), tokenCache, options?.websocket, group, flow,
      ),
      headerCapture,
    );

    const gates = createGateRegistry(plan.groups);

    // Set by the first failure `bail` catches, and read by everything that has
    // not started yet. `skipped` is filled in at the end, once the results say
    // how many requests it actually cost — counting it here would mean
    // predicting what a parallel group had already begun.
    let bail: Omit<BailInfo, 'skipped'> | undefined;

    // One entry per group that got as far as reporting its captures. Read after
    // the run so a `captureVariables` name is judged against every group rather
    // than against each one separately.
    const captureReports: CapturedVariableReport[] = [];

    // First failure wins. A `parallel` group can produce several at once, and
    // the one to report is the one that stopped the run, not the last to resolve.
    const recordBail = (result: RequestExecutionResult, groupIndex: number): void => {
      if (options?.bail !== true || bail !== undefined) {
        return;
      }
      if (result.error !== undefined) {
        bail = { reason: 'request failure', at: result.name, path: result.path, group: groupIndex };
        return;
      }
      // The same predicate `summarise` counts a failure by, so a run cannot stop
      // on something the summary then reports as passed.
      if (result.tests.some((test) => test.status === 'fail')) {
        bail = { reason: 'test failure', at: result.name, path: result.path, group: groupIndex };
      }
    };

    const runGroup = async (group: ResolvedGroup): Promise<GroupRunResult> => {
      // Before the membership check below, deliberately. A group that never ran
      // has nothing to say about whether its members parse: reporting it as an
      // error would blame it for a defect the run stopped before reaching.
      if (bail !== undefined) {
        return skippedGroupResult(group);
      }

      // Membership could not be resolved at all — a named request file that is
      // there but will not parse. That is a failure preceding every request in
      // the group, which is exactly what group-level `error` means, so it takes
      // the same path as one: reported on this group, counted as one failure,
      // and costing no other group its results.
      if (group.error !== undefined) {
        throw new Error(group.error);
      }

      // Held here rather than before the error check above: a group that cannot
      // run should say so, not wait first. Rejects if the gate can no longer
      // open, which becomes this group's error.
      if (group.startAfter !== undefined) {
        await gates.waitFor(group.startAfter);
        // The run may have stopped during the wait, and this group never started.
        if (bail !== undefined) {
          return skippedGroupResult(group);
        }
      }

      const groupStart = Date.now();
      // Each group owns these three. That ownership is the whole feature: it is
      // what keeps one identity's session out of another's assertions.
      //
      // The token cache is the third of them, and it did not used to be. It sat
      // beside the root loader as run-wide state, on the reasoning that a token
      // belongs to its credentials — true within one identity, and false the
      // moment two groups exist. Sharing it meant the second group was served
      // the first group's bearer token, never contacted the provider, and
      // reported success under its own name. A token is credential-shaped state
      // exactly like the store and the jar, so it gets their lifetime.
      const store = new VariableStore();
      const jar = cookiesEnabled ? createRunCookieJar() : undefined;
      const tokenCache = createTokenCache();

      let vars = new Map<string, string>();
      if (group.environment) {
        vars = await loadEnvironment(options?.collectionRoot ?? collectionPath, group.environment);
      }
      // Overrides the environment file, and works with no environment at all —
      // the point, since a secret has no correct on-disk home to load from.
      vars = applyVariableOverrides(vars, group.variables);

      // Never rejects, and that is load-bearing rather than defensive.
      //
      // `Promise.all` here used to discard every fulfilled result the moment
      // one request rejected: three requests, one throwing, and the group
      // reported zero results with a group-level error — two real outcomes
      // destroyed to report the third. The serial loop lost the results it had
      // already accumulated the same way. Since a rejection is one request's
      // failure, it is reported as one request's result, and the group keeps
      // its shape. That leaves group-level `error` for what it should mean:
      // a failure that precedes every request, like an environment that will
      // not load.
      // Set by a script in a parallel group, where it can only hold back the
      // requests that have not started.
      let stopped = false;
      const runOneSafely = async (
        req: ParsedRequest,
        flow: ScriptFlow,
        index?: number,
      ): Promise<RequestExecutionResult> => {
        // Every result a group reports passes through here, the crash path
        // included, so the request file is recorded in one place rather than in
        // each of the three that build a result.
        const located = (result: RequestExecutionResult): RequestExecutionResult => ({
          ...result,
          path: req.filePath,
        });
        // Checked here rather than in the serial loop so that it covers a
        // `parallel` group too: those requests are all handed out at once, but a
        // concurrency cap means the tail of them has not begun. So the slot comes
        // first, and is held until this request's outcome is recorded: the one
        // that takes it over then sees whether it should still start.
        //
        // Returning here skips the gate bookkeeping below, so a group waiting on
        // this one is left short. That is what `recordGroupEnd` is for: it fails
        // the waiter with the count it never reached instead of leaving it to
        // hang, and the group ending is exactly what a bail means.
        const release = await slots.acquire();
        if (bail !== undefined || stopped) {
          release();
          return located(skippedRequestResult(req, bail === undefined ? 'script' : 'bail'));
        }
        try {
          const result = located(await runOne(req, vars, store, jar, tokenCache, group, flow));
          recordBail(result, group.index);
          return result;
        } catch (reason) {
          const result = located(crashedRequestResult(req, reason));
          recordBail(result, group.index);
          return result;
        } finally {
          // A gate marks a position in a group, so a request that failed still
          // counts as reached: waiting for a verdict instead would hang the run
          // rather than report the failure.
          gates.recordCompletion(group, index === undefined ? undefined : index + 1);
          if (flow.stop) stopped = true;
          release();
        }
      };

      const runUnordered = async (req: ParsedRequest): Promise<RequestExecutionResult> => {
        const flow: ScriptFlow = {};
        const result = await runOneSafely(req, flow);
        return flow.nextRequest === undefined
          ? result
          : withWarning(result, 'bru.setNextRequest has no effect in a parallel group, whose requests have no '
            + 'order: run the group serially, or call bru.runner.stopExecution() to hold back what has not started');
      };
      const { results, error }: SerialRun = group.parallel
        ? { results: await Promise.all(group.requests.map(runUnordered)) }
        : await runInSequence(group.requests, runOneSafely, () => bail !== undefined);

      const captured = collectCapturedVariables(store.allWritten(), options?.captureVariables);
      // Kept for the run to reconcile rather than warned about here: a group is
      // isolated by design, so what one group's store lacks is only a finding once
      // every other group has been asked the same question.
      captureReports.push(captured);
      return {
        name: group.name,
        index: group.index,
        summary: summarise(results, Date.now() - groupStart),
        results,
        ...(group.iterationIndex !== undefined ? { iterationIndex: group.iterationIndex } : {}),
        ...(group.missingRequests.length > 0 ? { missingRequests: group.missingRequests } : {}),
        ...(captured.names.length > 0 ? { capturedVariableNames: captured.names } : {}),
        ...(Object.keys(captured.values).length > 0 ? { capturedVariables: captured.values } : {}),
        ...(error === undefined ? {} : { error }),
      };
    };

    // A group task can genuinely reject: executeSingleRequest only wraps the
    // fetch in a try/catch, so anything that throws before it — buildDispatcher
    // on a malformed `settings.proxy`, for example — escapes as a rejection.
    // Reported as that group's `error` rather than thrown, so one bad group
    // cannot hide the results of every other one.
    // Every way a group can end goes through here, so a group waiting on it is
    // released — or told it never will be — whether that group finished, threw,
    // or never started because of its own gate.
    const runGroupTracked = async (group: ResolvedGroup): Promise<GroupRunResult> => {
      const recordGroupBail = (): void => {
        if (options?.bail === true && bail === undefined) {
          bail = { reason: 'group failure', at: group.name ?? `group ${group.index}`, group: group.index };
        }
      };
      try {
        const result = await runGroup(group);
        if (result.error !== undefined) recordGroupBail();
        return result;
      } catch (reason) {
        recordGroupBail();
        throw reason;
      } finally {
        gates.recordGroupEnd(group);
      }
    };

    const settled = await withReservedConcurrency(options?.maxConcurrency, async () =>
      options?.parallel
        ? await Promise.allSettled(plan.groups.map(runGroupTracked))
        : await runGroupsInOrder(plan.groups, runGroupTracked),
    );

    const groups: GroupRunResult[] = settled.map((outcome, index) =>
      outcome.status === 'fulfilled'
        ? outcome.value
        : {
            name: plan.groups[index]!.name,
            index,
            summary: summarise([], 0),
            results: [],
            ...(plan.groups[index]!.iterationIndex !== undefined
              ? { iterationIndex: plan.groups[index]!.iterationIndex }
              : {}),
            ...(plan.groups[index]!.missingRequests.length > 0
              ? { missingRequests: plan.groups[index]!.missingRequests }
              : {}),
            error:
              outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
          },
    );

    const summary = summarise(groups.flatMap((g) => g.results), Date.now() - startTime);
    // A group that crashed ran no requests, and one stopped for jumping too long
    // may have no failed one, so either would leave a run with a dead group reading as
    // fully green. Counting it as one failure is what the old rethrowing
    // parallel path was for; the error itself is on the group.
    const crashed = groups.filter((g) => g.error !== undefined).length;
    summary.total += crashed;
    summary.failed += crashed;

    // Counted from the results rather than predicted when the run stopped: with
    // fan-out, how much a bail actually skipped depends on what had already
    // started, and only the results know that.
    const skippedByBail = groups.reduce(
      (count, g) => count + g.results.filter((r) => r.skipReason === 'bail').length,
      0,
    );
    const fanOut = options?.parallel === true || plan.groups.some((g) => g.parallel);
    const bailWarnings = bail !== undefined && fanOut
      ? ['This run stopped at a failure while running concurrently, so it skipped only what had '
        + 'not started yet. Requests already in flight ran to completion and their results are '
        + 'included; a stop that covers every remaining request needs a serial run.']
      : [];

    const captureWarnings = reconcileCapturedVariables(
      captureReports,
      authoredPreRequestVarNames(plan.groups),
    );

    const runResult: CollectionRunResult = {
      summary,
      groups,
      ...(bail === undefined ? {} : { bail: { ...bail, skipped: skippedByBail } }),
      // Derived, not tallied in parallel with the list: the count and the
      // detail cannot drift apart if only one of them is maintained.
      parseErrors: plan.parseFailures.length,
      parseFailures: plan.parseFailures,
      ...(plan.warnings.length > 0 || bailWarnings.length > 0 || captureWarnings.length > 0
        ? { warnings: [...plan.warnings, ...bailWarnings, ...captureWarnings] }
        : {}),
    };

    return options?.report === undefined
      ? runResult
      : withRunReports(runResult, collectionPath, options.report, new Date());
  }
}


/**
 * Run groups one after another, settling each so a rejection is reported in
 * place rather than abandoning the groups after it.
 *
 * `Promise.allSettled` cannot be used here: it starts everything at once, which
 * is the opposite of what a serial run asked for.
 */
async function runGroupsInOrder(
  groups: ResolvedGroup[],
  runGroup: (group: ResolvedGroup) => Promise<GroupRunResult>,
): Promise<PromiseSettledResult<GroupRunResult>[]> {
  const settled: PromiseSettledResult<GroupRunResult>[] = [];
  for (const group of groups) {
    try {
      settled.push({ status: 'fulfilled', value: await runGroup(group) });
    } catch (reason) {
      settled.push({ status: 'rejected', reason });
    }
  }
  return settled;
}
