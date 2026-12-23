/**
 * The pre-request phase of a gRPC or WebSocket request.
 *
 * Both transports are executed by a branch that used to return before the
 * pre-request block was reached, so a script on either of them ran not at all:
 * `bru.setVar` wrote nothing, `req.setUrl` changed nothing, and a script that
 * threw did not stop the request. Post-response and test scripts always ran,
 * which is what hid it.
 *
 * The transports themselves are mocked, so what is asserted is the input the
 * executor hands them — the variables, the target and the header surface a
 * script's writes actually reach. Nothing is dialled.
 */
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { RequestExecutor } from '../../../src/bruno/request-executor';
import { TestRunner } from '../../../src/bruno/test-runner';
import { runTransportPreRequest } from '../../../src/bruno/transport-pre-request';
import { executeGrpcRequest } from '../../../src/bruno/grpc-transport';
import { executeWebsocketRequest } from '../../../src/bruno/ws-transport';

// Spread the real modules: only the entry point is replaced, so `buildMetadata`
// and `handshakeHeaders` — which the executor calls to seed what the script
// reads — stay the implementations that also produce what is sent.
jest.mock('../../../src/bruno/grpc-transport', () => ({
  ...jest.requireActual('../../../src/bruno/grpc-transport'),
  executeGrpcRequest: jest.fn(),
}));
jest.mock('../../../src/bruno/ws-transport', () => ({
  ...jest.requireActual('../../../src/bruno/ws-transport'),
  executeWebsocketRequest: jest.fn(),
}));

const mockedGrpc = executeGrpcRequest as jest.Mock;
const mockedWs = executeWebsocketRequest as jest.Mock;

/** A session that connected and said nothing, so verification has a response. */
const wsOutcome = (name: string, url: string) => ({
  result: {
    name,
    method: 'WS',
    url,
    status: 0,
    statusText: 'closed',
    duration_ms: 1,
    tests: [],
  },
  response: { status: 0, statusText: 'closed', headers: {}, body: [], rawBody: '[]' },
});

const grpcOutcome = (name: string, url: string) => ({
  result: {
    name,
    method: 'GRPC',
    url,
    status: 0,
    statusText: 'OK',
    duration_ms: 1,
    tests: [],
  },
  response: { status: 0, statusText: 'OK', headers: {}, body: {}, rawBody: '{}' },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockedWs.mockImplementation(async () => wsOutcome('Socket', 'ws://feed.test/room'));
  mockedGrpc.mockImplementation(async () => grpcOutcome('Streamer', 'grpc://svc.test:50051'));
});

async function collection(name: string, content: string): Promise<string> {
  const root = await fs.mkdtemp(join(tmpdir(), 'transport-pre-'));
  await fs.writeFile(join(root, name), content);
  return root;
}

const run = (root: string, variables?: Record<string, string>) =>
  RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, variables });

/** A WebSocket request whose script is whatever the caller passes. */
const wsRequest = (script: string, url = 'ws://feed.test/{{room}}'): string => `info:
  name: Socket
  type: websocket
  seq: 1
websocket:
  url: "${url}"
  headers:
    - name: X-Room
      value: "{{room}}"
  message:
    - title: hello
      message:
        type: text
        data: '{"op":"subscribe"}'
runtime:
  scripts:
    - type: before-request
      code: |
${script.split('\n').map((line) => `        ${line}`).join('\n')}
`;

const grpcRequest = (script: string): string => `info:
  name: Streamer
  type: grpc
  seq: 1
grpc:
  url: "grpc://svc.test:50051"
  method: /pkg.Svc/Method
  methodType: unary
  metadata:
    - name: x-room
      value: "{{room}}"
runtime:
  scripts:
    - type: before-request
      code: |
${script.split('\n').map((line) => `        ${line}`).join('\n')}
`;

/** The single argument the executor handed the mocked transport. */
const wsInput = (): Record<string, unknown> => mockedWs.mock.calls[0][0];
const grpcInput = (): Record<string, unknown> => mockedGrpc.mock.calls[0][0];

