import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runReadOnlyCampaign } from '../src/tacit/read-only-campaign.ts';
import type { CampaignIdentity, CampaignOptions, FlowExecution, FlowExecutor, FlowResult } from '../src/tacit/read-only-campaign.ts';

function fixture(execute?: FlowExecutor): { options: CampaignOptions; advance: (ms: number) => void; controller: AbortController } {
  let time = 100;
  const controller = new AbortController();
  const identity: CampaignIdentity = { pool: 'pool', fromBlock: '0x0', headSelector: 'selector', transactTopic: 'topic',
    serviceId: 'service', chainId: 97, stateId: 'state', receiptId: 'receipt', runtimeId: 'runtime',
    clientId: 'client', workerId: 'worker', artifactsId: 'artifacts', browserId: 'browser' };
  const advance = (ms: number): void => { time += ms; };
  const executor: FlowExecutor = execute ?? (async (execution): Promise<FlowResult> => {
    execution.reserve({ requests: 1, bytes: 10, logs: 1 }, 1);
    advance(execution.phase === 'cold' ? 50 : execution.pairId * (execution.route === 'direct' ? 1 : 2));
    return { status: 'succeeded', identity: execution.identity, accountingComplete: true };
  });
  return { advance, controller, options: { identity, signal: controller.signal, now: (): number => time,
    bounds: { executions: 66, requests: 100, bytes: 1000, logs: 100, logBlockRange: 256, overallMs: 10000, coldMs: 100, warmMs: 100 },
    executors: { POOL_HISTORY: executor, POOL_RECOVERY_READ_ONLY: executor, POOL_RECEIPT_CONFIRMATION: executor } } };
}

test('finite three-flow schedule has exactly ten alternating warm pairs and separate cold pairs', async (): Promise<void> => {
  const setup = fixture();
  const evidence = await runReadOnlyCampaign(setup.options);
  assert.equal(evidence.status, 'completed');
  assert.equal(evidence.attempted, 66);
  assert.equal(evidence.samples.filter((sample) => sample.phase === 'cold').length, 6);
  assert.deepEqual(evidence.reserved, { requests: 66, bytes: 660, logs: 66 });
  for (const summary of evidence.warm) {
    assert.equal(summary.succeeded, 10);
    assert.equal(summary.scope, 'successful_warm_only_not_full_attempt_latency');
    assert.equal(summary.medianMs, summary.route === 'direct' ? 5.5 : 11);
    assert.equal(summary.p95Ms, summary.route === 'direct' ? 10 : 20);
    for (let pairId = 1; pairId <= 10; pairId++) {
      const pair = evidence.samples.filter((sample) => sample.flowId === summary.flowId && sample.pairId === pairId);
      assert.equal(pair.length, 2);
      assert.equal(pair[0].route, pairId % 2 === 1 ? 'direct' : 'nym');
      assert.equal(pair[1].order, 2);
    }
  }
  assert.equal(evidence.matchedWarmDeltas.length, 30);
  assert.equal(evidence.hardCancellationImplemented, false);
});

test('failures and elapsed deadlines are not zero-latency successes or retried', async (): Promise<void> => {
  let calls = 0;
  const setup = fixture(async (execution): Promise<FlowResult> => {
    calls++;
    setup.advance(execution.route === 'nym' ? 101 : 3);
    if (execution.route === 'direct') throw new Error('private executor detail');
    return { status: 'succeeded', identity: execution.identity, accountingComplete: true };
  });
  const evidence = await runReadOnlyCampaign(setup.options);
  assert.equal(calls, 66);
  assert.equal(evidence.status, 'completed_with_failures');
  assert.ok(evidence.samples.every((sample) => sample.status === 'failed' ? sample.elapsedMs === 3 : sample.status === 'timed_out' && sample.elapsedMs === 101));
  assert.ok(evidence.warm.every((summary) => summary.succeeded === 0 && summary.medianMs === null && summary.p95Ms === null));
  assert.equal(JSON.stringify(evidence).includes('private executor detail'), false);
});

test('every service, state, configuration and final-product identity field must match', async (): Promise<void> => {
  const keys: readonly (keyof CampaignIdentity)[] = ['pool', 'fromBlock', 'headSelector', 'transactTopic', 'serviceId', 'stateId', 'receiptId', 'runtimeId', 'clientId', 'workerId', 'artifactsId', 'browserId'];
  for (const key of keys) {
    const setup = fixture(async (execution): Promise<FlowResult> => ({ status: 'succeeded',
      identity: { ...execution.identity, [key]: 'changed' }, accountingComplete: true }));
    const evidence = await runReadOnlyCampaign(setup.options);
    assert.ok(evidence.samples.every((sample) => sample.status === 'identity_mismatch' && !sample.identityMatches));
    assert.equal(evidence.matchedWarmDeltas.length, 0);
    assert.equal(JSON.stringify(evidence).includes('changed'), false);
  }
});

