/**
 * A bounded WebSocket session, end to end, against a real `ws` server.
 *
 * The bounds are the point, so each is proven by a server built to hit it: one
 * that floods, one that stays silent, one that sends a single enormous frame. And
 * because "no socket is left open" is a claim about a resource rather than about a
 * return value, the server records every close it sees and the tests read that
 * rather than our own bookkeeping.
 *
 * Both pinning branches are exercised: an IP allowlist entry produces an address
 * to pin, and a hostname allowlist entry produces none. Written unconditionally,
 * the pinned lookup fails closed with ENOTFOUND — so the hostname case would fail
 * as if DNS were broken, and the tempting "fix" would be deleting pinning
 * altogether.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { RequestExecutor } from '../../src/bruno/request-executor.js';
import { TestRunner } from '../../src/bruno/test-runner.js';
import { resetAllowlistCache } from '../../src/bruno/url-validator.js';
import type { ExecutionOptions } from '../../src/bruno/execution-options.js';

interface Harness {
  server: WebSocketServer;
  port: number;
  /** Frames the server received, so "what we sent" is asserted from its side. */
  received: string[];
  /** How many sockets the server saw close. */
  closes: number;
}

/**
 * A server whose behaviour on connect is supplied per test.
 *
 * `extra` reaches the server constructor, which is the only way to answer a
 * subprotocol: agreeing to one is the server's decision, taken at the handshake and
 * before any connection event.
 */
async function startServer(
  onConnect: (socket: WebSocket, harness: Harness) => void,
  extra: { handleProtocols?: (protocols: Set<string>) => string | false } = {},
): Promise<Harness> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, ...extra });
  const harness: Harness = { server, port: 0, received: [], closes: 0 };
  server.on('connection', (socket) => {
    socket.on('message', (data) => harness.received.push(data.toString()));
    socket.on('close', () => { harness.closes += 1; });
    onConnect(socket, harness);
  });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const address = server.address();
  harness.port = typeof address === 'object' && address ? address.port : 0;
  return harness;
}

const stop = (harness: Harness) =>
  new Promise<void>((resolve) => harness.server.close(() => resolve()));

/**
 * Wait until the server has seen `count` sockets close, then report what it saw.
 *
 * `harness.closes` counts closes from the *server's* side, and a close is a network
 * event: the runner has already let go of its socket by the time a run resolves, but the
 * far end learns of it an event-loop turn or more later. Reading the counter the instant
 * the run returns therefore passes on an idle machine and fails under load, which is
 * exactly the kind of test that gets its expectation lowered rather than its race fixed.
 *
 * Waiting for a specific count keeps the assertion whole — every socket was closed, none
 * was left open — and returns the count so the caller still asserts it, and so a server
 * that closes nothing fails on the number rather than on a timeout.
 */
async function closesSeen(harness: Harness, count: number, timeoutMs = 3000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (harness.closes < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return harness.closes;
}

async function collection(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ws-run-'));
  await writeFile(join(root, 'bruno.json'), JSON.stringify({ version: '1', name: 'c', type: 'collection' }));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(root, name), content);
  }
  return root;
}

const bruWs = (host: string, port: number, body = 'hello') => `meta {
  name: BruSocket
  type: ws
  seq: 1
}

ws {
  url: ws://${host}:${port}
  body: ws
  auth: none
}

body:ws {
  name: first
  type: text
  selected: true
  content: ${body}
}
`;

const ymlWs = (host: string, port: number) => `info:
  name: YmlSocket
  type: websocket
  seq: 2
websocket:
  url: ws://${host}:${port}
  message:
    - title: first
      selected: true
      message:
        type: text
        data: hello
    - title: skipped
      selected: false
      message:
        type: text
        data: never-sent
`;

const run = async (root: string, websocket?: ExecutionOptions['websocket']) => {
  const result = await RequestExecutor.executeCollection(root, {
    scriptRunner: TestRunner,
    ...(websocket ? { websocket } : {}),
  });
  return result.groups.flatMap((g) => g.results);
};

/** A run with variables supplied, and the whole result kept for inspection. */
const runWithVariables = (
  root: string,
  variables: Record<string, string>,
  websocket?: ExecutionOptions['websocket'],
) =>
  RequestExecutor.executeCollection(root, {
    scriptRunner: TestRunner,
    variables,
    ...(websocket ? { websocket } : {}),
  });

let savedAllowlist: string | undefined;

beforeAll(() => {
  savedAllowlist = process.env.BRUNO_SSRF_ALLOWLIST;
  // `localhost` is the hostname branch — an allowlisted NAME is never resolved by
  // validation, so nothing comes back to pin. `127.0.0.1` is the address branch.
  process.env.BRUNO_SSRF_ALLOWLIST = '127.0.0.1,localhost';
  resetAllowlistCache();
});