const varsOf = (input: Record<string, unknown>): Map<string, string> =>
  input.vars as Map<string, string>;

describe('a pre-request script on a WebSocket request', () => {
  it('runs at all, and its variable reaches the target the session dials', async () => {
    const root = await collection('w.yml', wsRequest('bru.setVar("room", "prices");'));

    const result = await run(root, { room: 'lobby' });

    // The transport substitutes `{{room}}` itself, so what proves the script ran
    // before substitution is the value it is handed.
    expect(mockedWs).toHaveBeenCalledTimes(1);
    expect(varsOf(wsInput()).get('room')).toBe('prices');
    expect(result.summary.failed).toBe(0);
  });

  it('reads the substituted target and the request\'s own headers', async () => {
    const root = await collection(
      'w.yml',
      wsRequest('bru.setVar("sawUrl", req.getUrl());\nbru.setVar("sawRoom", req.getHeaders()["X-Room"]);'),
    );

    await run(root, { room: 'lobby' });

    const vars = varsOf(wsInput());
    expect(vars.get('sawUrl')).toBe('ws://feed.test/lobby');
    expect(vars.get('sawRoom')).toBe('lobby');
  });

  it('honours req.setUrl as the target, without expanding it again', async () => {
    // `{{room}}` in what the script set stays literal: the script was handed a
    // substituted URL, so its answer is a finished target, not a template.
    const root = await collection('w.yml', wsRequest('req.setUrl("ws://other.test/{{room}}");'));

    await run(root, { room: 'lobby' });

    expect(wsInput().urlOverride).toBe('ws://other.test/{{room}}');
  });

  it('honours req.setHeader as a handshake header', async () => {
    const root = await collection(
      'w.yml',
      wsRequest('req.setHeader("Authorization", "Bearer from-script");'),
    );

    await run(root, { room: 'lobby' });

    expect(wsInput().headerChanges).toEqual({ headers: { Authorization: 'Bearer from-script' } });
  });

  it('warns that req.setBody is not applied, rather than guessing a message', async () => {
    const root = await collection('w.yml', wsRequest('req.setBody({ op: "guessed" });'));

    const result = await run(root, { room: 'lobby' });

    // Still sent: the script's other work stands, and only the body is refused.
    expect(mockedWs).toHaveBeenCalledTimes(1);
    const warnings = (result.groups[0]!.results?.[0] as { warnings?: string[] }).warnings ?? [];
    expect(warnings.join(' ')).toContain('req.setBody()');
    expect(warnings.join(' ')).toContain('list of messages');
  });

  it('halts the request when the script throws, opening no socket', async () => {
    const root = await collection('w.yml', wsRequest('throw new Error("no credential today");'));

    const result = await run(root, { room: 'lobby' });

    expect(mockedWs).not.toHaveBeenCalled();
    const failed = result.groups[0]!.results![0]!;
    expect(failed.status).toBe(0);
    expect(failed.method).toBe('WS');
    expect(failed.url).toBe('ws://feed.test/lobby');
    expect(failed.error).toContain('no credential today');
    expect(failed.error).toContain('was not sent');
    expect(result.summary.failed).toBe(1);
  });
});

