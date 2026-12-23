/**
 * Parent side of the sandbox process boundary.
 *
 * runInWorker forks the built worker (src/bruno/sandbox-worker.ts, emitted as
 * dist/bruno/sandbox-worker.js), sends it exactly one job, and returns the one
 * reply — turning the in-process runJob into a call that runs in a separate,
 * disposable process. The guarantees this adds over running runJob in-process,
 * and why each matters, are frozen in docs/sandbox-ipc-contract.md:
 *
 *   - scrubbed env: the child does not inherit the operator's environment, so a
 *     script that escapes the vm inside the child still cannot read the server's
 *     secrets — they are not in its address space.
 *   - isolated stdio: the child's stdout is piped, never inherited, so a script
 *     cannot write onto the parent's fd 1, which carries the MCP JSON-RPC stream.
 *   - a hard kill: a runaway script is bounded by SIGKILL on the child, an
 *     absolute wall-clock bound that the vm timeout — a V8 interrupt covering
 *     only work inside runInContext — cannot provide.
 *
 * This is defence-in-depth via an OS process, not a jail: it does not stop code
 * execution inside the child, it makes such execution worthless.
 */

import { fork as realFork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { deriveMaxConcurrency, readMachine, type MachineReadings } from './concurrency.js';
import {
  DEFAULT_TIMEOUT,
  READS_AFTER_SCRIPT,
  WORKER_ARGV_SENTINEL,
  failingResultFor,
  type SandboxJob,
  type SandboxJobResult,
} from './sandbox-worker.js';
import type {
  MockRequestData,
  MockResponseData,
  PreRequestScriptResult,
  ScriptResult,
  TestRunnerOptions,
} from './types.js';

/** Milliseconds allowed for spawn + prelude on top of the script's own budget. */
const DEFAULT_HANDSHAKE_OVERHEAD_MS = 1000;

/** The longest delay a Node timer holds; a longer one fires after 1ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** How long to wait after SIGTERM before escalating to SIGKILL. */
const DEFAULT_KILL_GRACE_MS = 200;

/** Cap on captured child stdout/stderr so a chatty script cannot exhaust memory. */
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * Concurrent children allowed at once. A 100-request collection must not fork
 * 100 cold starts simultaneously; excess jobs queue and run as slots free.
 *
 * A starting value only. `applyDerivedConcurrency` replaces it with a number
 * sized for this machine — 8 was wrong on a developer laptop and wrong in a
 * small container, in opposite directions.
 */
const DEFAULT_MAX_CONCURRENCY = 8;

export interface RunInWorkerOptions {
  /** Absolute path to the built worker (dist/bruno/sandbox-worker.js). */
  workerPath: string;
  /**
   * Environment for the child. Defaults to {} — a pure-compute worker needs
   * none of the operator's variables, and withholding them is the point.
   */
  env?: NodeJS.ProcessEnv;
  handshakeOverheadMs?: number;
  killGraceMs?: number;
  maxOutputBytes?: number;
  /** Injectable for tests; defaults to node:child_process fork. */
  fork?: typeof realFork;
}

/** Semaphore state, module-scoped so it bounds all callers together. */
let activeChildren = 0;
const waiters: Array<() => void> = [];
let maxConcurrency = DEFAULT_MAX_CONCURRENCY;

/**
 * What this machine can take, and what the semaphore falls back to whenever no
 * run is asking for anything else.
 */
let machineCeiling = DEFAULT_MAX_CONCURRENCY;

/**
 * The ceiling each run currently in flight asked for, one entry per run.
 *
 * Runs overlap: this process serves one MCP client, and nothing stops two
 * `run_collection` calls being in flight at once. The ceiling used to be a
 * single variable each run overwrote on its way in, which went wrong twice
 * over. Last writer won, so a run asking for 64 quietly re-capped a running one
 * at 2 (or the reverse), and nobody put the value back afterwards — a single
 * `maxConcurrency: 0` left the process unbounded for every run that followed
 * it, long after the run that asked had finished.
 */
const reservations: number[] = [];

/**
 * Coerce a requested ceiling.
 *
 * 0 is meaningful — unbounded — and is preserved rather than clamped up to 1.
 * Clamping it made unbounded the most serial setting available, the exact
 * opposite of what it says. Negative and fractional values are still coerced to
 * a usable integer.
 */
function coerceCeiling(n: number): number {
  return n === 0 ? 0 : Math.max(1, Math.floor(n));
}

/**
 * The ceiling in force: the largest thing any run in flight asked for, or the
 * machine's own when none is.
 *
 * Largest rather than smallest, because a reservation is that run's permission
 * to reach its own ceiling, not a limit it imposes on its neighbours. 0 is the
 * largest of all, being no ceiling.
 */
function effectiveCeiling(): number {
  if (reservations.length === 0) return machineCeiling;
  return reservations.includes(0) ? 0 : Math.max(...reservations);
}

function applyEffectiveCeiling(): void {
  maxConcurrency = effectiveCeiling();
  drainWaiters();
}

/**
 * Set the machine ceiling directly. Takes effect immediately unless a run is
 * holding a reservation, which outranks it until that run ends.
 */
export function setMaxConcurrency(n: number): void {
  machineCeiling = coerceCeiling(n);
  applyEffectiveCeiling();
}

/**
 * Claim a ceiling for one run. The returned function gives it back.
 *
 * `undefined` reserves the machine ceiling, so a run that asked for nothing
 * still holds a place and is not squeezed below what the machine allows by a
 * neighbour that asked for less.
 *
 * Releasing twice is a no-op rather than removing a matching reservation
 * belonging to another run: two runs asking for the same number are two
 * entries, and dropping the wrong one would leave a live run uncovered.
 */
export function reserveConcurrency(requested: number | undefined): () => void {
  const claim = requested === undefined ? machineCeiling : coerceCeiling(requested);
  reservations.push(claim);
  applyEffectiveCeiling();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    reservations.splice(reservations.indexOf(claim), 1);
    applyEffectiveCeiling();
  };
}