afterAll(() => {
  if (savedAllowlist === undefined) delete process.env.BRUNO_SSRF_ALLOWLIST;
  else process.env.BRUNO_SSRF_ALLOWLIST = savedAllowlist;
  resetAllowlistCache();
});

describe('a connect-send-receive-close cycle, in both dialects', () => {
  it('records the outbound frame and the reply, in order', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    try {
      const results = await run(
        await collection({
          'bru.bru': bruWs('127.0.0.1', harness.port),
          'yml.yml': ymlWs('127.0.0.1', harness.port),
        }),
        { maxMessages: 1, includePayloads: true },
      );
      expect(results).toHaveLength(2);
      for (const result of results) {
        const transcript = result.websocket?.transcript ?? [];
        expect(transcript[0]?.direction).toBe('sent');
        expect(transcript[0]?.payload).toBe('hello');
        expect(transcript[1]?.direction).toBe('received');
        expect(transcript[1]?.payload).toBe('echo:hello');
      }
    } finally {
      await stop(harness);
    }
  });

  it('does not send a message whose selected flag is false', async () => {
    const harness = await startServer(() => {});
    try {
      await run(await collection({ 'yml.yml': ymlWs('127.0.0.1', harness.port) }), {
        maxDurationMs: 400,
      });
      expect(harness.received).toEqual(['hello']);
    } finally {
      await stop(harness);
    }
  });

  it('does not send a .bru message that never says it is selected', async () => {
    const harness = await startServer(() => {});
    try {
      const results = await run(
        await collection({
          // The same fixture with its one `selected` line taken out, which is how a
          // hand-written request or an older Bruno file arrives.
          'bru.bru': bruWs('127.0.0.1', harness.port).replace('  selected: true\n', ''),
        }),
        { maxDurationMs: 400 },
      );
      // Bruno reads an unflagged message as deselected and so does this runner, so the
      // session connects and says nothing. The warning is the only thing separating
      // that from a request whose author meant to send nothing.
      expect(harness.received).toEqual([]);
      expect(results[0]?.warnings ?? []).toContainEqual(
        expect.stringContaining('Message "first" is not selected'),
      );
    } finally {
      await stop(harness);
    }
  });

  it('records no payloads unless asked, but still counts their bytes', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', () => socket.send('secret-value'));
    });
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxMessages: 1 },
      );
      const received = result.websocket?.transcript.find((e) => e.direction === 'received');
      expect(received?.payload).toBeUndefined();
      expect(received?.bytes).toBe('secret-value'.length);
    } finally {
      await stop(harness);
    }
  });
});