describe('a pre-request script on a gRPC request', () => {
  it('runs at all, and its variable reaches the call', async () => {
    const root = await collection('g.yml', grpcRequest('bru.setVar("room", "prices");'));

    const result = await run(root, { room: 'lobby' });

    expect(mockedGrpc).toHaveBeenCalledTimes(1);
    expect(varsOf(grpcInput()).get('room')).toBe('prices');
    expect(result.summary.failed).toBe(0);
  });

  it('reads the substituted metadata as its headers', async () => {
    // Metadata is this transport's header surface: grpc-js sends it as HTTP/2
    // headers, and the transport already merges auth's headers into it.
    const root = await collection(
      'g.yml',
      grpcRequest('bru.setVar("sawRoom", req.getHeaders()["x-room"]);'),
    );

    await run(root, { room: 'lobby' });

    expect(varsOf(grpcInput()).get('sawRoom')).toBe('lobby');
  });

  it('honours req.setHeader as metadata', async () => {
    const root = await collection('g.yml', grpcRequest('req.setHeader("x-trace", "abc");'));

    await run(root, { room: 'lobby' });

    expect(grpcInput().metadataChanges).toEqual({ headers: { 'x-trace': 'abc' } });
  });

  it('honours req.setUrl as the target', async () => {
    const root = await collection('g.yml', grpcRequest('req.setUrl("grpc://other.test:50052");'));

    await run(root, { room: 'lobby' });

    expect(grpcInput().urlOverride).toBe('grpc://other.test:50052');
  });

  it('halts the request when the script throws, opening no channel', async () => {
    const root = await collection('g.yml', grpcRequest('throw new Error("proto missing");'));

    const result = await run(root, { room: 'lobby' });

    expect(mockedGrpc).not.toHaveBeenCalled();
    const failed = result.groups[0]!.results![0]!;
    expect(failed.status).toBe(0);
    expect(failed.method).toBe('GRPC');
    expect(failed.error).toContain('proto missing');
    expect(result.summary.failed).toBe(1);
  });
});

describe('root-level variables on a transport request', () => {
  const layout = async (name: string, content: string): Promise<string> => {
    const root = await collection(name, content);
    await fs.writeFile(
      join(root, 'opencollection.yml'),
      'opencollection: 1.0.0\ninfo:\n  name: c\nrequest:\n  variables:\n    - name: room\n      value: lounge\n',
    );
    await fs.writeFile(join(root, '.env'), 'TOKEN=t0k\n');
    return root;
  };

  it('reach a WebSocket session, with the collection\'s .env', async () => {
    await run(await layout('w.yml', wsRequest('bru.setVar("seen", bru.getVar("room"));')));

    expect(varsOf(wsInput()).get('seen')).toBe('lounge');
    expect(varsOf(wsInput()).get('process.env.TOKEN')).toBe('t0k');
  });

  it('reach a gRPC call, with the collection\'s .env', async () => {
    await run(await layout('g.yml', grpcRequest('bru.setVar("seen", bru.getVar("room"));')));

    expect(varsOf(grpcInput()).get('seen')).toBe('lounge');
    expect(varsOf(grpcInput()).get('process.env.TOKEN')).toBe('t0k');
  });

  it('are resolved inside the value bru.getEnvVar gives the script', async () => {
    const root = await layout('w.yml', wsRequest('bru.setVar("seen", bru.getEnvVar("key"));'));

    await run(root, { key: '{{room}}-{{process.env.TOKEN}}' });

    expect(varsOf(wsInput()).get('seen')).toBe('lounge-t0k');
  });
});

describe('what a transport request reports and exposes', () => {
  const kinds: [string, string][] = [
    ['WebSocket', wsRequest('bru.setVar("ran", "yes");')],
    ['gRPC', grpcRequest('bru.setVar("ran", "yes");')],
  ];

  it.each(kinds)('keeps captured text as text in a %s post-response script', async (_kind, request) => {
    // The first pass puts the captured text inside `header`. Preparing the
    // result a second time would read that text as a template and fetch the key.
    const root = await collection(
      'r.yml',
      `${request}    - type: after-response\n      code: bru.setVar("seen", bru.getVar("header") + "|" + bru.getVar("ran"));\n`,
    );
    await fs.writeFile(
      join(root, 'opencollection.yml'),
      'opencollection: 1.0.0\ninfo:\n  name: c\nrequest:\n  scripts:\n'
        + '    - type: before-request\n      code: bru.setVar("token", "{" + "{api_key}" + "}");\n',
    );

    const result = await RequestExecutor.executeCollection(root, {
      scriptRunner: TestRunner,
      variables: { api_key: 'SECRET', header: 'B {{token}}' },
      captureVariables: ['seen'],
    });

    expect(result.groups[0].capturedVariables).toEqual({ seen: 'B {{api_key}}|yes' });
  });

  it.each(kinds)('says a %s request lost the settings of an unreadable root', async (_kind, request) => {
    const root = await collection('r.yml', request);
    await fs.mkdir(join(root, '.env'));

    const result = await run(root);

    expect(result.groups[0].results[0].warnings).toEqual([
      expect.stringContaining('.env could not be read (EISDIR)'),
    ]);
  });

  it('says so for a request with no script as well', async () => {
    const root = await collection('r.yml', wsRequest('x').split('runtime:')[0]);
    await fs.writeFile(join(root, 'opencollection.yml'), 'request: [unclosed\n');

    const result = await run(root);

    expect(result.groups[0].results[0].warnings).toEqual([
      expect.stringContaining('opencollection.yml could not be parsed'),
    ]);
  });
});

