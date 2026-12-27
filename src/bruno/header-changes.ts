import type { HeaderChanges } from './types.js';

/**
 * Apply what a script asked for to the headers a request is about to send.
 *
 * Names match whatever their case, as they do on the wire: `content-type` set
 * over an authored `Content-Type` replaces it, where two entries in the map
 * would go out as one field holding both values.
 *
 * Changes `headers` in place, because a request's options already point at it.
 */
export function applyHeaderChanges(headers: Record<string, string>, changes: HeaderChanges): void {
  const changed = Object.entries(changes.headers ?? {});
  const dropped = new Set(
    [...(changes.deletedHeaders ?? []), ...changed.map(([name]) => name)]
      .map((name) => name.toLowerCase()),
  );
  for (const name of Object.keys(headers)) {
    if (changes.replaceHeaders === true || dropped.has(name.toLowerCase())) delete headers[name];
  }
  Object.assign(headers, Object.fromEntries(changed));
}

/**
 * The headers of a request whose auth is put on after its script: its own, then
 * auth's, then what the script changed. That is any auth of a gRPC or WebSocket
 * request, and the oauth2 token of an HTTP one.
 *
 * The script was never shown the headers of that auth.
 * Replacing the whole set therefore replaces the request's own and keeps the
 * credential; removing one by name still removes it.
 */
export function transportHeaders(
  own: Record<string, string>,
  auth: Record<string, string>,
  { replaceHeaders, ...changes }: HeaderChanges = {},
): Record<string, string> {
  const headers = { ...(replaceHeaders === true ? {} : own), ...auth };
  applyHeaderChanges(headers, changes);
  return headers;
}
