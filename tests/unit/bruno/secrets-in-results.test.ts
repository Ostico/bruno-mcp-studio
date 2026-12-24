/**
 * An error must not repeat a credential.
 *
 * `fetch` refuses a header value with a line break by quoting the whole value,
 * and `JSON.parse` quotes the text around the fault. Both run after variables
 * are filled in, so what they quote can be a secret, and the error goes back to
 * the caller. A secret pasted with a line break, or a placeholder left without
 * quotes in a JSON text, is enough.
 */
import * as fs from 'node:fs/promises';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { checkedFetch } from '../../../src/bruno/checked-fetch';
import { describeJsonParseFailure, describeJsonSyntaxError } from '../../../src/bruno/json-body';
import { validateUrl } from '../../../src/bruno/url-validator';
import { crashedRequestResult, skippedRequestResult } from '../../../src/bruno/run-result-builders';

jest.mock('node:fs/promises');
const mockedFs = jest.mocked(fs);

jest.mock('../../../src/bruno/url-validator', () => ({
  validateUrl: jest.fn().mockReturnValue({ valid: true }),
  ssrfRemediation: jest.fn().mockReturnValue(''),
}));

jest.mock('../../../src/bruno/fetch-dispatcher', () => ({
  buildDispatcher: jest.fn().mockResolvedValue(undefined),
}));

const realFetch = global.fetch;
const mockFetch = jest.fn();
(global as any).fetch = mockFetch;

const SECRET = 'SUPERSECRET';

function okResponse(): Response {
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
}

async function run(content: string, token: string) {
  mockedFs.readdir.mockResolvedValue(
    [{ name: 'R.yml', isFile: () => true, isDirectory: () => false }] as never,
  );
  mockedFs.readFile.mockImplementation(async (path) => {
    if (String(path).endsWith('R.yml')) return content;
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  return RequestExecutor.executeCollection('/c', { variables: { token } });
}

const HTTP = `
info:
  name: R
  type: http
http:
  method: GET
  url: "https://api.example.com/r"
  headers:
    - name: X-Fine
      value: ok
    - name: Authorization
      value: "Bearer {{token}}"
`;

const GRAPHQL = `
info:
  name: R
  type: graphql
graphql:
  method: POST
  url: "https://api.example.com/graphql"
  body:
    query: "{ a }"
    variables: '{"password": {{token}}}'
`;

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => okResponse());
});

