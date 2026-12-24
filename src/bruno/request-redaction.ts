/**
 * Keeping credentials out of two places they must never reach: the values
 * reported back to the caller, and a redirect hop to a different origin.
 *
 * Both halves are about the same class of secret — a token substituted out of an
 * environment file — leaking by a route nobody looks at. A URL is echoed in
 * `result.url` and in every error message; a header survives a 302 to whatever
 * host the target names.
 *
 * Extracted from request-executor.ts, which crossed the repo-wide max-lines
 * ceiling.
 */

/** Query-parameter names whose values are masked before a URL is shown to the caller. */
const SECRET_QUERY_PARAMS = new Set([
  'key', 'api-key', 'apikey', 'api_key', 'x-api-key',
  'token', 'access_token', 'refresh_token', 'id_token', 'api_token', 'apitoken',
  'secret', 'client_secret', 'password', 'pwd', 'passwd',
  'auth', 'authorization', 'sig', 'signature', 'session', 'sessionid',
]);

/** A value nothing was filled into, also after `settings.encodeUrl` encoded it. */
const PLACEHOLDER = /^(?:\{\{[^{}]*\}\}|%7B%7B[^{}%]*%7D%7D)$/i;

/** A user name, a password, or both, that nothing was filled into. */
const PLACEHOLDER_USERINFO = /^(?:\{\{[^{}]*\}\})?:?(?:\{\{[^{}]*\}\})?$/;

/**
 * Schemes in front of the last one. `settings.encodeUrl` puts `http://` before a
 * scheme it does not recognise, and the parser then reads that scheme as the host.
 * A scheme holds no colon: in `u:se://cret@host` those are a user name and a password.
 */
