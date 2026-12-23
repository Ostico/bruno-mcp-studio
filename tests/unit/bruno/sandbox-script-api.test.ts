/**
 * What a script can ask `bru`, `req` and `res`, one sandbox run at a time.
 *
 * Each script writes its answers into one variable as JSON, so what is checked
 * is what came back across the sandbox boundary.
 */
import { TestRunner } from '../../../src/bruno/test-runner';
import type {
  MockRequestData, MockResponseData, ScriptScope, TestRunnerOptions,
} from '../../../src/bruno/types';

const request: MockRequestData = {
  url: 'https://api.test/users/7?full=1',
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Own': 'authored' },
  body: '{"name":"Ada"}',
  name: 'Save user',
  tags: ['smoke', 'users'],
  authMode: 'bearer',
  pathParams: [{ name: 'id', value: '7', type: 'path' }],
  timeout: 1500,
};

const response: MockResponseData = {
  status: 200,
  statusText: 'OK',
  headers: { 'content-type': 'application/json' },
  body: { id: 7 },
  rawBody: '{"id":7}',
  responseTime: 3,
  url: 'https://api.test/after-redirect',
};

const scope: ScriptScope = {
  runtime: { token: 'from-earlier-script' },
  hidden: { token: 'authored-token' },
  collection: { base: 'collection-base', shared: 'collection-shared' },
  folder: { shared: 'folder-shared' },
  request: { shared: 'request-shared' },
  processEnv: { API_KEY: 'from-dot-env' },
  environmentName: 'Staging',
  collectionName: 'Demo API',
  collectionPath: '/work/demo',
};

const seeded: TestRunnerOptions = {
  variables: { token: 'from-earlier-script', shared: 'request-shared', region: 'eu' },
  envVariables: { region: 'eu' },
  scope,
};

const pre = (script: string, options: TestRunnerOptions = seeded, req = request) =>
  TestRunner.runPreRequestScript(script, req, options);

/** The value of an expression inside a pre-request script. */
async function ask(expression: string, options?: TestRunnerOptions, req?: MockRequestData): Promise<unknown> {
  const outcome = await pre(`bru.setVar("out", JSON.stringify({ v: ${expression} }));`, options, req);
  expect(outcome.error).toBeUndefined();
  return JSON.parse(outcome.variables.out as string).v;
}

describe('bru: one variable layer at a time', () => {
  it.each([
    ['bru.getCollectionVar("shared")', 'collection-shared'],
    ['bru.getCollectionVar("token")', undefined],
    ['bru.hasCollectionVar("base")', true],
    ['bru.hasCollectionVar("region")', false],
    ['bru.getAllCollectionVars()', scope.collection],
    ['bru.getFolderVar("shared")', 'folder-shared'],
    ['bru.getRequestVar("shared")', 'request-shared'],
    ['bru.getProcessEnv("API_KEY")', 'from-dot-env'],
    ['bru.getProcessEnv("PATH")', undefined],
    ['bru.getAllEnvVars()', { region: 'eu' }],
    ['bru.getAllVars()', { token: 'from-earlier-script' }],
    ['bru.getVar("shared")', 'request-shared'],
  ])('%s', async (expression, expected) => {
    expect(await ask(expression)).toEqual(expected);
  });

  it('hands out copies, so changing one changes nothing', async () => {
    expect(await ask(`(function () {
      bru.getAllCollectionVars().base = "x"; bru.getAllVars().token = "x"; bru.getAllEnvVars().region = "x";
      return [bru.getCollectionVar("base"), bru.getVar("token"), bru.getEnvVar("region")];
    })()`)).toEqual(['collection-base', 'from-earlier-script', 'eu']);
  });

  it('answers undefined or false when nothing was seeded', async () => {
    expect(await ask(`[bru.hasVar("a"), bru.hasCollectionVar("a"), typeof bru.getCollectionVar("a"),
      typeof bru.getFolderVar("a"), typeof bru.getRequestVar("a"), typeof bru.getProcessEnv("a"),
      typeof bru.getEnvName(), typeof bru.getCollectionName(), typeof bru.cwd()]`, {}))
      .toEqual([false, false, ...Array(7).fill('undefined')]);
  });

  it('does not mistake an inherited property for a variable', async () => {
    expect(await ask('[bru.hasVar("toString"), bru.hasCollectionVar("toString"), bru.hasEnvVar("toString")]'))
      .toEqual([false, false, false]);
    expect(await ask(`["Collection", "Folder", "Request"].map(function (layer) { return typeof bru["get" + layer + "Var"]("constructor"); })
      .concat(typeof bru.getProcessEnv("toString"))`)).toEqual(Array(4).fill('undefined'));
  });
});

