/**
 * Fetching an OAuth2 access token for the grants a headless server can run.
 *
 * The token endpoint is an outbound request to a URL that comes out of the
 * collection, so most of what matters here is what gets sent and what happens
 * when the answer is not a token — including the SSRF gate, which the request
 * path enforces and which this must not be a way around.
 */
import {
  fetchAccessToken,
  createTokenCache,
  isAutomatableGrant,
  resolveOAuth2,
} from '../../../src/bruno/auth-oauth2';
import type { YamlRequest } from '../../../src/bruno/types';
import type { RootChain } from '../../../src/bruno/collection-roots';
import { validateUrl } from '../../../src/bruno/url-validator';
import { buildDispatcher } from '../../../src/bruno/fetch-dispatcher';

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockResolvedValue({ valid: true }),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

jest.mock('../../../src/bruno/fetch-dispatcher', () => ({ buildDispatcher: jest.fn() }));

const mockedValidate = jest.mocked(validateUrl);
const mockedBuildDispatcher = jest.mocked(buildDispatcher);

function tokenResponse(body: unknown, status = 200): Response {
  return {
    status,
    ok: status < 400,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

const config = {
  grantType: 'client_credentials',
  accessTokenUrl: 'https://idp.test/token',
  clientId: 'id',
  clientSecret: 'secret',
  scope: 'read',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedValidate.mockResolvedValue({ valid: true } as never);
});

describe('which grants can run without a browser', () => {
  it.each(['client_credentials', 'password'])('accepts %s', (grant) => {
    expect(isAutomatableGrant(grant)).toBe(true);
  });

  it.each(['authorization_code', 'implicit', undefined])('refuses %s', (grant) => {
    expect(isAutomatableGrant(grant)).toBe(false);
  });
});

describe('fetching a token', () => {
  it('posts a form-encoded client_credentials grant and returns the token', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));

    const result = await fetchAccessToken(config, fetchFn as never, createTokenCache());

    expect(result).toEqual({ token: 'AT' });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('https://idp.test/token');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const body = new URLSearchParams(init.body as string);
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('client_id')).toBe('id');
    expect(body.get('client_secret')).toBe('secret');
    expect(body.get('scope')).toBe('read');
  });

  it('sends the resource owner credentials for a password grant', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));

    await fetchAccessToken(
      { ...config, grantType: 'password', username: 'u', password: 'p' },
      fetchFn as never,
      createTokenCache(),
    );

    const body = new URLSearchParams(fetchFn.mock.calls[0][1].body as string);
    expect(body.get('username')).toBe('u');
    expect(body.get('password')).toBe('p');
  });

  it('moves the client credentials to a Basic header when asked, and out of the body', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));

    await fetchAccessToken(
      { ...config, credentialsPlacement: 'basic_auth_header' },
      fetchFn as never,
      createTokenCache(),
    );

    const [, init] = fetchFn.mock.calls[0];
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('id:secret').toString('base64')}`);
    // Sending them twice is what a provider rejects as an invalid_client.
    expect(new URLSearchParams(init.body as string).get('client_secret')).toBeNull();
  });

  it('fetches once for repeated requests that want the same token', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));
    const cache = createTokenCache();

    await Promise.all([
      fetchAccessToken(config, fetchFn as never, cache),
      fetchAccessToken(config, fetchFn as never, cache),
    ]);
    await fetchAccessToken(config, fetchFn as never, cache);

    // A run of forty requests should not look like forty logins to a provider
    // that rate-limits token issuance.
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('keeps tokens for different scopes apart', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));
    const cache = createTokenCache();

    await fetchAccessToken(config, fetchFn as never, cache);
    await fetchAccessToken({ ...config, scope: 'write' }, fetchFn as never, cache);

    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('refuses a token endpoint the SSRF gate blocks', async () => {
    // Without this the token URL is a way to reach link-local metadata that the
    // request path already closes, with the response readable via the warning.
    mockedValidate.mockResolvedValue({ valid: false, reason: 'link-local address' } as never);
    const fetchFn = jest.fn();

    const result = await fetchAccessToken(
      { ...config, accessTokenUrl: 'http://169.254.169.254/token' },
      fetchFn as never,
      createTokenCache(),
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.token).toBeUndefined();
    expect(result.error).toContain('link-local address');
  });

  it('reports rather than throws when the endpoint is unreachable', async () => {
    const fetchFn = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await fetchAccessToken(config, fetchFn as never, createTokenCache());

    expect(result.error).toContain('ECONNREFUSED');
    expect(result.token).toBeUndefined();
  });

  it('reports a non-JSON body with its status', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse('<html>gateway timeout</html>', 504));

    const result = await fetchAccessToken(config, fetchFn as never, createTokenCache());

    expect(result.error).toContain('504');
    expect(result.error).toContain('not JSON');
  });

  it("quotes the provider's own error when it refuses", async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ error: 'invalid_client' }, 401));

    const result = await fetchAccessToken(config, fetchFn as never, createTokenCache());

    expect(result.error).toContain('invalid_client');
  });

  it('resolves a token for a request whose auth is an automatable grant', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));
    const yaml = { http: { auth: { type: 'oauth2', ...config } } } as unknown as YamlRequest;

    const result = await resolveOAuth2(yaml, undefined, new Map(), createTokenCache(), fetchFn as never);

    expect(result).toEqual({ token: 'AT' });
  });

  it('substitutes placeholders in the oauth2 config', async () => {
    // A client secret belongs in an environment or an injected variable, not in
    // the collection file.
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));
    const yaml = {
      http: { auth: { type: 'oauth2', ...config, clientSecret: '{{secret}}' } },
    } as unknown as YamlRequest;

    await resolveOAuth2(
      yaml, undefined, new Map([['secret', 'resolved']]), createTokenCache(), fetchFn as never,
    );

    expect(new URLSearchParams(fetchFn.mock.calls[0][1].body).get('client_secret')).toBe('resolved');
  });

  it.each(['header', 'query', 'body'])('leaves out a %s parameter whose name comes out empty', async (sendIn) => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));
    const place = { header: 'headers', query: 'queryparams', body: 'body' }[sendIn];
    const parameter = (name: string) => ({ name, value: 'v', sendIn: place, enabled: true });
    const yaml = {
      info: { name: 'r', type: 'http' },
      http: {
        method: 'GET', url: 'https://api.test',
        auth: { type: 'oauth2', ...config, additionalParameters: { token: [parameter('{{none}}'), parameter('kept')] } },
      },
    } as unknown as YamlRequest;

    expect(await resolveOAuth2(yaml, undefined, new Map([['none', '']]), createTokenCache(), fetchFn as never))
      .toEqual({ token: 'AT' });
    const [url, { headers, body }] = fetchFn.mock.calls[0];
    const names = [...new URL(url).searchParams.keys(), ...Object.keys(headers), ...new URLSearchParams(body).keys()];
    expect(names).toContain('kept');
    expect(names).not.toContain('');
  });

  it('resolves inherit against the collection root, like every other mode', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));
    const yaml = { http: { auth: 'inherit' } } as unknown as YamlRequest;
    const chain = { auth: { type: 'oauth2', ...config } } as unknown as RootChain;

    const result = await resolveOAuth2(yaml, chain, new Map(), createTokenCache(), fetchFn as never);

    expect(result).toEqual({ token: 'AT' });
  });

  it.each([
    ['no auth at all', undefined],
    ['a bearer token', { type: 'bearer', token: 'T' }],
    ['a browser grant', { type: 'oauth2', grantType: 'authorization_code' }],
    ['inherit with nothing to inherit', 'inherit'],
  ])('costs a request with %s nothing', async (_label, auth) => {
    const fetchFn = jest.fn();
    const yaml = { http: { auth } } as unknown as YamlRequest;

    const result = await resolveOAuth2(yaml, undefined, new Map(), createTokenCache(), fetchFn as never);

    expect(result).toEqual({});
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('reports a missing access token URL instead of fetching undefined', async () => {
    const fetchFn = jest.fn();

    const result = await fetchAccessToken(
      { ...config, accessTokenUrl: undefined },
      fetchFn as never,
      createTokenCache(),
    );

    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.error).toContain('no access token URL');
  });
});

describe('what counts as the same token', () => {
  /**
   * The cache key decides who gets served someone else's bearer token, so the
   * cases below are about identity rather than about caching.
   */
  const fetchTwice = async (
    first: Record<string, string>,
    second: Record<string, string>,
  ): Promise<number> => {
    const cache = createTokenCache();
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 't' }));

    await fetchAccessToken({ ...config, ...first }, fetchFn as unknown as typeof fetch, cache);
    await fetchAccessToken({ ...config, ...second }, fetchFn as unknown as typeof fetch, cache);

    return fetchFn.mock.calls.length;
  };

  it('does not serve one client secret’s token to another', async () => {
    // Two services sharing a clientId and differing only by secret used to
    // collide: the second never contacted the provider and ran on the first
    // one's token, so its assertions passed on a credential it never sent.
    expect(await fetchTwice({ clientSecret: 'SECRET_A' }, { clientSecret: 'SECRET_B' })).toBe(2);
  });

  it('does not serve one password’s token to another', async () => {
    // The rotation case: same username, old and new password. Sharing the
    // token meant a revoked credential kept passing.
    expect(
      await fetchTwice(
        { grantType: 'password', username: 'u', password: 'old' },
        { grantType: 'password', username: 'u', password: 'new' },
      ),
    ).toBe(2);
  });

  it('still shares a token when the credentials are genuinely identical', async () => {
    // The reason the cache exists: forty requests under one identity are one
    // login, not forty, and a provider that rate-limits issuance is ordinary.
    expect(await fetchTwice({}, {})).toBe(1);
  });

  it.each([
    ['a placement left out is the body', {}, { credentialsPlacement: 'body' }, 1],
    ['an unknown placement is the body too', { credentialsPlacement: 'other' }, { credentialsPlacement: 'body' }, 1],
    ['the Basic header is another request', {}, { credentialsPlacement: 'basic_auth_header' }, 2],
    ['a source left out is the access token', {}, { tokenSource: 'access_token' }, 1],
    ['the id token is another token', {}, { tokenSource: 'id_token' }, 2],
  ])('compares what is sent, not how the file spells it: %s', async (_, first, second, requests) => {
    expect(await fetchTwice(first as Record<string, string>, second as Record<string, string>)).toBe(requests);
  });

  it('keeps the secret out of the key itself', async () => {
    // A Map key is legible in a heap dump. The key must depend on the secret
    // without containing it.
    const cache = createTokenCache();
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 't' }));

    await fetchAccessToken(
      { ...config, clientSecret: 'PLAINTEXT_SECRET' },
      fetchFn as unknown as typeof fetch,
      cache,
    );

    expect([...cache.keys()].join('|')).not.toContain('PLAINTEXT_SECRET');
  });
});

describe('how the token request is sent', () => {
  const CHECKED = ['93.184.216.34', '2606:2800:220:1::1'];

  function pinned(fetchFn: jest.Mock) {
    const result = {
      dispatcher: { tag: 'pinned' },
      fetch: fetchFn as unknown as typeof fetch,
      close: jest.fn().mockResolvedValue(undefined),
    };
    mockedValidate.mockResolvedValue({ valid: true, addresses: CHECKED } as never);
    mockedBuildDispatcher.mockResolvedValue(result);
    return result;
  }

  beforeEach(() => mockedBuildDispatcher.mockReset());

  it('connects to the addresses that were checked, not to a second lookup', async () => {
    const pinnedFetch = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));
    const dispatcher = pinned(pinnedFetch);
    const plainFetch = jest.fn();

    const result = await fetchAccessToken(config, plainFetch as never, createTokenCache());

    expect(result).toEqual({ token: 'AT' });
    expect(mockedBuildDispatcher).toHaveBeenCalledWith({}, 'idp.test', CHECKED);
    expect(plainFetch).not.toHaveBeenCalled();
    expect(pinnedFetch.mock.calls[0][1].dispatcher).toBe(dispatcher.dispatcher);
    expect(dispatcher.close).toHaveBeenCalledTimes(1);
  });

  it('sends no dispatcher when there is no address to hold on to', async () => {
    const fetchFn = jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }));

    await fetchAccessToken(config, fetchFn as never, createTokenCache());

    expect(fetchFn.mock.calls[0][1]).not.toHaveProperty('dispatcher');
  });

  it.each([301, 302, 303, 307, 308])('does not follow a %d, and says so', async (status) => {
    const answer = { ...tokenResponse({ access_token: 'AT' }, status), status };
    const dispatcher = pinned(jest.fn().mockResolvedValue(answer));

    const result = await fetchAccessToken(config, jest.fn() as never, createTokenCache());

    expect((dispatcher.fetch as unknown as jest.Mock).mock.calls[0][1].redirect).toBe('manual');
    expect(result).toEqual({
      error:
        `oauth2 token endpoint answered with a redirect (${status}), which is not followed because ` +
        'the client credentials would go with it; set the access token URL to the final address',
    });
    expect(dispatcher.close).toHaveBeenCalledTimes(1);
  });

  it('drops the body of a redirect, also when nothing was pinned', async () => {
    const cancel = jest.fn().mockRejectedValue(new Error('already closed'));
    const fetchFn = jest.fn().mockResolvedValue({ status: 302, body: { cancel } });

    const result = await fetchAccessToken(config, fetchFn as never, createTokenCache());

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(result.error).toContain('answered with a redirect (302)');
  });

  it.each([300, 304, 399, 400])('takes every 3xx, and nothing else, for a redirect: %d', async (status) => {
    pinned(jest.fn().mockResolvedValue(tokenResponse({ access_token: 'AT' }, status)));

    const result = await fetchAccessToken(config, jest.fn() as never, createTokenCache());

    expect(result.token).toBe(status === 400 ? 'AT' : undefined);
  });

  it('gives up after 30 seconds', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const expired = Object.assign(new Error('The operation was aborted due to timeout'), {
      name: 'TimeoutError',
    });
    const dispatcher = pinned(jest.fn().mockRejectedValue(expired));

    const result = await fetchAccessToken(config, jest.fn() as never, createTokenCache());

    expect(timeout).toHaveBeenCalledWith(30_000);
    const [, init] = (dispatcher.fetch as unknown as jest.Mock).mock.calls[0];
    expect(init.signal).toBe(timeout.mock.results[0]!.value);
    expect(result.error).toBe(
      'oauth2 token endpoint gave no complete answer within 30000ms; ' +
        'this limit is fixed, and settings.timeout does not change it',
    );
    expect(dispatcher.close).toHaveBeenCalledTimes(1);
    timeout.mockRestore();
  });

  it('reads at most a megabyte of the answer', async () => {
    const cancel = jest.fn();
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(256 * 1024).fill(0x20));
      },
      cancel,
    });
    pinned(
      jest.fn().mockResolvedValue({ status: 200, ok: true, headers: new Headers(), body: endless }),
    );

    const result = await fetchAccessToken(config, jest.fn() as never, createTokenCache());

    expect(result).toEqual({ error: 'oauth2 token endpoint answered with more than 1048576 bytes' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(sent).toBeLessThan(8);
  });

  it('reports an answer that breaks off half way', async () => {
    const dispatcher = pinned(
      jest.fn().mockResolvedValue({ status: 200, text: () => Promise.reject(new Error('socket hang up')) }),
    );

    const result = await fetchAccessToken(config, jest.fn() as never, createTokenCache());

    expect(result).toEqual({ error: 'oauth2 token request failed: socket hang up' });
    expect(dispatcher.close).toHaveBeenCalledTimes(1);
  });
});
