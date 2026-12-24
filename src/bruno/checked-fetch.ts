/**
 * `fetch`, with its own words for two requests it refuses.
 *
 * Its error for a header value it cannot send quotes the value, and the one for a
 * URL with a user name or password in it quotes the URL. Both come after variables
 * are filled in, and the error goes back to the caller, so a credential would go
 * with it. Nothing is refused here that `fetch` would have sent.
 */
type Send = (url: string, init: RequestInit) => Promise<Response>;

export function checkedFetch(send: typeof fetch): Send {
  return async (url, init) => {
    if (holdsUserinfo(url)) {
      throw new Error(
        'the URL holds a user name or password, and a request cannot be sent to such a URL; use basic auth instead',
      );
    }
    // Every caller builds its headers as a plain record.
    for (const [name, value] of Object.entries(init.headers as Record<string, string>)) {
      // Outside the try: an invalid name is reported as it is.
      const probe = new Headers([[name, '']]);
      try {
        probe.set(name, value);
      } catch {
        throw new Error(
          `the value of header "${name}" holds a line break or another character that cannot be sent`,
        );
      }
    }
    return send(url, init);
  };
}

/** Whether `fetch` would refuse this URL for the user name or password in it. */
export function holdsUserinfo(url: string): boolean {
  // One that does not parse is for the caller's own check, or for `fetch`, to refuse.
  if (!URL.canParse(url)) return false;
  const { username, password } = new URL(url);
  return username !== '' || password !== '';
}