describe('each bound stops the session and names itself', () => {
  it('stops on the message count', async () => {
    const harness = await startServer((socket) => {
      for (let i = 0; i < 200; i += 1) socket.send(`frame-${i}`);
    });
    try {
      const [result] = await run(await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }));
      const received = result.websocket?.transcript.filter((e) => e.direction === 'received') ?? [];
      expect(received).toHaveLength(50);
      expect(result.websocket?.stop_reason).toBe('count');
      expect(result.websocket?.truncated).toBe(true);
    } finally {
      await stop(harness);
    }
  });

  it('stops on the clock when the peer says nothing', async () => {
    const harness = await startServer(() => {});
    try {
      const startedAt = Date.now();
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 600 },
      );
      expect(result.websocket?.stop_reason).toBe('timeout');
      expect(result.websocket?.truncated).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(4000);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('stops on the cumulative byte ceiling, distinctly from the count', async () => {
    const harness = await startServer((socket) => {
      socket.send('x'.repeat(4096));
    });
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxTranscriptBytes: 1024, maxDurationMs: 2000 },
      );
      expect(result.websocket?.stop_reason).toBe('bytes');
      expect(result.websocket?.truncated).toBe(true);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('stays responsive while a peer floods it with pings', async () => {
    const harness = await startServer((socket) => {
      const flood = () => {
        if (socket.readyState !== socket.OPEN) return;
        for (let n = 0; n < 2000; n += 1) socket.ping();
        setImmediate(flood);
      };
      flood();
    });
    try {
      const startedAt = Date.now();
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 5000 },
      );
      expect(result.websocket?.stop_reason).toBe('bytes');
      expect(result.websocket?.transcript.length).toBeLessThanOrEqual(1001);
      expect(Date.now() - startedAt).toBeLessThan(3000);
    } finally {
      await stop(harness);
    }
  }, 10000);

  // The library ends a connection on its own, with no error, once enough answers
  // to pings are waiting to be written. The session would then read as closed by
  // the peer.
  it('names the flood when the answers to its pings cannot be written', async () => {
    const pong = jest.spyOn(WebSocket.prototype, 'pong').mockImplementation(() => {});
    try {
      // Spread over time, because the library reads one chunk to its end even after
      // it has closed the connection, and a single burst fits in one chunk.
      const harness = await startServer((socket) => {
        const timer = setInterval(() => {
          for (let n = 0; n < 100; n += 1) socket.ping();
        }, 5);
        socket.on('close', () => clearInterval(timer));
      });
      try {
        const [result] = await run(
          await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
          { maxDurationMs: 5000 },
        );
        expect(result.websocket?.stop_reason).toBe('bytes');
        expect(result.warnings?.join()).toContain('1000 ping and pong frames');
      } finally {
        await stop(harness);
      }
    } finally {
      pong.mockRestore();
    }
  }, 10000);

  // No answer can be written while the library is still reading the chunk that the
  // pings came in, so a short burst alone must not count as a flood.
  it('keeps the session open through a burst of pings', async () => {
    const harness = await startServer((socket) => {
      for (let n = 0; n < 100; n += 1) socket.ping();
      setTimeout(() => socket.send('after the burst'), 100);
    });
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 5000, maxMessages: 1, includePayloads: true },
      );
      const transcript = result.websocket?.transcript ?? [];
      expect(transcript.map((entry) => entry.payload)).toContain('after the burst');
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('refuses a frame above 8 MB and says why', async () => {
    const harness = await startServer((socket) => {
      socket.send(Buffer.alloc(8 * 1024 * 1024 + 1));
    });
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 5000 },
      );
      expect(result.error).toBe(
        'WebSocket session failed: the peer sent a frame above 8388608 bytes, the fixed limit for one frame',
      );
      expect(result.websocket?.transcript.some((entry) => entry.direction === 'received')).toBe(false);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('stops on the idle bound long before the clock, once the peer has answered', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    try {
      const startedAt = Date.now();
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 8000, idleTimeoutMs: 200 },
      );
      expect(result.websocket?.stop_reason).toBe('idle');
      // Not truncated: no cap bit, and the clock budget went unspent.
      expect(result.websocket?.truncated).toBe(false);
      // The whole point of the bound. A request/response session used to spend
      // every millisecond of the ceiling waiting on a peer that had already
      // answered, which is what made eight of them take 22 seconds.
      expect(Date.now() - startedAt).toBeLessThan(4000);
    } finally {
      await stop(harness);
    }
  }, 15000);

  it('records the close code and reason a real peer sends', async () => {
    const harness = await startServer((socket) => socket.close(1008, 'policy'));
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 2000, includePayloads: true },
      );
      const closed = result.websocket?.transcript.at(-1);
      expect(closed?.type).toBe('close');
      expect(closed?.close_code).toBe(1008);
      expect(closed?.payload).toBe('policy');
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('lets a script read the same outcome the result reports', async () => {
    // The pair, end to end, over a real session: the script's assertions run in
    // the sandbox against `res`, and the expectations below read the result.
    // Either half breaking makes this fail, which is the property — an assertion
    // that passes while the result says something else is the bug this closes.
    const scripted = (host: string, port: number) => `info:
  name: Outcome
  type: websocket
  seq: 1
websocket:
  url: ws://${host}:${port}
  message:
    - title: first
      selected: true
      message:
        type: text
        data: hello
runtime:
  scripts:
    - type: tests
      code: |
        test("the session closed with the code the peer sent", function() {
          expect(res.getStopReason()).to.equal("closed");
          expect(res.getCloseCode()).to.equal(1008);
          expect(res.getSessionTruncated()).to.equal(false);
        });
`;

    const harness = await startServer((socket) => socket.close(1008, 'policy'));
    try {
      const [result] = await run(
        await collection({ 'outcome.yml': scripted('127.0.0.1', harness.port) }),
        { maxDurationMs: 2000 },
      );

      expect(result.error).toBeUndefined();
      expect(result.tests).toEqual([
        { description: 'the session closed with the code the peer sent', status: 'pass' },
      ]);
      expect(result.websocket?.stop_reason).toBe('closed');
      expect(result.websocket?.truncated).toBe(false);
      expect(result.websocket?.transcript.at(-1)?.close_code).toBe(1008);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('reports a peer-initiated close as closed, not as truncation', async () => {
    const harness = await startServer((socket) => socket.close());
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 2000 },
      );
      expect(result.websocket?.stop_reason).toBe('closed');
      expect(result.websocket?.truncated).toBe(false);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

describe('both SSRF pinning branches connect', () => {
  it('dials the validated address when an IP was allowlisted', async () => {
    const harness = await startServer((socket) => socket.send('pinned'));
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxMessages: 1 },
      );
      expect(result.error).toBeUndefined();
      expect(result.websocket?.transcript.some((e) => e.direction === 'received')).toBe(true);
    } finally {
      await stop(harness);
    }
  });

  // The regression this guards: `pinnedLookup([])` fails closed with ENOTFOUND, so
  // passing it on a path that pinned nothing would break every allowlisted
  // hostname while looking like a DNS problem.
  it('connects on the hostname path rather than failing with ENOTFOUND', async () => {
    const harness = await startServer((socket) => socket.send('unpinned'));
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('localhost', harness.port) }),
        { maxMessages: 1 },
      );
      expect(result.error).toBeUndefined();
      expect(result.websocket?.transcript.some((e) => e.direction === 'received')).toBe(true);
    } finally {
      await stop(harness);
    }
  });
});