describe('bru: where the script runs', () => {
  it.each([
    ['bru.getEnvName()', 'Staging'],
    ['bru.getCollectionName()', 'Demo API'],
    ['bru.cwd()', '/work/demo'],
    ['bru.isSafeMode()', true],
  ])('%s', async (expression, expected) => {
    expect(await ask(expression)).toBe(expected);
  });
});

describe('bru: runtime variables', () => {
  it('hasVar is about what scripts set, not about what files declare', async () => {
    expect(await ask('[bru.hasVar("token"), bru.hasVar("region")]')).toEqual([true, false]);
    expect(await ask('(bru.setVar("region", "us"), bru.hasVar("region"))')).toBe(true);
  });

  it('deleteVar brings the authored value back, and tells the run', async () => {
    const outcome = await pre('bru.deleteVar("token"); bru.setVar("out", bru.getVar("token")); bru.setVar("has", bru.hasVar("token"));');
    expect(outcome.variables).toEqual({ token: null, out: 'authored-token', has: false });
  });

  it('deleteVar undoes a write of the same script', async () => {
    const outcome = await pre('bru.setVar("region", "us"); bru.setVar("region", "ap"); bru.deleteVar("region"); bru.setVar("out", bru.getVar("region"));');
    expect(outcome.variables).toEqual({ region: null, out: 'eu' });
  });

  it('deleteVar on an authored variable does nothing', async () => {
    const outcome = await pre('bru.deleteVar("region"); bru.setVar("out", bru.getVar("region"));');
    expect(outcome.variables).toEqual({ out: 'eu' });
  });

  it('deleteVar leaves no value where nothing was authored', async () => {
    expect(await ask('(bru.setVar("n", 1), bru.deleteVar("n"), typeof bru.getVar("n"))')).toBe('undefined');
  });

  it('deleteAllVars removes every runtime variable and nothing authored', async () => {
    const outcome = await pre('bru.setVar("a", 1); bru.deleteAllVars(); bru.setVar("out", JSON.stringify([bru.getAllVars(), bru.getVar("region")]));');
    expect(outcome.variables).toEqual({ token: null, a: null, out: '[{},"eu"]' });
  });

  it('setVar with undefined removes the older value', async () => {
    const outcome = await pre('bru.setVar("token", undefined);');
    expect(outcome.variables).toEqual({ token: null });
  });

  it('gives a test script the same answers', async () => {
    const outcome = await TestRunner.runScript(
      'test("t", function () { expect(JSON.stringify([bru.getFolderVar("shared"), bru.getEnvName(), bru.hasVar("token")])).to.equal(JSON.stringify(["folder-shared", "Staging", true])); });',
      response,
      seeded,
    );
    expect(outcome.results).toEqual([{ description: 't', status: 'pass' }]);
  });
});