describe('a header value that cannot be sent', () => {
  it.each([
    ['a line break', `${SECRET}\nx`],
    ['a NUL', `${SECRET}\0x`],
    ['a character outside Latin-1', `${SECRET}\u2026`],
  ])('fails the request with the name only, for %s', async (_label, token) => {
    const result = await run(HTTP, token);

    expect(result.groups[0]?.results[0]?.error).toContain('the value of header "Authorization"');
    expect(result.summary.failed).toBe(1);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('still sends a value with a line break at its end, which fetch removes', async () => {
    const result = await run(HTTP, `${SECRET}\n`);

    expect(result.groups[0]?.results[0]?.error).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('leaves the error of an invalid name as it is', () => {
    const send = checkedFetch(mockFetch as unknown as typeof fetch);

    return expect(send('https://api.example.com', { headers: { 'bad name': SECRET } }))
      .rejects.toThrow(/"bad name" is an invalid header name/);
  });

  it('leaves a URL that does not parse to fetch', async () => {
    const send = checkedFetch(mockFetch as unknown as typeof fetch);
    await send('not a url', { headers: {} });

    expect(mockFetch).toHaveBeenCalledWith('not a url', { headers: {} });
  });
});

describe('a URL with a user name or password in it', () => {
  const REFUSED = 'the URL holds a user name or password';
  const withUrl = (url: string) => HTTP.replace('https://api.example.com/r', url);

  // The real fetch, because the text it writes is what must not come back.
  beforeEach(() => {
    mockFetch.mockImplementation(realFetch);
  });

  it.each([
    'https://u:{{token}}@api.example.com/r',
    'https://{{token}}@api.example.com/r',
    'https://:{{token}}@api.example.com/r',
  ])(
    'fails the request without repeating it, for %s', async (url) => {
      const result = await run(withUrl(url), SECRET);

      expect(result.groups[0]?.results[0]?.error).toContain(REFUSED);
      expect(JSON.stringify(result)).not.toContain(SECRET);
    },
  );

  it('fails a redirect to one', async () => {
    mockFetch.mockImplementationOnce(async () => new Response(null, {
      status: 302, headers: { location: `https://u:${SECRET}@api.example.com/next` },
    }));
    const result = await run(HTTP, 'fine');

    // The server wrote that URL: the message must not read as a fault in the request's own.
    expect(result.groups[0]?.results[0]?.error).toBe(
      'Redirect to https://api.example.com/next blocked: the server put a user name or password in the address, '
        + 'and a request cannot be sent to such a URL',
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('fails an oauth2 token request to one', async () => {
    const result = await run(`${HTTP}  auth:
    type: oauth2
    grantType: client_credentials
    accessTokenUrl: "https://u:{{token}}@login.example.com/token"
    clientId: id
    clientSecret: other
`, SECRET);

    expect(result.groups[0]?.results[0]?.error).toContain(REFUSED);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe('the URL of a result', () => {
  const withUrl = (url: string, settings = '') => HTTP.replace('https://api.example.com/r', url) + settings;

  // A settings block turns URL encoding on, which rewrites the `@` before the URL is shown.
  it.each(['', 'settings:\n  timeout: 1000\n', 'settings:\n  encodeUrl: false\n'])(
    'never shows a password the parser stumbles on, with %j', async (settings) => {
      for (const token of ['SUPER/SECRET', 'SUPER?SECRET', 'SUPER#SECRET', SECRET]) {
        for (const url of ['https://u:{{token}}@h.example.com/p', 'u:{{token}}@h.example.com/p', '{{scheme}}://u:{{token}}@h.example.com/p']) {
          const result = await run(withUrl(url, settings).replace('Bearer {{token}}', 'x'), token);

          expect(JSON.stringify(result)).not.toMatch(/SUPER|SECRET/);
          expect(result.groups[0]?.results[0]?.url).toContain('h.example.com');
        }
      }
    },
  );

  it.each(['auth[token]', 'api key'])('masks the api key sent as the parameter %j', async (key) => {
    const auth = `  auth:
    type: apikey
    key: "${key}"
    value: "{{token}}"
    placement: queryparams
`;
    for (const settings of ['', 'settings:\n  timeout: 1000\n']) {
      const result = await run(HTTP.replace('Bearer {{token}}', 'x') + auth + settings, SECRET);

      expect(mockFetch.mock.lastCall[0]).toContain(SECRET);
      expect(result.groups[0]?.results[0]).toMatchObject({ status: 200, url: expect.stringMatching(/=REDACTED$/) });
      expect(JSON.stringify(result)).not.toContain(SECRET);
    }
  });

  it('masks the parameter of an api key in the address of a blocked redirect', async () => {
    jest.mocked(validateUrl).mockResolvedValueOnce({ valid: true }).mockResolvedValueOnce({ valid: false, reason: 'no' });
    mockFetch.mockImplementationOnce(async () => new Response(null, {
      status: 302, headers: { location: `https://other.example.com/?custkey=${SECRET}` },
    }));
    const result = await run(`${HTTP}  auth:
    type: apikey
    key: custkey
    value: other
    placement: queryparams
`, 'fine');

    expect(result.groups[0]?.results[0]?.error)
      .toBe('Redirect to https://other.example.com/?custkey=REDACTED blocked: no');
  });
});

describe('a request the run skips', () => {
  const skippedUrl = (http: object) => skippedRequestResult(
    { filePath: '/c/R.yml', yaml: { info: { name: 'R', type: 'http' }, http } } as never, 'bail',
  ).url;

  it.each([
    [`https://u:${SECRET}@api.example.com/{{id}}`, undefined],
    [`https://api.example.com/r?token=${SECRET}`, 'inherit'],
    [`https://api.example.com/r?custkey=${SECRET}`, { type: 'apikey', key: 'custkey' }],
    // What reading a `.bru` file gives.
    [`https://api.example.com/r?custkey=${SECRET}`, { type: 'api-key', key: 'custkey' }],
  ])('shows %s without the credential', (url, auth) => {
    expect(skippedUrl({ method: 'GET', url, auth })).not.toContain(SECRET);
  });

  it.each([
    [{ type: 'apikey' }],
    [{ type: 'bearer', key: 'custkey' }],
  ])('masks no other parameter for %j', (auth) => {
    const url = 'https://api.example.com/r?custkey=1';
    expect(skippedUrl({ method: 'GET', url, auth })).toBe(url);
  });

  it('is masked in a request that crashed too', () => {
    const { url } = crashedRequestResult(
      { filePath: '/c/R.yml', yaml: { info: { name: 'R', type: 'http' }, http: { method: 'GET', url: `https://u:${SECRET}@h/` } } } as never,
      new Error('x'),
    );
    expect(url).toBe('https://h/');
  });
});

describe('a JSON text that does not parse', () => {
  it.each([
    ['['.repeat(200_000), 'syntax error'],
    ['['.repeat(200_000) + ']'.repeat(200_000), undefined],
  ])('tells a broken text nested too deep from a valid one', (text, problem) => {
    expect(describeJsonSyntaxError(text)).toBe(problem);
  });

  it('gives the position in the GraphQL variables, not the text', async () => {
    const result = await run(GRAPHQL, SECRET);

    const reported = JSON.stringify(result);
    expect(reported).toContain('Failed to parse GraphQL variables: InvalidSymbol at offset 13');
    // The start is enough to give it away: the quote is cut to a few characters.
    expect(reported).not.toContain(SECRET.slice(0, 4));
  });

  it('counts a comment as an error, as JSON.parse does', () => {
    expect(describeJsonParseFailure('{"a": 1 /* note */}')).toBe('InvalidCommentToken at offset 8');
  });

  it('still says something about a text it finds no fault in', () => {
    expect(describeJsonParseFailure('{"a": 1}')).toBe('syntax error');
  });

  it('survives a text nested too deep to read', () => {
    expect(describeJsonParseFailure('['.repeat(200_000))).toBe('syntax error');
  });
});
