/**
 * The order a group's requests run in when their scripts have a say.
 */
import type { ParsedRequest } from '../../../src/bruno/request-discovery';
import { runInSequence, withWarning } from '../../../src/bruno/serial-group';
import type { RequestExecutionResult, ScriptFlow } from '../../../src/bruno/types';

const requests = ['A', 'B', 'C', 'D'].map((name) => ({
  yaml: { info: { name, type: 'http' }, http: { method: 'GET', url: 'https://x.test' } }, filePath: `${name}.yml`,
})) as unknown as ParsedRequest[];

type Script = (flow: ScriptFlow, visit: number) => void;

async function sequence(scripts: Record<string, Script>, bailAfter?: string, maxJumps?: number) {
  const order: string[] = [];
  const outcome = await runInSequence(requests, async (request, flow) => {
    const { name } = request.yaml.info;
    order.push(name);
    scripts[name]?.(flow, order.filter((seen) => seen === name).length);
    return { name } as RequestExecutionResult;
  }, () => bailAfter !== undefined && order.includes(bailAfter), maxJumps);
  return {
    order: order.join(''),
    error: outcome.error,
    reported: outcome.results.map((r) => r.name + (r.skipReason ? `:${r.skipReason}` : '')).join(' '),
    results: outcome.results,
  };
}

const goTo = (name: string | null): Script => (flow) => { flow.nextRequest = name; };

describe('runInSequence', () => {
  it('follows the given order when no script speaks', async () => {
    expect(await sequence({})).toMatchObject({ order: 'ABCD', reported: 'A B C D', error: undefined });
  });

  it('jumps forward and reports what it passed over', async () => {
    expect(await sequence({ A: goTo('C') })).toMatchObject({ order: 'ACD', reported: 'A C D B:script' });
  });

  it('jumps back and reports each run', async () => {
    const again: Script = (flow, visit) => { if (visit === 1) flow.nextRequest = 'A'; };
    expect(await sequence({ B: again })).toMatchObject({ order: 'ABABCD', reported: 'A B A B C D' });
  });

  it('ends the group on null, and on stop whatever name was given', async () => {
    const stopped = { order: 'AB', reported: 'A B C:script D:script', error: undefined };
    expect(await sequence({ B: goTo(null) })).toMatchObject(stopped);
    expect(await sequence({ B: (flow) => { flow.stop = true; flow.nextRequest = 'A'; } })).toMatchObject(stopped);
  });

  it('warns about a name the group lacks and goes on', async () => {
    const outcome = await sequence({ B: goTo('Nowhere') });
    expect(outcome.order).toBe('ABCD');
    expect(outcome.results.map((r) => r.warnings?.length ?? 0)).toEqual([0, 1, 0, 0]);
    expect(outcome.results[1]!.warnings![0]).toContain('no request named "Nowhere"');
  });

  it('allows exactly the given number of jumps', async () => {
    const times = (n: number): Script => (flow, visit) => { if (visit <= n) flow.nextRequest = 'A'; };
    expect(await sequence({ A: times(3) }, undefined, 3)).toMatchObject({ order: 'AAAABCD', error: undefined });
    const endless = await sequence({ A: times(4) }, undefined, 3);
    expect(endless).toMatchObject({ order: 'AAAA', reported: 'A B:script C:script D:script' });
    expect(endless.error).toContain('Stopped after 3 jumps');
  });

  it('keeps the last run of each request once it gave up', async () => {
    const seen: number[] = [];
    const outcome = await runInSequence(requests.slice(0, 2), async (_request, flow, index) => {
      seen.push(index);
      if (index === 1) flow.nextRequest = 'A';
      return { name: `run ${seen.length}` } as RequestExecutionResult;
    }, () => false, 2);
    expect(seen).toEqual([0, 1, 0, 1, 0, 1]);
    expect(outcome.results.map((r) => r.name)).toEqual(['run 5', 'run 6']);
  });

  it('lets a bail outrank a jump, and tells apart what was passed over before it', async () => {
    expect(await sequence({ A: goTo('C'), C: goTo('A') }, 'C'))
      .toMatchObject({ order: 'AC', reported: 'A C B:script D:bail' });
  });

  it('runs nothing after a bail in another group', async () => {
    const outcome = await runInSequence(requests, jest.fn(), () => true);
    expect(outcome.results.map((r) => r.skipReason)).toEqual(Array(4).fill('bail'));
  });
});

it('withWarning keeps the warnings already there', () => {
  const result = { name: 'A', warnings: ['one'] } as RequestExecutionResult;
  expect(withWarning(result, 'two').warnings).toEqual(['one', 'two']);
  expect(result.warnings).toEqual(['one']);
});