describe('req: reading', () => {
  it.each([
    ['req.getName()', 'Save user'],
    ['req.name', 'Save user'],
    ['req.getTags()', ['smoke', 'users']],
    ['req.tags', ['smoke', 'users']],
    ['req.getAuthMode()', 'bearer'],
    ['req.getExecutionMode()', 'cli'],
    ['req.getPathParams()', request.pathParams],
    ['req.pathParams', request.pathParams],
    ['req.getTimeout()', 1500],
    ['req.timeout', 1500],
    ['req.url', request.url],
    ['req.method', 'POST'],
    ['req.headers', request.headers],
    ['req.getHost()', 'api.test'],
    ['req.getPath()', '/users/7'],
    ['req.getQueryString()', 'full=1'],
    ['req.getHeader("X-Own")', 'authored'],
    ['req.getHeader("X-None")', null],
    // The method hands over the text that is sent; the property is parsed.
    ['req.getBody()', '{"name":"Ada"}'],
    ['req.body', { name: 'Ada' }],
  ])('%s', async (expression, expected) => {
    expect(await ask(expression)).toEqual(expected);
  });

  it('defaults for a request that declares nothing', async () => {
    const bare = { url: 'https://api.test', method: 'GET', headers: {}, body: null };
    expect(await ask('[req.getTags(), req.getAuthMode(), req.getPathParams(), req.body]', seeded, bare))
      .toEqual([[], 'none', [], null]);
  });

  it.each([
    ['text/plain', '{"a":1}', '{"a":1}'],
    ['application/json', '{not json', '{not json'],
    ['application/vnd.api+json', '{"a":1}', { a: 1 }],
  ])('req.body for %s and %s', async (type, body, expected) => {
    const typed = { ...request, headers: { 'content-type': type }, body };
    expect(await ask('req.body', seeded, typed)).toEqual(expected);
  });

  it('hands out copies of lists and of the path parameters', async () => {
    expect(await ask(`(function () {
      req.getTags().push("x"); req.getPathParams()[0].value = "x"; req.getHeaders()["X-Own"] = "x";
      return [req.getTags().length, req.getPathParams()[0].value, req.getHeader("X-Own")];
    })()`)).toEqual([2, '7', 'authored']);
  });

  it('is there for a test script and for an assertion', async () => {
    const outcome = await TestRunner.runScript(
      'test("t", function () { expect(req.getUrl()).to.equal("https://api.test/users/7?full=1"); });',
      response,
      { ...seeded, request, assertions: [{ name: 'req.method', value: 'eq POST' }] },
    );
    expect(outcome.results.map(({ status }) => status)).toEqual(['pass', 'pass']);
  });
});