describe('no socket survives the call', () => {
  it('the server observes a close after a bounded recording', async () => {
    const harness = await startServer((socket) => socket.send('one'));
    try {
      await run(await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }), { maxMessages: 1 });
      // Waited for rather than asserted immediately: the close is a network event, and
      // asserting it synchronously would pass for the wrong reason on a fast run.
      expect(await closesSeen(harness, 1)).toBeGreaterThan(0);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('the server observes a close after the peer errors mid-session', async () => {
    const harness = await startServer((socket) => {
      socket.send('one');
      // A frame the client cannot decode as a close handshake: the socket is torn
      // down under the recording rather than closed politely.
      setTimeout(() => socket.terminate(), 50);
    });
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 2000 },
      );
      expect(result.websocket).toBeDefined();
      expect(['closed', 'error']).toContain(result.websocket?.stop_reason);
      expect(await closesSeen(harness, 1)).toBeGreaterThan(0);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

describe('the engine.io keepalive is gated twice', () => {
  /** A server that speaks the engine.io handshake, then pings. */
  const engineIo = (socket: WebSocket) => {
    socket.send('0{"sid":"abc","pingInterval":25,"pingTimeout":100}');
    setTimeout(() => socket.send('2'), 40);
  };

  it('answers a ping with a pong once an OPEN frame has been seen', async () => {
    const harness = await startServer(engineIo);
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxDurationMs: 600, engineIoKeepalive: true, includePayloads: true },
      );
      expect(harness.received).toContain('3');
      // Recorded, not just sent: a transcript that hides the frames we injected
      // would misrepresent the session.
      expect(result.websocket?.transcript.filter((e) => e.payload === '3')).toHaveLength(1);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('sends nothing when the keepalive is not enabled', async () => {
    const harness = await startServer(engineIo);
    try {
      await run(await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }), {
        maxDurationMs: 600,
      });
      expect(harness.received).not.toContain('3');
    } finally {
      await stop(harness);
    }
  }, 10000);

  // Without this gate, any server that happened to send the single character "2"
  // would be answered with a "3" it never asked for.
  it('sends nothing when no OPEN frame was seen, even with the keepalive enabled', async () => {
    const harness = await startServer((socket) => socket.send('2'));
    try {
      await run(await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }), {
        maxDurationMs: 600,
        engineIoKeepalive: true,
      });
      expect(harness.received).not.toContain('3');
    } finally {
      await stop(harness);
    }
  }, 10000);
});

describe('the allowlist is what lets any of this reach loopback', () => {
  // A canary, not a feature test. Every assertion in this file runs with
  // BRUNO_SSRF_ALLOWLIST set, and the variable is process-global and cached
  // inside url-validator. If a sibling suite in the same worker leaked an
  // assignment, or the reset here quietly stopped working, every SSRF-dependent
  // assertion in this file would keep passing for the wrong reason and nothing
  // would notice. This one fails if the allowlist has stopped being load-bearing.
  it('refuses ws://127.0.0.1 with the allowlist cleared', async () => {
    const harness = await startServer((socket) => socket.send('hi'));
    try {
      const root = await collection({ 'a.bru': bruWs('127.0.0.1', harness.port) });
      delete process.env.BRUNO_SSRF_ALLOWLIST;
      resetAllowlistCache();

      const [result] = await run(root);

      expect(result?.status).toBe(0);
      expect(result?.error).toMatch(/^Blocked:/);
      // Nothing was dialled: the server saw no frame at all.
      expect(harness.received).toEqual([]);
    } finally {
      // Restored on BOTH sides, in a finally, because a failure here would
      // otherwise leave the rest of the worker running without an allowlist.
      process.env.BRUNO_SSRF_ALLOWLIST = '127.0.0.1,localhost';
      resetAllowlistCache();
      await stop(harness);
    }
  }, 10000);
});

