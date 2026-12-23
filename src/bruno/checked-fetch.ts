/**
 * `fetch`, with its own words for two requests it refuses.
 *
 * Its error for a header value it cannot send quotes the value, and the one for a
 * URL with a user name or password in it quotes the URL. Both come after variables
 * are filled in, and the error goes back to the caller, so a credential would go
 * with it. Nothing is refused here that `fetch` would have sent.
 */
export function checkedFetch(send: typeof fetch): typeof fetch {
  return (input, init) => {
    // One that does not parse is for the caller's own check, or for `fetch`, to refuse.
    const url = URL.canParse(String(input)) ? new URL(String(input)) : undefined;
    if (url?.username || url?.password) {
      throw new Error(
        'the URL holds a user name or password, and a request cannot be sent to such a URL; use basic auth instead',
      );
    }
    for (const [name, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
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
    return send(input, init);
  };
}