/** Hold a reservation for exactly as long as `run` takes, however it ends. */
export async function withReservedConcurrency<T>(
  requested: number | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const release = reserveConcurrency(requested);
  try {
    return await run();
  } finally {
    release();
  }
}

/** Reports the ceiling currently in force. Exists so a caller can assert it. */
export function currentMaxConcurrency(): number {
  return maxConcurrency;
}

/**
 * Sizes the fork semaphore for this machine and returns what it derived.
 *
 * It takes no per-run override any more. A run that wants a different ceiling
 * reserves one for its own duration with `reserveConcurrency`; writing it here
 * put one call's request into state shared by every other call. Deriving is
 * idempotent, so a run calling this cannot move the ceiling for anyone.
 */
export async function applyDerivedConcurrency(readings?: MachineReadings): Promise<number> {
  const derived = deriveMaxConcurrency(readings ?? (await readMachine()));
  setMaxConcurrency(derived);
  return derived;
}

/**
 * Starts whatever the new ceiling now has room for. Without this, raising the
 * cap — or lifting it to unbounded — would leave already-queued jobs waiting on
 * a limit that no longer applies.
 */
function drainWaiters(): void {
  while (waiters.length > 0 && (maxConcurrency === 0 || activeChildren < maxConcurrency)) {
    waiters.shift()!();
  }
}