describe('a secret substituted into a frame stays out of the default result', () => {
  const SECRET = 'sup3r-s3cret-token';

  // Outbound frames are recorded AFTER {{var}} substitution, so the transcript is
  // the one place a value supplied in memory could reach a returned result.
  // `variables` is documented as the only correct way to pass a secret, which
  // makes this the claim standing behind that advice.
  it('never appears anywhere in the result under the default bounds', async () => {
    const harness = await startServer((socket) => socket.send('ack'));
    try {
      const root = await collection({ 'a.bru': bruWs('127.0.0.1', harness.port, '{{token}}') });

      const result = await runWithVariables(root, { token: SECRET }, { maxMessages: 1 });

      // The secret really was on the wire — otherwise its absence from the
      // result would prove nothing except that substitution had failed.
      expect(harness.received).toEqual([SECRET]);
      expect(JSON.stringify(result)).not.toContain(SECRET);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('appears once payloads are asked for, which is the opt-in working', async () => {
    const harness = await startServer((socket) => socket.send('ack'));
    try {
      const root = await collection({ 'a.bru': bruWs('127.0.0.1', harness.port, '{{token}}') });

      const result = await runWithVariables(
        root,
        { token: SECRET },
        { maxMessages: 1, includePayloads: true },
      );

      expect(JSON.stringify(result)).toContain(SECRET);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

// The run already refuses to let "zero requests" or "an empty group" pass in
// silence. A request that connects and sends nothing is the same failure one
// level down, and it used to be indistinguishable from a healthy session: it
// connects, records whatever the peer volunteers, and passes.
describe('a websocket request that sends no messages', () => {
  const noneSelected = (host: string, port: number) => `info:
  name: SendsNothing
  type: websocket
  seq: 1
websocket:
  url: ws://${host}:${port}
  message:
    - title: omitted
      message:
        type: text
        data: never-sent
    - title: string-false
      selected: "false"
      message:
        type: text
        data: also-never-sent
`;

  it('warns rather than passing silently, and names the fix', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    try {
      const results = await run(
        await collection({ 'quiet.yml': noneSelected('127.0.0.1', harness.port) }),
        { maxDurationMs: 300, includePayloads: true },
      );

      const [result] = results;
      // It still executes — this is a warning about intent, not a refusal.
      expect(result.websocket).toBeDefined();
      expect(result.warnings?.join(' ')).toMatch(/sends no messages/);
      expect(result.warnings?.join(' ')).toMatch(/selected: true/);
      // And the reason it is worth warning about: nothing went out.
      expect(result.websocket?.transcript.some((e) => e.direction === 'sent')).toBe(false);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('says nothing when a message really is selected', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    try {
      const results = await run(
        await collection({ 'yml.yml': ymlWs('127.0.0.1', harness.port) }),
        { maxMessages: 1, maxDurationMs: 2000 },
      );

      expect(results[0].warnings?.join(' ') ?? '').not.toMatch(/sends no messages/);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

// The `ws` constructor validates handshake headers and throws synchronously on a
// bad one. That throw used to escape this function entirely and be reported by a
// generic handler with no `url`, so a caller refusing several targets at once
// could not tell which had been rejected.
describe('a handshake header the constructor rejects', () => {
  const badHeader = (host: string, port: number) => `info:
  name: BadHeader
  type: websocket
  seq: 1
websocket:
  url: ws://${host}:${port}
  headers:
    - name: X-Broken
      value: "line-one\\r\\nInjected: yes"
  message:
    - title: first
      selected: true
      message:
        type: text
        data: hello
`;

  it('is refused with the target it refused, not with an empty url', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    try {
      const results = await run(
        await collection({ 'bad.yml': badHeader('127.0.0.1', harness.port) }),
        { maxDurationMs: 500 },
      );

      const [result] = results;
      expect(result.status).toBe(0);
      expect(result.error).toBeDefined();
      // The point of the fix: the refusal says WHICH target it was.
      expect(result.url).toContain(`127.0.0.1:${harness.port}`);
      // And a refusal is not an executed session.
      expect(result.websocket).toBeUndefined();
    } finally {
      await stop(harness);
    }
  }, 10000);
});

/**
 * What a declared message `type` does, and what it cannot do.
 *
 * Asserted from `harness.received` rather than from the transcript, because the
 * claim is about the bytes that reached a peer. That distinction is the whole
 * finding: every declared type was accepted, and every one produced a text frame
 * carrying the literal characters of whatever was written, so a payload of
 * `AQIDBA==` announced as binary arrived as eight ASCII characters and passed.
 *
 * Nothing decodes it now either — upstream has no binary WebSocket path at all,
 * and inventing one here would put bytes on the wire that Bruno's own runner
 * never would. The fix is that the request now says so.
 */
describe('a message type this transport cannot honour', () => {
  const typed = (host: string, port: number, type: string, data: string) => `info:
  name: Typed
  type: websocket
  seq: 1
websocket:
  url: ws://${host}:${port}
  message:
    - title: payload
      selected: true
      message:
        type: ${type}
        data: ${data}
`;

  const echoServer = () => startServer((socket) => {
    socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
  });

  it('still sends the frame, and says what it could not honour', async () => {
    const harness = await echoServer();
    try {
      const results = await run(
        await collection({ 'binary.yml': typed('127.0.0.1', harness.port, 'binary', 'AQIDBA==') }),
        { maxMessages: 1, maxDurationMs: 2000 },
      );

      const warnings = results[0].warnings?.join(' ') ?? '';
      expect(warnings).toMatch(/declares type "binary"/);
      // The characters, not four bytes — stated so the reader of a failing run
      // learns which of the two they actually sent.
      expect(harness.received).toEqual(['AQIDBA==']);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('names the gap for binary and base64 rather than implying a fixable setting', async () => {
    const harness = await echoServer();
    try {
      const results = await run(
        await collection({ 'b64.yml': typed('127.0.0.1', harness.port, 'base64', 'aGVsbG8=') }),
        { maxMessages: 1, maxDurationMs: 2000 },
      );

      expect(results[0].warnings?.join(' ') ?? '').toMatch(/no binary WebSocket path/);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('warns about a type nobody defined, which used to be accepted in silence', async () => {
    const harness = await echoServer();
    try {
      const results = await run(
        await collection({ 'bogus.yml': typed('127.0.0.1', harness.port, 'hologram', 'payload') }),
        { maxMessages: 1, maxDurationMs: 2000 },
      );

      const warnings = results[0].warnings?.join(' ') ?? '';
      expect(warnings).toMatch(/declares type "hologram"/);
      // Not the binary sentence: that one is about a gap in the format, and
      // attaching it to a typo would send someone looking for a missing feature.
      expect(warnings).not.toMatch(/no binary WebSocket path/);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('says nothing about the types it does honour', async () => {
    const harness = await echoServer();
    try {
      const results = await run(
        await collection({ 'text.yml': typed('127.0.0.1', harness.port, 'text', 'plain') }),
        { maxMessages: 1, maxDurationMs: 2000 },
      );

      expect(results[0].warnings?.join(' ') ?? '').not.toMatch(/declares type/);
      expect(harness.received).toEqual(['plain']);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('puts a structured payload on the wire as JSON, not as [object Object]', async () => {
    // The end of the path the parser test starts: a mapping authored in YAML
    // arrives at the peer as JSON. Proven here because the parser and the
    // transport could each be right while the pair still sent the wrong bytes.
    const harness = await echoServer();
    try {
      await run(
        await collection({
          'mapping.yml': `info:
  name: Structured
  type: websocket
  seq: 1
websocket:
  url: ws://127.0.0.1:${harness.port}
  message:
    - title: mapping
      selected: true
      message:
        type: json
        data:
          hello: world
`,
        }),
        { maxMessages: 1, maxDurationMs: 2000 },
      );

      expect(harness.received).toEqual(['{"hello":"world"}']);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

/**
 * A message that authored no payload.
 *
 * An empty frame is a protocol event in its own right — a peer can be waiting for
 * one — so fabricating it from a message that carries nothing is worse than
 * sending nothing at all. Both malformed shapes reach the same place: an entry
 * with no inner `message` object, and one with a `message` object but no `data`.
 *
 * Upstream's two send paths disagree on this. The per-message send guards with
 * `if (message && message.content)` and skips; the queue-everything-on-connect
 * path sends the empty frame. This follows the deliberate one.
 */
describe('a message carrying no payload', () => {
  const empty = (host: string, port: number, entry: string) => `info:
  name: Hollow
  type: websocket
  seq: 1
websocket:
  url: ws://${host}:${port}
  message:
    - title: real
      selected: true
      message:
        type: text
        data: sent
${entry}
`;

  const echoServer = () => startServer((socket) => {
    socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
  });

  it('is not sent, and the frames around it still are', async () => {
    const harness = await echoServer();
    try {
      const results = await run(
        await collection({
          'hollow.yml': empty('127.0.0.1', harness.port, '    - title: hollow\n      selected: true'),
        }),
        { maxMessages: 2, maxDurationMs: 2000 },
      );

      expect(harness.received).toEqual(['sent']);
      expect(results[0].warnings?.join(' ') ?? '').toMatch(/"hollow" carries no payload/);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('treats a message object with no data key the same way', async () => {
    const harness = await echoServer();
    try {
      const results = await run(
        await collection({
          'nodata.yml': empty(
            '127.0.0.1',
            harness.port,
            '    - title: nodata\n      selected: true\n      message:\n        type: text',
          ),
        }),
        { maxMessages: 2, maxDurationMs: 2000 },
      );

      expect(harness.received).toEqual(['sent']);
      expect(results[0].warnings?.join(' ') ?? '').toMatch(/"nodata" carries no payload/);
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('identifies an untitled message by position rather than by an empty name', async () => {
    const harness = await echoServer();
    try {
      const results = await run(
        await collection({
          'untitled.yml': empty('127.0.0.1', harness.port, '    - selected: true'),
        }),
        { maxMessages: 2, maxDurationMs: 2000 },
      );

      expect(results[0].warnings?.join(' ') ?? '').toMatch(/at index 1 carries no payload/);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

/**
 * A server that agrees to a subprotocol, which is the case an authored header could
 * not survive.
 *
 * `ws` validates the 101's `Sec-WebSocket-Protocol` against the list given to its
 * constructor, so a request that wrote the header and nothing else had its handshake
 * aborted the moment the server did what the header asked for — the failure this
 * proves is gone, and it needs a real handshake to prove.
 */
describe('a subprotocol the server agrees to', () => {
  const withProtocol = (host: string, port: number, value: string) => `info:
  name: Subprotocol
  type: websocket
  seq: 1
websocket:
  url: ws://${host}:${port}
  headers:
    - name: Sec-WebSocket-Protocol
      value: "${value}"
  message:
    - title: first
      selected: true
      message:
        type: text
        data: hello
`;

  it('completes the handshake and reports the protocol that was agreed', async () => {
    // Picks the SECOND name, which only works if the whole list was requested rather
    // than the header string treated as one protocol.
    const harness = await startServer(
      (socket) => { socket.on('message', (data) => socket.send(`echo:${data.toString()}`)); },
      { handleProtocols: (protocols) => (protocols.has('superchat') ? 'superchat' : false) },
    );
    try {
      const results = await run(
        await collection({
          'sub.yml': withProtocol('127.0.0.1', harness.port, 'chat, superchat'),
        }),
        { maxMessages: 1, maxDurationMs: 2000 },
      );

      const [result] = results;
      expect(result.error).toBeUndefined();
      expect(result.response_headers?.['sec-websocket-protocol']).toBe('superchat');
      expect(harness.received).toEqual(['hello']);
    } finally {
      await stop(harness);
    }
  }, 10000);

  // The flag is applied once, for every transport, rather than beside each place
  // that fills the field in. A WebSocket's headers come from its 101 and an
  // HTTP response's from the response, so a per-transport implementation is two
  // copies of one rule; this asserts the one copy reaches the 101.
  it('leaves out the 101 headers when includeResponseHeaders is false', async () => {
    const harness = await startServer(
      (socket) => { socket.on('message', (data) => socket.send(`echo:${data.toString()}`)); },
      { handleProtocols: (protocols) => (protocols.has('superchat') ? 'superchat' : false) },
    );
    try {
      const collectionRun = await RequestExecutor.executeCollection(
        await collection({
          'sub.yml': withProtocol('127.0.0.1', harness.port, 'chat, superchat'),
        }),
        {
          scriptRunner: TestRunner,
          includeResponseHeaders: false,
          websocket: { maxMessages: 1, maxDurationMs: 2000 },
        },
      );

      const [result] = collectionRun.groups.flatMap((g) => g.results);
      expect(result.error).toBeUndefined();
      expect(Object.keys(result)).not.toContain('response_headers');
    } finally {
      await stop(harness);
    }
  }, 10000);

  it('is refused, naming the mismatch, when the server picks nothing', async () => {
    const harness = await startServer(() => {}, { handleProtocols: () => false });
    try {
      const results = await run(
        await collection({ 'sub.yml': withProtocol('127.0.0.1', harness.port, 'chat') }),
        { maxDurationMs: 2000 },
      );

      // The refusal a caller wants: the request asked for `chat`, the server would
      // not have it. Before the protocol reached the constructor this same server
      // completed a handshake that had negotiated nothing.
      expect(results[0].error).toMatch(/subprotocol/i);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

/**
 * Pacing, against a peer that answers.
 *
 * The interleaving is the whole point and cannot be seen in a unit test: with every
 * message leaving in one tick, all three replies arrive after the last send, so a
 * send-wait-send exchange has no observable order to assert on.
 */
describe('a paced sequence against a peer that answers', () => {
  const three = (host: string, port: number) => `info:
  name: Paced
  type: websocket
  seq: 1
websocket:
  url: ws://${host}:${port}
  message:
    - title: one
      selected: true
      message:
        type: text
        data: one
    - title: two
      selected: true
      message:
        type: text
        data: two
    - title: three
      selected: true
      message:
        type: text
        data: three
`;

  it('records each reply between the sends it belongs to', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    try {
      const results = await run(
        await collection({ 'paced.yml': three('127.0.0.1', harness.port) }),
        { maxMessages: 3, maxDurationMs: 4000, sendIntervalMs: 120, includePayloads: true },
      );

      const [result] = results;
      expect(result.websocket?.transcript.map((entry) => entry.direction)).toEqual([
        'sent', 'received', 'sent', 'received', 'sent', 'received',
      ]);
      expect(result.websocket?.transcript.map((entry) => entry.payload)).toEqual([
        'one', 'echo:one', 'two', 'echo:two', 'three', 'echo:three',
      ]);
      expect(harness.received).toEqual(['one', 'two', 'three']);
    } finally {
      await stop(harness);
    }
  }, 15000);

  it('names the messages a clock too short for the sequence left unsent', async () => {
    const harness = await startServer((socket) => {
      socket.on('message', (data) => socket.send(`echo:${data.toString()}`));
    });
    try {
      const results = await run(
        await collection({ 'paced.yml': three('127.0.0.1', harness.port) }),
        { maxMessages: 10, maxDurationMs: 300, sendIntervalMs: 250 },
      );

      const [result] = results;
      expect(result.websocket?.stop_reason).toBe('timeout');
      expect(harness.received).toEqual(['one', 'two']);
      expect(result.warnings?.join(' ') ?? '').toMatch(/1 of 3 messages unsent: "three"/);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

describe('a binary frame the peer sends', () => {
  it('is recorded as binary and base64, with the wire length beside it', async () => {
    // Outbound binary is refused for the reason A4 recorded — upstream has no
    // binary send path — but a peer can still send one, and nothing proved what
    // happened to it. Decoding these bytes as UTF-8 would replace the invalid
    // sequences, so the payload has to come back base64 or it cannot be read at
    // all. 0x00 and 0xff are both invalid UTF-8 continuations, which is the point
    // of choosing them.
    const bytes = Buffer.from([0x00, 0x01, 0xff, 0xfe]);
    const harness = await startServer((socket) => {
      socket.on('message', () => socket.send(bytes, { binary: true }));
    });
    try {
      const [result] = await run(
        await collection({ 'bru.bru': bruWs('127.0.0.1', harness.port) }),
        { maxMessages: 1, includePayloads: true },
      );

      const received = result.websocket?.transcript.find((entry) => entry.direction === 'received');
      expect(received?.type).toBe('binary');
      expect(received?.payload).toBe(bytes.toString('base64'));
      expect(Buffer.from(received?.payload ?? '', 'base64')).toEqual(bytes);
      expect(received?.bytes).toBe(bytes.length);
    } finally {
      await stop(harness);
    }
  }, 10000);
});

describe('two WebSocket sessions in parallel groups', () => {
  it('hold their sockets open at the same time, and each keeps its own transcript', async () => {
    // Sequential behaviour was measured; parallel was not. A session that reads
    // from a socket for as long as its bounds allow is exactly the shape that
    // would serialise unnoticed, because both groups still finish and both
    // transcripts still look right. So the proof is the server's view: it must
    // have held two sockets open at once, which a serial run cannot produce.
    let open = 0;
    let peak = 0;
    const harness = await startServer((socket) => {
      open += 1;
      peak = Math.max(peak, open);
      socket.on('close', () => { open -= 1; });
      socket.on('message', (data) => {
        // Long enough that a serial run could not overlap the two sessions.
        setTimeout(() => socket.send(`echo:${data.toString()}`), 250);
      });
    });
    try {
      const root = await collection({
        'alpha.bru': bruWs('127.0.0.1', harness.port, 'from-alpha'),
        'beta.bru': bruWs('127.0.0.1', harness.port, 'from-beta').replace(
          'name: BruSocket',
          'name: BruSocketTwo',
        ),
      });
      const result = await RequestExecutor.executeCollection(root, {
        scriptRunner: TestRunner,
        parallel: true,
        groups: [
          { name: 'alice', requests: ['alpha.bru'] },
          { name: 'bob', requests: ['beta.bru'] },
        ],
        websocket: { maxMessages: 1, maxDurationMs: 4000, includePayloads: true },
      });

      expect(peak).toBe(2);
      expect(result.groups.map((group) => group.name)).toEqual(['alice', 'bob']);
      const payloads = result.groups.map(
        (group) => group.results[0]?.websocket?.transcript.map((entry) => entry.payload),
      );
      expect(payloads).toEqual([
        ['from-alpha', 'echo:from-alpha'],
        ['from-beta', 'echo:from-beta'],
      ]);
      expect(await closesSeen(harness, 2)).toBe(2);
    } finally {
      await stop(harness);
    }
  }, 15000);
});
