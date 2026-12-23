/**
 * Running a group's requests one after another, going where their scripts say.
 *
 * `bru.setNextRequest` and `bru.runner.stopExecution` act here, as they do in
 * Bruno's runner: a name is looked up among the requests of this group, and the
 * last script to give one decides.
 */
import type { ParsedRequest } from './request-discovery.js';
import { skippedRequestResult } from './run-result-builders.js';
import type { RequestExecutionResult, ScriptFlow } from './types.js';

/** Bruno's own limit. Past it, a run is taken for an endless loop. */
export const MAX_JUMPS = 10_000;

export interface SerialRun {
  /** In the order they ran, then the requests that never did. */
  results: RequestExecutionResult[];
  /** The scripts kept jumping. */
  error?: string;
}

export async function runInSequence(
  requests: readonly ParsedRequest[],
  run: (request: ParsedRequest, flow: ScriptFlow, index: number) => Promise<RequestExecutionResult>,
  bailed: () => boolean,
  maxJumps = MAX_JUMPS,
): Promise<SerialRun> {
  let results: RequestExecutionResult[] = [];
  /** The last result of each request, by its place in the group. */
  const ran = new Map<number, RequestExecutionResult>();
  let jumps = 0;
  let error: string | undefined;
  let position = 0;

  while (position < requests.length && !bailed()) {
    const flow: ScriptFlow = {};
    const index = position++;
    let result = await run(requests[index]!, flow, index);
    // A failure that ends the run outranks what the scripts of that request asked.
    if (!bailed() && flow.nextRequest !== undefined && !flow.stop) {
      const target = requests.findIndex((request) => request.yaml.info.name === flow.nextRequest);
      if (flow.nextRequest === null) {
        flow.stop = true;
      } else if (target === -1) {
        result = withWarning(result, `bru.setNextRequest: this group has no request named "${flow.nextRequest}", `
          + 'so the run went on to the next one');
      } else if (++jumps > maxJumps) {
        error = `Stopped after ${maxJumps} jumps made with bru.setNextRequest, which looks like an endless loop. `
          + 'Only the last run of each request is listed';
      } else {
        position = target;
      }
    }
    results.push(result);
    ran.set(index, result);
    if (flow.stop || error !== undefined) break;
  }

  // Thousands of copies of the same few answers would bury the error.
  if (error !== undefined) results = Array.from(ran.values());

  // Reported rather than left out, so that a short list does not read as a short
  // group. What a bail cut off is what still lay ahead; the rest was passed over.
  const cut = bailed();
  for (const [index, request] of requests.entries()) {
    if (!ran.has(index)) {
      results.push(skippedRequestResult(request, cut && index >= position ? 'bail' : 'script'));
    }
  }
  return { results, ...(error === undefined ? {} : { error }) };
}

export function withWarning(result: RequestExecutionResult, warning: string): RequestExecutionResult {
  return { ...result, warnings: [...(result.warnings ?? []), warning] };
}