function acquireSlot(): Promise<void> {
  if (maxConcurrency === 0 || activeChildren < maxConcurrency) {
    activeChildren++;
    return Promise.resolve();
  }
  return new Promise(resolve => {
    waiters.push(() => {
      activeChildren++;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeChildren--;
  const next = waiters.shift();
  if (next) {
    next();
  }
}

/**
 * Make a request body safe to cross the IPC channel.
 *
 * child.send() serializes with the default 'json' codec. A FormData or Blob
 * body has no JSON representation, so it arrives at the child as {} — a
 * pre-request script would then inspect an empty object instead of the
 * multipart/binary body it was handed. Switching the codec to
 * 'advanced' is not an option: structured clone throws on FormData rather than
 * degrading, and file contents / field values must not cross the boundary
 * regardless. So a non-serializable body is replaced with a truthful,
 * names-only descriptor. String, null and plain object/array bodies (JSON,
 * text, form-urlencoded-as-string) already serialize losslessly and pass
 * through unchanged.
 */
function toSerializableBody(body: unknown): unknown {
  if (body === null || body === undefined || typeof body === 'string') {
    return body;
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    // Part NAMES only — never the part values or file contents.
    return { type: 'multipart/form-data', parts: [...new Set(body.keys())] };
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return {
      type: 'blob',
      contentType: body.type || 'application/octet-stream',
      size: body.size,
    };
  }
  return body;
}

/**
 * Return a copy of the job whose request body is safe to send over IPC (see
 * toSerializableBody). A job with no request, or whose body already serializes
 * losslessly, is returned by identity so callers can cheaply detect the no-op.
 */
export function toSendableJob(job: SandboxJob): SandboxJob {
  if (!job.request) return job;
  const safe = toSerializableBody(job.request.body);
  if (safe === job.request.body) return job;
  return { ...job, request: { ...job.request, body: safe } };
}

/**
 * Run one job in a forked worker and resolve with its reply. Never rejects: a
 * child that crashes, times out, or never replies resolves as a failing result
 * of the job's kind, so a misbehaving script can never take down the caller.
 */
export async function runInWorker(
  job: SandboxJob,
  options: RunInWorkerOptions,
): Promise<SandboxJobResult> {
  const {
    workerPath,
    env = {},
    handshakeOverheadMs = DEFAULT_HANDSHAKE_OVERHEAD_MS,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    fork = realFork,
  } = options;

  await acquireSlot();

  return new Promise<SandboxJobResult>(resolve => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    // Undefined until fork() returns, and it may never return: fork() can throw
    // synchronously (EMFILE, ENOMEM, an unresolvable worker path), so every
    // teardown path below has to cope with there being no child at all.
    let child: ChildProcess | undefined;

    const cleanup = (): void => {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      // The SIGKILL escalation is deliberately NOT cleared: it is only ever
      // scheduled on the deadline path, and the caller is resolved before it
      // fires. Cancelling it would leave the runaway child alive.
      child?.removeAllListeners();
      child?.stdout?.removeAllListeners();
      child?.stderr?.removeAllListeners();
    };

    const finish = (result: SandboxJobResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseSlot();
      resolve(result);
    };

    // Escalating kill: ask politely, then force. The forced kill is the bound
    // the vm timeout cannot give — it holds no matter what the script left
    // spinning on the child's stack.
    const killChild = (): void => {
      if (!child) return;
      const doomed = child;
      doomed.kill('SIGTERM');
      // The handle is deliberately not kept: this escalation must never be
      // cancelled, or a runaway child would survive the SIGTERM it ignored.
      setTimeout(() => {
        doomed.kill('SIGKILL');
      }, killGraceMs);
    };

    // Everything from the fork onwards runs guarded. The slot was acquired
    // before this promise existed and is handed back only by finish(), which is
    // otherwise reachable only from a child-process listener — so a synchronous
    // throw here would escape holding the slot forever. The cap is module-wide
    // and small, so a handful of such throws would leave every later script run
    // waiting on acquireSlot() for the lifetime of the process: not a degraded
    // sandbox but a permanently wedged one.
    try {
      child = fork(workerPath, [WORKER_ARGV_SENTINEL], {
        // fd 1 (stdout) and fd 2 (stderr) are PIPED, never inherited: inheriting
        // fd 1 would let the child write onto the parent's MCP JSON-RPC stream.
        // fd 3 is the IPC channel the job and reply travel over.
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        // Scrubbed: the child gets only what the caller passed (default nothing),
        // never process.env.
        env,
      });

      // Captured, capped, and never written to the parent's stdout. Kept so a
      // failure can be explained without ever letting child output reach fd 1.
      let captured = '';
      const capture = (chunk: Buffer): void => {
        if (captured.length < maxOutputBytes) {
          captured += chunk.toString('utf8').slice(0, maxOutputBytes - captured.length);
        }
      };
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);

      // The script's budget, and the same again for each read that follows it: a
      // child killed during those reads loses everything the script did.
      const deadlineMs = Math.min(
        job.timeout * (1 + READS_AFTER_SCRIPT) + handshakeOverheadMs,
        MAX_TIMER_MS,
      );
      deadlineTimer = setTimeout(() => {
        killChild();
        finish(
          failingResultFor(
            job.kind,
            `sandbox worker exceeded its ${deadlineMs}ms budget and was terminated`,
          ),
        );
      }, deadlineMs);

      child.on('message', (reply: SandboxJobResult) => {
        finish(reply);
      });

      // Spawn failure, or the child died before replying. Either way it is a
      // failing result, not a thrown error the caller must catch.
      child.on('error', (error: Error) => {
        finish(
          failingResultFor(job.kind, `sandbox worker failed to run: ${error.message}`),
        );
      });
      child.on('exit', (code, signal) => {
        finish(
          failingResultFor(
            job.kind,
            `sandbox worker exited without a result (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
          ),
        );
      });

      child.send(toSendableJob(job), (error: Error | null) => {
        if (error) {
          finish(
            failingResultFor(
              job.kind,
              `sandbox worker could not receive the job: ${error.message}`,
            ),
          );
        }
      });
    } catch (error) {
      // If the throw came from child.send() the child is alive but will never be
      // told what to do, so it has to be killed rather than left orphaned.
      killChild();
      finish(
        failingResultFor(
          job.kind,
          `sandbox worker failed to start: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  });
}

/**
 * The seam request-executor runs scripts through. Its shape is exactly the two
 * static methods TestRunner already exposes, so the in-process runner and the
 * forked runner below are interchangeable and either can be injected.
 */
export interface ScriptRunner {
  runPreRequestScript(
    script: string,
    request: MockRequestData,
    options?: TestRunnerOptions,
  ): Promise<PreRequestScriptResult>;
  runScript(
    script: string,
    response: MockResponseData,
    options?: TestRunnerOptions,
  ): Promise<ScriptResult>;
}

/**
 * Absolute path to the built worker, resolved from this module's own location
 * at runtime. In the bundled ESM output tsup emits it at dist/, with the worker
 * entry at dist/bruno/sandbox-worker.js — __dirname (shimmed by tsup --shims in
 * ESM, native in the CJS test compile) points at dist/. Deliberately not an env
 * var: a worker path taken from the environment in the file meant to remove
 * code execution would reintroduce it.
 */
export function resolveWorkerPath(): string {
  return path.join(__dirname, 'bruno', 'sandbox-worker.js');
}

/**
 * Build a script runner that runs every non-empty script in a forked,
 * env-scrubbed, killable worker. Empty scripts short-circuit to the same shape
 * the in-process path returns, so a request without scripts never pays for a
 * fork.
 *
 * The worker path and the transport are parameters purely so this is testable
 * without depending on __dirname resolving to a real built worker: production
 * takes the defaults.
 */
export function createForkingScriptRunner(
  workerPath: string = resolveWorkerPath(),
  runner: typeof runInWorker = runInWorker,
): ScriptRunner {
  return {
    async runPreRequestScript(script, request, options) {
      if (!script || script.trim().length === 0) {
        return { variables: {}, mutations: {} };
      }
      const out = await runner(
        {
          kind: 'pre-request',
          script,
          request,
          timeout: options?.timeout ?? DEFAULT_TIMEOUT,
          variables: options?.variables,
          envVariables: options?.envVariables,
          scope: options?.scope,
        },
        { workerPath },
      );
      return out.result as PreRequestScriptResult;
    },

    async runScript(script, response, options) {
      const assertions = options?.assertions;
      const postResponseVars = options?.postResponseVars;
      const hasScript = Boolean(script) && script.trim().length > 0;
      // Declared assertions and post-response vars are each reason enough to
      // fork: gating on the script alone is what left a request that declares
      // them and no script never reaching the sandbox at all.
      if (
        !hasScript &&
        (!assertions || assertions.length === 0) &&
        (!postResponseVars || postResponseVars.length === 0)
      ) {
        return { results: [], variables: {} };
      }
      const out = await runner(
        {
          kind: 'test',
          script,
          request: options?.request,
          response,
          timeout: options?.timeout ?? DEFAULT_TIMEOUT,
          variables: options?.variables,
          envVariables: options?.envVariables,
          scope: options?.scope,
          assertions,
          postResponseVars,
        },
        { workerPath },
      );
      return out.result as ScriptResult;
    },
  };
}

/**
 * The production script runner. server.ts injects this; the in-process
 * TestRunner remains the executor's default so the test suite runs without
 * forking.
 */
export const forkingScriptRunner: ScriptRunner = createForkingScriptRunner();