describe('req: changing', () => {
  const mutationsOf = async (script: string) => {
    const outcome = await pre(script);
    expect(outcome.error).toBeUndefined();
    return outcome.mutations;
  };

  it('records the method, the timeout and the redirect limit', async () => {
    expect(await mutationsOf('req.setMethod("PUT"); req.setTimeout(250); req.setMaxRedirects(0);'))
      .toEqual({ method: 'PUT', timeout: 250, maxRedirects: 0 });
  });

  it('accepts a number written as text, and drops what is no number', async () => {
    expect(await mutationsOf('req.setTimeout("250"); req.setMaxRedirects("many");')).toEqual({ timeout: 250 });
    expect(await mutationsOf('req.setTimeout("  "); req.setMaxRedirects({});')).toEqual({});
  });

  it('shows each change to the script that made it, as method and as property', async () => {
    expect(await ask(`(function () {
      req.setUrl("http://other.test:8080/a"); req.setMethod("PUT"); req.setTimeout(9); req.setBody({ b: 1 });
      return [req.url, req.getHost(), req.method, req.getMethod(), req.timeout, req.getTimeout(), req.body];
    })()`)).toEqual(['http://other.test:8080/a', 'other.test:8080', 'PUT', 'PUT', 9, 9, { b: 1 }]);
  });

  it('setHeader replaces a header whatever its case', async () => {
    expect(await ask('(req.setHeader("x-own", "new"), [req.getHeaders(), req.headers])')).toEqual([
      { 'Content-Type': 'application/json', 'x-own': 'new' },
      { 'Content-Type': 'application/json', 'x-own': 'new' },
    ]);
    expect(await mutationsOf('req.setHeader("X-A", 1); req.setHeader("x-a", 2);')).toEqual({ headers: { 'x-a': '2' } });
  });

  it('setHeaders replaces the whole set, whatever was removed before', async () => {
    const script = 'req.deleteHeader("X-New"); req.setHeaders({ "X-New": "1" });';
    expect(await mutationsOf(script)).toEqual({ replaceHeaders: true, deletedHeaders: ['X-New'], headers: { 'X-New': '1' } });
    expect(await ask(`(${script.replace('; ', ', ').replace(/;$/, '')}, req.getHeaders())`)).toEqual({ 'X-New': '1' });
    expect(await ask('(req.setHeaders({ "X-New": "1" }), req.getHeaders())')).toEqual({ 'X-New': '1' });
  });

  it('deleteHeader and deleteHeaders remove, whatever the case', async () => {
    expect(await ask('(req.deleteHeader("x-OWN"), req.getHeaders())')).toEqual({ 'Content-Type': 'application/json' });
    expect(await ask('(req.deleteHeaders(["x-own", "content-type"]), req.headers)')).toEqual({});
    expect(await mutationsOf('req.setHeader("X-A", "1"); req.deleteHeaders(["x-a", "X-Own"]);'))
      .toEqual({ headers: {}, deletedHeaders: ['x-a', 'X-Own'] });
  });

  it('a header set after it was deleted is sent', async () => {
    expect(await ask('(req.deleteHeader("X-Own"), req.setHeader("X-Own", "again"), req.getHeader("X-Own"))')).toBe('again');
  });

  it.each(['null', 'undefined'])('a header set to %s is removed', async (value) => {
    expect(await ask(`(req.setHeader("x-own", ${value}), req.getHeaders())`)).toEqual({ 'Content-Type': 'application/json' });
    expect(await mutationsOf(`req.setHeader("x-own", ${value});`)).toEqual({ deletedHeaders: ['x-own'] });
    expect(await ask(`(req.setHeaders({ A: "1", B: ${value} }), req.getHeaders())`)).toEqual({ A: '1' });
    expect(await ask(`(req.setHeaders(${value}), req.getHeaders())`)).toEqual({});
  });

  it.each(['__reqMutationsJson', '__resultsJson', '__bruDump'])('never runs script code on the host through %s', async (reader) => {
    // Read as text, the object would run its own toString outside the sandbox's timeout.
    const script = `${reader} = function () { return { toString: function () { return '{"url":"x"}'; } }; };`;
    const parse = jest.spyOn(JSON, 'parse');
    try {
      const outcome = await pre(script);
      expect(outcome.mutations.url).toBeUndefined();
      await TestRunner.runScript(script, response, seeded);
      expect(parse.mock.calls.filter(([text]) => typeof text !== 'string')).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it('a hostile tracker yields only the shapes the host uses', async () => {
    expect(await mutationsOf(`__reqMutations = {
      url: {}, method: [], timeout: true, maxRedirects: null, replaceHeaders: "yes",
      deletedHeaders: ["ok", 1, null], headers: { "__proto__x": "1", bad: {}, n: 1 },
    };`)).toEqual({ deletedHeaders: ['ok'], headers: { __proto__x: '1', n: '1' } });
    const proto = (await mutationsOf('__reqMutations = { headers: JSON.parse(\'{"__proto__":"x","ok":"1"}\') };')).headers!;
    expect(Object.keys(proto)).toEqual(['ok']);
    expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
    expect(await mutationsOf('__reqMutations = [1];')).toEqual({});
    for (const unreadable of [
      '__reqMutationsJson = function () { return "{"; };',
      '__reqMutations = { get url() { throw new Error("no"); } };',
    ]) {
      const outcome = await pre(unreadable);
      expect(outcome.mutations).toEqual({});
      expect(outcome.error).toContain('Could not read back what the script did');
    }
  });
});

describe('req.getHost, getPath and getQueryString agree with URL', () => {
  const urls = [
    'https://API.Test', 'https://api.test:443/a', 'http://api.test:80/', 'http://api.test:8080/a/b?x=1#frag',
    'https://user:p%40ss@api.test/a', 'https://api.test/a/../b/./c', 'https://api.test/a/..', 'https://api.test/a/.',
    'https://api.test/a/%2e%2e/b', 'https://api.test/a b?q=a b&r="x"', "https://api.test/it's?q=it's",
    'https://api.test/caffè/日本?q=è', 'https://api.test?x=1', 'https://api.test/#only', 'https://api.test/a?',
    'http://[::1]:3000/x', 'http://127.0.0.1:9/x', 'ws://feed.test:80/room', 'wss://feed.test:8443/room?a=1',
    'https://api.test/a//b', 'https://api.test/{x}|yz`', 'https://api.test/..//../a', 'https://api.test/a?b?c=/d',
    'https://api.test:0443/a', 'https:\\\\api.test\\a\\b', '  https://api.test/trim  ', 'https://api.test/<a>?<b>',
    'https://api.test/a\tb?c\nd\u0001', 'https://{{host}}/a',
  ];

  it.each(urls)('%s', async (url) => {
    const expected = new URL(url);
    expect(await ask('[req.getHost(), req.getPath(), req.getQueryString()]', seeded, { ...request, url }))
      .toEqual([expected.host, expected.pathname, expected.search.slice(1)]);
  });

  // Not compared with URL: Node 22 leaves this character alone, Node 24 escapes it.
  it('escapes ^ in a path, as the URL standard now does', async () => {
    expect(await ask('req.getPath()', seeded, { ...request, url: 'https://api.test/a^b' })).toBe('/a%5Eb');
  });

  it.each(['', '/relative/path', '{{base}}/a', 'https://', 'not a url', 'http://a.test:99999/x'])('%j has no parts', async (url) => {
    expect(await ask('[req.getHost(), req.getPath(), req.getQueryString()]', seeded, { ...request, url }))
      .toEqual(['', '', '']);
  });
});

describe('res: address, size and body', () => {
  const askResponse = async (expression: string, res = response): Promise<unknown> => {
    const outcome = await TestRunner.runScript(`bru.setVar("out", JSON.stringify({ v: ${expression} }));`, res, seeded);
    return JSON.parse(outcome.variables?.out as string).v;
  };

  it('reports the URL that answered', async () => {
    expect(await askResponse('[res.getUrl(), res.url]')).toEqual([response.url, response.url]);
    expect(await askResponse('[res.getUrl(), res.url]', { ...response, url: undefined })).toEqual([null, null]);
  });

  it('counts the status line, the headers and the bytes of the body', async () => {
    const header = 'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n'.length;
    expect(await askResponse('res.getSize()')).toEqual({ header, body: 8, total: header + 8 });
    expect(await askResponse('res.getSize().body', { ...response, bodySize: 4096 })).toBe(4096);
    expect(await askResponse('res.getSize().body', { ...response, rawBody: 'è' })).toBe(2);
    expect(await askResponse('res.getSize().body', { ...response, rawBody: undefined })).toBe(0);
  });

  it('counts each cookie as a line of its own', async () => {
    const line = 'set-cookie: a=1\r\n'.length;
    const base = await askResponse('res.getSize().header') as number;
    const headers = { ...response.headers, 'set-cookie': 'a=1, b=2' };
    expect(await askResponse('res.getSize().header', { ...response, headers, setCookies: ['a=1', 'b=2'] })).toBe(base + 2 * line);
    expect(await askResponse('res.getSize().header', { ...response, headers })).toBe(base + line + ', b=2'.length);
  });

  it.each([
    ['"caffè 😀"', 11], ['{ a: "è" }', 10], ['null', 0], ['undefined', 0], ['42', 2], ['"\\ud800"', 3],
  ])('getSize follows setBody(%s)', async (body, bytes) => {
    const header = await askResponse('res.getSize().header') as number;
    expect(await askResponse(`(res.setBody(${body}), res.getSize())`)).toEqual({ header, body: bytes, total: header + bytes });
  });

  it('getSize hands out a copy', async () => {
    expect(await askResponse('(res.getSize().body = 0, res.getSize().body)')).toBe(8);
  });

  it('setBody replaces the body for the script and for the assertions after it', async () => {
    const outcome = await TestRunner.runScript(
      'var next = { id: 8 }; res.setBody(next); next.id = 9; test("t", function () { expect(JSON.stringify([res.getBody().id, res.body.id])).to.equal(JSON.stringify([8, 8])); });',
      response,
      { ...seeded, assertions: [{ name: 'res.body.id', value: 'eq 8' }] },
    );
    expect(outcome.results.map(({ status }) => status)).toEqual(['pass', 'pass']);
    expect(await askResponse('(res.setBody("text"), [res.body, res.getBody()])')).toEqual(['text', 'text']);
    expect(await askResponse('(res.setBody(null), res.body)')).toBeNull();
  });
});
