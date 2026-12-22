/**
 * `req` inside the sandbox: what a script reads about the request, and the
 * changes it asks for.
 *
 * The same object serves both phases. Before the request, its setters record
 * changes the host then applies. After it, a script or an assertion reads the
 * request that was sent, and a setter only changes what the script itself sees.
 *
 * Nothing here applies a change. The script leaves a record, and the host reads
 * it back as text: see `extractReqMutations`.
 */
import vm from 'node:vm';
import { readSandboxJson } from './sandbox-json.js';
import type { MockRequestData, RequestMutations } from './types.js';

/** No backticks below: this is a template literal, and one would end it. */
const SANDBOX_REQ_LIB = String.raw`
var __reqMutations = {};

// Serialised INSIDE the context, for the same reason the results accumulator and
// the variable store are: __reqMutations is a plain global, so sandboxed code can
// replace it with an object carrying getters, or with a Proxy. Handing that to
// the host means those traps run on the host stack after runInContext has
// returned, where the V8 interrupt implementing the timeout is no longer armed,
// and a spinning getter hangs the process with no timeout able to stop it.
// Stringifying here runs them under the timeout instead, and the host receives
// only inert JSON. An unserialisable tracker degrades to no mutations rather
// than taking the run down.
function __reqMutationsJson() {
  try {
    return JSON.stringify(__reqMutations);
  } catch (e) {
    return '{}';
  }
}

var req = Object.create(null);
(function() {
  // Header names are case-insensitive, so one spelling replaces another rather
  // than travelling beside it.
  function dropHeader(headers, name) {
    var lower = String(name).toLowerCase();
    Object.keys(headers).forEach(function(key) {
      if (key.toLowerCase() === lower) { delete headers[key]; }
    });
  }

  // A header given null or undefined is not sent, as under Bruno.
  function hasValue(value) { return value !== null && value !== undefined; }

  function currentHeaders() {
    var headers = __reqMutations.replaceHeaders ? {} : Object.assign({}, __reqData.headers);
    (__reqMutations.deletedHeaders || []).forEach(function(name) { dropHeader(headers, name); });
    var changed = __reqMutations.headers || {};
    Object.keys(changed).forEach(function(name) {
      dropHeader(headers, name);
      headers[name] = changed[name];
    });
    return headers;
  }

  function current(name) {
    return __reqMutations[name] !== undefined ? __reqMutations[name] : __reqData[name];
  }

  // The body as Bruno's req.body holds it: parsed when the request says it is
  // JSON, and the text itself when it is not JSON or does not parse.
  function parsedBody() {
    var body = current('body');
    var headers = currentHeaders();
    var type = headers['Content-Type'] || headers['content-type'] || '';
    if (typeof body !== 'string' || String(type).indexOf('json') < 0) { return body; }
    try { return JSON.parse(body); } catch (e) { return body; }
  }

  // The properties are a view: assigning to one changes nothing that is sent.
  function refresh() {
    req.url = current('url');
    req.method = current('method');
    req.timeout = current('timeout');
    req.headers = currentHeaders();
    req.body = parsedBody();
  }

  function record(name, value) {
    __reqMutations[name] = value;
    refresh();
  }

  // The sandbox has no URL class, so a URL is taken apart here, with the
  // normalisations URL applies: lower-case host, no default port, dot segments
  // resolved, unsafe characters escaped. Text that is not an absolute URL has
  // no parts, which is what Bruno answers for it too. The host is
  // reported as written: not in the xn-- form of a name outside ASCII, nor in
  // the long form of a shortened IP address.
  var DEFAULT_PORTS = { http: '80', https: '443', ws: '80', wss: '443' };

  function escapeUnsafe(text, unsafe) {
    return text.replace(unsafe, function(character) {
      try { return encodeURIComponent(character); } catch (e) { return '%EF%BF%BD'; }
    });
  }

  function resolveDots(path) {
    var out = [];
    var segments = path.split('/').slice(1);
    segments.forEach(function(segment, index) {
      var plain = segment.replace(/%2e/gi, '.');
      var last = index === segments.length - 1;
      if (plain === '..') { out.pop(); }
      if (plain !== '.' && plain !== '..') { out.push(segment); } else if (last) { out.push(''); }
    });
    return '/' + out.join('/');
  }

  function urlParts() {
    var match = /^(https?|wss?):[\\/]{2}([^\\/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(
      String(current('url')).replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '')
    );
    if (!match) { return null; }
    var authority = match[2].slice(match[2].lastIndexOf('@') + 1).toLowerCase();
    var split = /^(\[[0-9a-f:.]+\]|[^\x00-\x20\x7f:<>^|%\[\]]+)(?::(\d*))?$/.exec(authority);
    if (!split || Number(split[2]) > 65535) { return null; }
    var port = split[2] ? String(Number(split[2])) : '';
    if (port === DEFAULT_PORTS[match[1].toLowerCase()]) { port = ''; }
    return {
      host: split[1] + (port ? ':' + port : ''),
      path: resolveDots(escapeUnsafe(
        match[3].replace(/\\/g, '/') || '/',
        /[\ud800-\udbff][\udc00-\udfff]|[^\x21\x24-\x3b\x3d\x40-\x5d\x5f\x61-\x7a\x7c\x7e]/g
      )),
      query: escapeUnsafe(
        match[4] || '',
        /[\ud800-\udbff][\udc00-\udfff]|[^\x21\x24-\x26\x28-\x3b\x3d\x3f-\x7e]/g
      ).replace(/'/g, '%27')
    };
  }

  function urlPart(name) {
    var parts = urlParts();
    return parts ? parts[name] : '';
  }

  req.getUrl = function() { return current('url'); };
  req.getHost = function() { return urlPart('host'); };
  req.getPath = function() { return urlPart('path'); };
  req.getQueryString = function() { return urlPart('query'); };
  req.getMethod = function() { return current('method'); };
  req.getHeaders = function() { return currentHeaders(); };
  req.getHeader = function(name) {
    var value = currentHeaders()[name];
    return value !== undefined ? value : null;
  };
  req.getBody = function() { return current('body'); };
  req.getTimeout = function() { return current('timeout'); };
  req.getName = function() { return __reqData.name; };
  req.getTags = function() { return (__reqData.tags || []).slice(); };
  req.getAuthMode = function() { return __reqData.authMode || 'none'; };
  // The value Bruno's command-line runner reports: a run here is the same kind
  // of run, with no app around it.
  req.getExecutionMode = function() { return 'cli'; };
  req.getPathParams = function() {
    return (__reqData.pathParams || []).map(function(param) { return Object.assign({}, param); });
  };

  req.setUrl = function(url) { record('url', url); };
  req.setMethod = function(method) { record('method', method); };
  req.setBody = function(body) { record('body', body); };
  req.setTimeout = function(timeout) { record('timeout', timeout); };
  req.setMaxRedirects = function(maxRedirects) { record('maxRedirects', maxRedirects); };
  req.setHeader = function(name, value) {
    if (!hasValue(value)) { req.deleteHeader(name); return; }
    var changed = __reqMutations.headers || {};
    dropHeader(changed, name);
    changed[name] = value;
    record('headers', changed);
  };
  req.setHeaders = function(given) {
    var headers = given || {};
    var replacement = {};
    Object.keys(headers).forEach(function(name) {
      if (hasValue(headers[name])) { replacement[name] = headers[name]; }
    });
    // Earlier removals stay: on a gRPC or WebSocket request they may name a
    // credential, which is not part of the set replaced here.
    __reqMutations.replaceHeaders = true;
    record('headers', replacement);
  };
  // The last call wins, so a header set again after this one is sent.
  req.deleteHeader = function(name) {
    if (__reqMutations.headers) { dropHeader(__reqMutations.headers, name); }
    record('deletedHeaders', (__reqMutations.deletedHeaders || []).concat(String(name)));
  };
  req.deleteHeaders = function(names) { names.forEach(req.deleteHeader); };

  req.name = __reqData.name;
  req.tags = req.getTags();
  req.pathParams = req.getPathParams();
  refresh();
})();
`;