describe('what a script asks of the run, on a transport request', () => {
  it.each([
    ['WS', wsRequest, mockedWs],
    ['GRPC', grpcRequest, mockedGrpc],
  ])('%s: skipRequest dials nothing and the result says so', async (method, author, transport) => {
    const result = await run(await collection('t.yml', author('bru.runner.skipRequest();')));
    expect(transport).not.toHaveBeenCalled();
    expect(result.groups[0].results).toEqual([
      expect.objectContaining({ method, status: 0, skipped: true, skipReason: 'script', tests: [] }),
    ]);
    expect(result.summary.failed).toBe(0);
  });

  it.each([
    ['WS', wsRequest, mockedWs],
    ['GRPC', grpcRequest, mockedGrpc],
  ])('%s: an environment variable the script writes fills this request', async (_method, author, transport) => {
    await run(await collection('t.yml', author('bru.setEnvVar("room", "prices");')), { room: 'lobby' });
    expect(varsOf(transport.mock.calls[0][0]).get('room')).toBe('prices');
  });

  it('a script after the answer can end the group', async () => {
    const root = await collection('a.yml', wsRequest('const none = 1;')
      + '    - type: after-response\n      code: bru.runner.stopExecution();\n');
    await fs.writeFile(join(root, 'b.yml'), wsRequest('const none = 1;').replace('seq: 1', 'seq: 2'));
    const result = await run(root);
    expect(mockedWs).toHaveBeenCalledTimes(1);
    expect(result.groups[0].results[1]).toMatchObject({ skipped: true, skipReason: 'script' });
  });
});

describe('a transport request with no script and no collection or folder root', () => {
  it('keeps its variables, warns about nothing and never starts the script runner', async () => {
    const scriptRunner = { runPreRequestScript: jest.fn() };
    const vars = new Map([['room', 'lobby']]);

    const outcome = await runTransportPreRequest({
      yaml: { info: { name: 'Socket', type: 'websocket' } },
      scriptRunner,
      baseVars: () => vars,
      flow: {},
      vars,
      envVars: new Map(),
      label: 'WS',
      target: () => ({ url: 'ws://feed.test/lobby', headers: {} }),
    } as unknown as Parameters<typeof runTransportPreRequest>[0]);

    expect(outcome).toEqual({
      vars,
      warnings: [],
      request: {
        name: 'Socket',
        tags: [],
        authMode: undefined,
        pathParams: [],
        url: 'ws://feed.test/lobby',
        method: 'WS',
        headers: {},
        body: null,
        timeout: undefined,
      },
    });
    expect(scriptRunner.runPreRequestScript).not.toHaveBeenCalled();
  });
});

describe('a data row with nested values on a transport request', () => {
  const ROWS = '[{"user":{"name":"alice"},"room":"lobby"}]';

  it.each([
    ['WebSocket', wsRequest, wsInput],
    ['gRPC', grpcRequest, grpcInput],
  ])('%s reads them by path, and still does once a script has set a variable', async (_kind, request, input) => {
    for (const script of ['const unused = 1;', 'bru.setVar("room", "prices");']) {
      jest.clearAllMocks();
      const root = await collection('r.yml', request(script));
      await fs.writeFile(join(root, 'rows.json'), ROWS);

      await RequestExecutor.executeCollection(root, { scriptRunner: TestRunner, dataFile: 'rows.json' });

      expect(varsOf(input()).get('user.name')).toBe('alice');
    }
  });
});