const EARLIER_SCHEMES = /^(?:[^/\\?#@:]*:\/{2,})*(?=[^/\\?#@:]*:\/{2,})/;

/**
 * What comes before the host: anything with `://`, then the ways to misspell that.
 * A path can start with two slashes too, so without a colon or a known scheme it
 * counts only when a `user:` follows. That is looked for once, after all the
 * slashes: from each of them, a long run of backslashes takes seconds.
 */
const BEFORE_HOST = new RegExp([
  '[^/\\\\?#@:]*:[/\\\\]{2,}',
  '[a-z][a-z0-9+.-]*:[/\\\\]',
  '(?:https?|wss?):',
  '(?:https?|wss?|grpcs?);?[/\\\\]{2,}',
  '(?:\\{\\{[^{}]*\\}\\}[/\\\\]{2,}|[/\\\\]+)(?![/\\\\])(?=[^/?#@]*:)',
].map((form) => `^${form}`).join('|'), 'i');

/**
 * Redact secrets from a URL before it is returned to the caller or embedded in
 * an error message. A query api-key or userinfo
 * (`https://user:pass@host`) substituted from an env file must not cross back
 * over the MCP boundary. Userinfo is stripped; the values of known
 * secret-bearing query parameters are masked. When there is nothing sensitive
 * the input is returned byte-for-byte (so ordinary reported URLs are unchanged),
 * and a `{{placeholder}}` stays, which names a variable instead of repeating one.
 *
 * Works on the text and never on a parsed URL. The URLs a refusal reports are often
 * the ones the parser cannot read: a variable left without a value, or a password
 * with a `/` in it, with the other secrets already filled in.
 *
 * One case cannot be told apart: in `https://u:12/x@host` the parser, and so the
 * request, sees the host `u` and the port 12. Such a URL is shown as it is.
 *
 * `extraSecretNames` are additional parameter names to mask, matched
 * case-insensitively like the built-in set. An api-key auth block names its own
 * query parameter and that name is usually NOT one of the well-known ones, so
 * without passing it here the credential the request actually sent is the one
 * secret the redactor cannot see.
 */
export function redactUrl(raw: string, extraSecretNames: readonly string[] = []): string {
  // The URL parser skips these, so they must not hide a scheme or a name here.
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/^[\0-\x20]+|[\t\r\n]/g, '');
  const secretNames = new Set([...SECRET_QUERY_PARAMS, ...extraSecretNames.map(n => n.toLowerCase())]);
  // Parameters first, or the `@` in a token would read as the end of a password;
  // but only from where they can start, or `&token=` in a password would hide the
  // `@` after it. Then the whole text: a `?` in a password can hide a parameter.
  const start = text.search(/[?#]/);
  const first = start === -1 ? text : text.slice(0, start) + maskParameters(text.slice(start), secretNames);
  const masked = maskEncodedFragment(maskParameters(maskUserinfo(first), secretNames), secretNames);
  return masked === text ? raw : masked;
}

function maskUserinfo(text: string): string {
  const earlier = EARLIER_SCHEMES.exec(text)?.[0] ?? '';
  const url = text.slice(earlier.length);
  const before = earlier + (BEFORE_HOST.exec(url)?.[0] ?? '');
  const rest = text.slice(before.length);
  // Only the schemes of the web read a backslash as a slash.
  const authority = rest.split(/^(?:http|ws)s?:/i.test(url) ? /[/\\?#]/ : /[/?#]/, 1)[0]!;

  const inAuthority = endOfLastAt(authority);
  if (inAuthority > 0) {
    const userinfo = authority.slice(0, inAuthority).replace(/(?:@|%40)$/, '');
    return PLACEHOLDER_USERINFO.test(userinfo) ? text : before + rest.slice(inAuthority);
  }
  // `u:se/cret@host`: the password ended the authority early, and what is left of
  // it stands where a port would. The mark says that something is missing.
  const later = endOfLastAt(rest);
  return later === 0 || isHost(authority) ? text : `${before}REDACTED@${rest.slice(later)}`;
}

/** The index after the last `@`, or 0. `settings.encodeUrl` can have encoded it. */
function endOfLastAt(text: string): number {
  const encoded = text.lastIndexOf('%40');
  return Math.max(text.lastIndexOf('@') + 1, encoded === -1 ? 0 : encoded + 3);
}

/** Whether an authority is a host alone, or one with a port or a variable for it. */
function isHost(authority: string): boolean {
  const [host, port] = authority.replace(/^\[[^\]]*\]/, 'ipv6').split(/(?::|%3A)(.*)/is);
  if (port === undefined) return true;
  if (host === '') return false;
  if (/\{\{|%7B%7B/i.test(port)) return /^(?:\d|\{\{[^{}]*\}\}|%7B%7B[^{}%]*%7D%7D)+$/i.test(port);
  return /^\d*$/.test(port) && Number(port) <= 65535;
}

function maskParameters(text: string, secretNames: ReadonlySet<string>): string {
  let lastIsSecret = false;
  const mask = (part: string): string => part.replace(
    /([?&#])([^=?&#]*)=([^&#]*)/g,
    (pair, mark: string, name: string, value: string) => {
      lastIsSecret = isSecretName(name, secretNames) && !PLACEHOLDER.test(value);
      return lastIsSecret ? `${mark}${name}=REDACTED` : pair;
    },
  );
  const hash = text.indexOf('#');
  if (hash === -1) return mask(text);
  const shown = mask(text.slice(0, hash));
  // A `#` right after a secret can be part of it. The value alone does not tell: a
  // parameter that is no secret can have the text REDACTED too.
  return shown + (lastIsSecret && shown.endsWith('=REDACTED') ? '#REDACTED' : mask(text.slice(hash)));
}

/** `settings.encodeUrl` encodes a name that was already encoded, so it is decoded twice. */
function isSecretName(name: string, secretNames: ReadonlySet<string>): boolean {
  const decode = (text: string): string => [...new URLSearchParams(`${text}=`).keys()][0] ?? '';
  const once = decode(name);
  return [once, decode(once)].some((decoded) => secretNames.has(decoded.toLowerCase()));
}

/** `settings.encodeUrl` makes a fragment a part of the path, or of the last value. */
function maskEncodedFragment(text: string, secretNames: ReadonlySet<string>): string {
  return text.replace(
    /(%23|%26)((?:[^&#%=]|%(?!23|26|3D))*)(%3D|=)([^&#%]*(?:%(?!26)[^&#%]*)*)/gi,
    (pair, mark: string, name: string, equals: string, value: string) =>
      isSecretName(name, secretNames) && !PLACEHOLDER.test(value) ? `${mark}${name}${equals}REDACTED` : pair,
  );
}

/**
 * Append a query-placed credential to a URL.
 *
 * Uses `URL.searchParams.set`, which is what Bruno itself does for a
 * `queryparams`-placed api-key: it survives a fragment (string concatenation put
 * the parameter *inside* the `#fragment`, so the credential never reached the
 * server) and it replaces a stale parameter of the same name instead of sending
 * two.
 *
 * A URL with no scheme cannot be parsed at this stage — the executor only
 * prefixes one later, if `settings.encodeUrl` is on — so concatenation remains
 * the path for that case rather than dropping the credential.
 */
export function appendQueryCredential(url: string, key: string, value: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set(key, value);
    return u.toString();
  } catch {
    return (
      url +
      (url.includes('?') ? '&' : '?') +
      `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
    );
  }
}

/** Credential headers always dropped on a cross-origin redirect, in addition to the request's own auth headers. */
const CROSS_ORIGIN_STRIP_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

/**
 * Drop credential-bearing headers when a redirect crosses to a different origin
 *. Real fetch() strips these on a cross-origin redirect; the
 * manual redirect loop must do the same, or a target that 302s to an attacker
 * hands it the caller's Authorization / api-key / cookies. `authHeaderNames`
 * are the header names auth was actually applied to, so a caller-named api-key
 * header (e.g. X-Api-Key) is stripped too — not just the standard set.
 */
export function stripCredentialHeaders(
  headers: Record<string, string>,
  authHeaderNames: string[],
): Record<string, string> {
  const deny = new Set([
    ...CROSS_ORIGIN_STRIP_HEADERS,
    ...authHeaderNames.map(n => n.toLowerCase()),
  ]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!deny.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}