export function buildReqScript(request: MockRequestData): string {
  return `\nvar __reqData = JSON.parse(${JSON.stringify(JSON.stringify(request))});${SANDBOX_REQ_LIB}`;
}

/**
 * A url, method or header value as text, or undefined if it has no sensible text
 * form. Numbers and booleans are stringified the way the transport would
 * stringify them; objects and arrays are refused, since "[object Object]" on the
 * wire is never what the script meant.
 */
function asTextValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** A count or a delay, also when written as text. Anything else is no value at all. */
function asNumber(value: unknown): number | undefined {
  const text = asTextValue(value);
  const number = Number(text);
  return text === undefined || text.trim() === '' || !Number.isFinite(number) ? undefined : number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Best-effort read of the request mutations a pre-request script recorded.
 *
 * The sibling of extractBruVars, and security-critical for the same reason:
 * __reqMutations is an ordinary sandbox global, so a script can replace it with
 * an object whose `url` is a getter, or with a Proxy. Reading the object out and
 * touching its properties on the host would run that code on the HOST stack,
 * after runInContext returned and the V8 interrupt behind the timeout was
 * disarmed; a spinning getter would then hang the process with nothing able to
 * stop it. So the serialisation happens in-context, under the timeout, and only
 * a JSON string crosses back.
 *
 * Only the fields the caller acts on are copied across, each in the type it is
 * used as. A script that hands back a hostile shape loses those mutations rather
 * than passing something unexpected to the request builder. Same on every
 * failure path: no tracker, an unserialisable tracker, or a throw all yield no
 * mutations.
 */
export function extractReqMutations(context: vm.Context, timeout: number): RequestMutations {
  let raw: unknown;
  try {
    raw = readSandboxJson(context, '__reqMutationsJson()', timeout);
  } catch {
    return {};
  }
  if (!isRecord(raw)) return {};

  const url = asTextValue(raw.url);
  const method = asTextValue(raw.method);
  const timeoutMs = asNumber(raw.timeout);
  const maxRedirects = asNumber(raw.maxRedirects);
  return {
    ...(url !== undefined ? { url } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    ...(maxRedirects !== undefined ? { maxRedirects } : {}),
    ...(isRecord(raw.headers) ? { headers: textHeaders(raw.headers) } : {}),
    ...(raw.replaceHeaders === true ? { replaceHeaders: true } : {}),
    ...(Array.isArray(raw.deletedHeaders)
      ? { deletedHeaders: raw.deletedHeaders.filter((name) => typeof name === 'string') }
      : {}),
    ...('body' in raw ? { body: raw.body } : {}),
  };
}

/**
 * Rebuilt key by key, skipping __proto__, so the header map handed onward cannot
 * carry a prototype into whatever the caller merges it with.
 */
function textHeaders(raw: Record<string, unknown>): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const text = asTextValue(value);
    if (key !== '__proto__' && text !== undefined) {
      headers[key] = text;
    }
  }
  return headers;
}