describe('the other req setters on a transport request', () => {
  const UNUSED = 'req.setMethod("PUT"); req.setMaxRedirects(1); req.setTimeout(700);';

  it('a gRPC call takes the timeout as its deadline, and names the two it has no use for', async () => {
    const result = await run(await collection('r.yml', grpcRequest(UNUSED)));
    expect(grpcInput().timeoutMs).toBe(700);
    expect(result.groups[0].results[0].warnings).toEqual([
      'A pre-request script called req.setMethod(), req.setMaxRedirects(), which a GRPC request has no use for',
    ]);
  });

  it('a gRPC call keeps the timeout its settings give, and says so', async () => {
    const authored = grpcRequest('req.setTimeout(700);').replace('runtime:', 'settings:\n  timeout: 900\nruntime:');
    const result = await run(await collection('r.yml', authored));
    expect(grpcInput().timeoutMs).toBe(900);
    expect(result.groups[0].results[0].warnings).toEqual([expect.stringContaining('takes precedence over req.setTimeout()')]);
  });

  it('a WebSocket session has no use for any of the three', async () => {
    const result = await run(await collection('r.yml', wsRequest(UNUSED)));
    expect(result.groups[0].results[0].warnings).toEqual([
      'A pre-request script called req.setMethod(), req.setMaxRedirects(), req.setTimeout(), which a WS request has no use for',
    ]);
  });

  it.each([
    ['WebSocket', wsRequest, 'X-Room'],
    ['gRPC', grpcRequest, 'x-room'],
  ])('%s: a test reads the values the script wrote', async (kind, request, header) => {
    const tests = `    - type: tests
      code: |
        bru.setVar("seen", JSON.stringify([req.getUrl(), req.getHeader("${header}"), req.getTimeout()]));
`;
    const root = await collection('r.yml', request('bru.setVar("room", "scripted"); req.setTimeout(700);') + tests);
    const result = await RequestExecutor.executeCollection(root, {
      scriptRunner: TestRunner, variables: { room: 'authored' }, captureVariables: ['seen'],
    });
    expect(JSON.parse(result.groups[0].capturedVariables!.seen!)).toEqual(
      kind === 'gRPC' ? ['grpc://svc.test:50051', 'scripted', 700] : ['ws://feed.test/scripted', 'scripted', null],
    );
  });

  it('removals and replacements reach the transport', async () => {
    await run(await collection('r.yml', wsRequest('req.deleteHeader("X-Room");')));
    expect(wsInput().headerChanges).toEqual({ deletedHeaders: ['X-Room'] });
    await run(await collection('r.yml', grpcRequest('req.setHeaders({ a: "1" });')));
    expect(grpcInput().metadataChanges).toEqual({ replaceHeaders: true, headers: { a: '1' } });
  });

  it.each([
    ['WebSocket', wsRequest, 'WS', 'Socket'],
    ['gRPC', grpcRequest, 'GRPC', 'Streamer'],
  ])('%s: a test reads the request that was sent', async (_kind, request, label, name) => {
    const tests = `    - type: tests
      code: |
        test("req", function () {
          expect(JSON.stringify([req.getMethod(), req.getName(), req.getHeader("x-added"), req.getUrl(), res.getUrl()]))
            .to.equal(JSON.stringify(["${label}", "${name}", "1", "ws://other.test/x", "ws://other.test/x"]));
        });
`;
    const root = await collection('r.yml', request('req.setHeader("x-added", "1"); req.setUrl("ws://other.test/x");') + tests);
    const result = await run(root);
    expect(result.groups[0].results[0].tests).toEqual([expect.objectContaining({ status: 'pass' })]);
  });
});