test('budget refusal is latched even when executor catches it and never starts another sample', async (): Promise<void> => {
  let calls = 0;
  const setup = fixture(async (execution): Promise<FlowResult> => {
    calls++;
    try { execution.reserve({ requests: 101, bytes: 1, logs: 0 }, 0); } catch { /* Simulate a faulty executor. */ }
    setup.advance(1);
    return { status: 'succeeded', identity: execution.identity, accountingComplete: true };
  });
  const evidence = await runReadOnlyCampaign(setup.options);
  assert.equal(calls, 1);
  assert.equal(evidence.status, 'stopped');
  assert.equal(evidence.samples[0].status, 'budget_exceeded');
  assert.equal(evidence.samples.filter((sample) => sample.status === 'not_attempted').length, 65);
  assert.deepEqual(evidence.reserved, { requests: 0, bytes: 0, logs: 0 });
});

test('unknown accounting and oversized log range stop rather than invent observed zero consumption', async (): Promise<void> => {
  for (const invalidRange of [false, true]) {
    const setup = fixture(async (execution): Promise<FlowResult> => {
      if (invalidRange) execution.reserve({ requests: 1, bytes: 1, logs: 1 }, 257);
      return { status: 'succeeded', identity: execution.identity, accountingComplete: false };
    });
    const evidence = await runReadOnlyCampaign(setup.options);
    assert.equal(evidence.status, 'stopped');
    assert.equal(evidence.attempted, 1);
    assert.equal(evidence.samples[0].status, invalidRange ? 'budget_exceeded' : 'accounting_unknown');
  }
});

test('pre-cancellation executes nothing and cancellation during await discards late success', async (): Promise<void> => {
  const before = fixture();
  before.controller.abort();
  assert.equal((await runReadOnlyCampaign(before.options)).attempted, 0);
  const held = Promise.withResolvers<FlowResult>();
  const entered = Promise.withResolvers<FlowExecution>();
  const setup = fixture(async (execution): Promise<FlowResult> => { entered.resolve(execution); return await held.promise; });
  const pending = runReadOnlyCampaign(setup.options);
  const execution = await entered.promise;
  setup.controller.abort();
  setup.advance(7);
  held.resolve({ status: 'succeeded', identity: execution.identity, accountingComplete: true });
  const evidence = await pending;
  assert.equal(evidence.attempted, 1);
  assert.equal(evidence.samples[0].status, 'cancelled');
  assert.equal(evidence.samples[0].elapsedMs, 7);
  assert.equal(evidence.hardCancellationImplemented, false);
});

test('executor receives bounded deadline and overall/execution limits stop incomplete scheduling', async (): Promise<void> => {
  const setup = fixture(async (execution): Promise<FlowResult> => {
    assert.equal(execution.remainingMs(), 5);
    setup.advance(5);
    return { status: 'succeeded', identity: execution.identity, accountingComplete: true };
  });
  const evidence = await runReadOnlyCampaign({ ...setup.options, bounds: { ...setup.options.bounds, overallMs: 5 } });
  assert.equal(evidence.attempted, 1);
  assert.equal(evidence.status, 'stopped');
  assert.equal(evidence.samples[0].status, 'timed_out');
  const limited = fixture();
  const partial = await runReadOnlyCampaign({ ...limited.options, bounds: { ...limited.options.bounds, executions: 2 } });
  assert.equal(partial.attempted, 2);
  assert.equal(partial.status, 'stopped');
});

test('invalid bounds and backwards clocks fail closed without successful numeric substitution', async (): Promise<void> => {
  const setup = fixture();
  await assert.rejects(runReadOnlyCampaign({ ...setup.options, bounds: { ...setup.options.bounds, bytes: NaN } }), /CAMPAIGN_CONFIG/);
  const backwards = fixture(async (execution): Promise<FlowResult> => {
    backwards.advance(-1);
    return { status: 'succeeded', identity: execution.identity, accountingComplete: true };
  });
  const evidence = await runReadOnlyCampaign(backwards.options);
  assert.equal(evidence.samples[0].status, 'clock_invalid');
  assert.equal(evidence.samples[0].elapsedMs, null);
  assert.equal(evidence.elapsedMs, null);
});

test('output whitelist discards all extra executor identity/result fields', async (): Promise<void> => {
  const setup = fixture(async (execution): Promise<FlowResult> => {
    const result = { status: 'succeeded', identity: execution.identity, accountingComplete: true,
      notes: ['sensitive'], endpointBody: 'sensitive', ip: 'sensitive', error: 'sensitive' } satisfies FlowResult & {
        readonly notes: readonly string[]; readonly endpointBody: string; readonly ip: string; readonly error: string;
      };
    return result;
  });
  const evidence = await runReadOnlyCampaign(setup.options);
  assert.equal(JSON.stringify(evidence).includes('sensitive'), false);
  assert.equal(JSON.stringify(evidence).includes('service'), false);
  assert.deepEqual(Object.keys(evidence.samples[0]).sort(), ['deadlineMs', 'elapsedMs', 'flowId', 'gapMs', 'identityMatches', 'order', 'pairId', 'phase', 'route', 'status']);
});
