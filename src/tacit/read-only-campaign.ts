import type { ProtectedHistoryConfig } from './protected-lifecycle.ts';

export type CampaignFlow = 'POOL_HISTORY' | 'POOL_RECOVERY_READ_ONLY' | 'POOL_RECEIPT_CONFIRMATION';
export type CampaignRoute = 'direct' | 'nym';
export type CampaignPhase = 'cold' | 'warm';
export interface CampaignIdentity extends ProtectedHistoryConfig {
  readonly serviceId: string;
  readonly chainId: 97;
  readonly stateId: string;
  readonly receiptId: string;
  readonly runtimeId: string;
  readonly clientId: string;
  readonly workerId: string;
  readonly artifactsId: string;
  readonly browserId: string;
}
export interface CampaignCost {
  readonly requests: number;
  readonly bytes: number;
  readonly logs: number;
}
export interface CampaignBounds extends CampaignCost {
  readonly executions: number;
  readonly overallMs: number;
  readonly coldMs: number;
  readonly warmMs: number;
  readonly logBlockRange: number;
}
export type FlowResult =
  | { readonly status: 'succeeded'; readonly identity: CampaignIdentity; readonly accountingComplete: boolean }
  | { readonly status: 'failed' | 'timed_out' | 'cancelled'; readonly accountingComplete: boolean };
export interface FlowExecution {
  readonly flowId: CampaignFlow;
  readonly route: CampaignRoute;
  readonly phase: CampaignPhase;
  readonly pairId: number;
  readonly identity: CampaignIdentity;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly remainingMs: () => number;
  // Executors must reserve upper costs BEFORE work, including setup and cover traffic.
  readonly reserve: (cost: CampaignCost, logBlockRange: number) => void;
}
export type FlowExecutor = (execution: FlowExecution) => Promise<FlowResult>;
export interface CampaignOptions {
  readonly executors: Readonly<Record<CampaignFlow, FlowExecutor>>;
  readonly identity: CampaignIdentity;
  readonly bounds: CampaignBounds;
  readonly signal: AbortSignal;
  readonly now: () => number;
}
export type SampleStatus = 'not_attempted' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'identity_mismatch' | 'budget_exceeded' | 'accounting_unknown' | 'clock_invalid';
export interface CampaignSample {
  readonly flowId: CampaignFlow;
  readonly route: CampaignRoute;
  readonly phase: CampaignPhase;
  readonly pairId: number;
  readonly order: 1 | 2;
  readonly status: SampleStatus;
  readonly elapsedMs: number | null;
  readonly gapMs: number | null;
  readonly deadlineMs: number | null;
  readonly identityMatches: boolean;
}
export interface WarmSummary {
  readonly flowId: CampaignFlow;
  readonly route: CampaignRoute;
  readonly scope: 'successful_warm_only_not_full_attempt_latency';
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly timedOut: number;
  readonly cancelled: number;
  readonly notAttempted: number;
  readonly medianMs: number | null;
  readonly p95Ms: number | null;
}
export interface CampaignEvidence {
  readonly status: 'completed' | 'completed_with_failures' | 'stopped';
  readonly plannedExecutions: 66;
  readonly attempted: number;
  readonly elapsedMs: number | null;
  readonly reserved: CampaignCost;
  readonly hardCancellationImplemented: false;
  readonly samples: readonly CampaignSample[];
  readonly warm: readonly WarmSummary[];
  readonly matchedWarmDeltas: readonly { readonly flowId: CampaignFlow; readonly pairId: number; readonly nymMinusDirectMs: number }[];
}

const flows: readonly CampaignFlow[] = ['POOL_HISTORY', 'POOL_RECOVERY_READ_ONLY', 'POOL_RECEIPT_CONFIRMATION'];
const routes: readonly CampaignRoute[] = ['direct', 'nym'];
const identityKeys: readonly (keyof CampaignIdentity)[] = ['pool', 'fromBlock', 'headSelector', 'transactTopic', 'serviceId', 'chainId', 'stateId', 'receiptId', 'runtimeId', 'clientId', 'workerId', 'artifactsId', 'browserId'];

export async function runReadOnlyCampaign(options: CampaignOptions): Promise<CampaignEvidence> {
  const identity: CampaignIdentity = Object.freeze({ ...options.identity });
  const bounds = { ...options.bounds };
  const executors = { ...options.executors };
  const { now, signal } = options;
  if (identity.chainId !== 97 || identityKeys.some((key) => {
    const value = identity[key];
    return key !== 'chainId' && (typeof value !== 'string' || value.length === 0);
  }) ||
    Object.values(bounds).some((value) => !Number.isSafeInteger(value) || value <= 0) || bounds.executions > 66 ||
    flows.some((flow) => typeof executors[flow] !== 'function')) throw new Error('CAMPAIGN_CONFIG');
  const samples: CampaignSample[] = [];
  for (let pairId = 0; pairId <= 10; pairId++) {
    for (let offset = 0; offset < flows.length; offset++) {
      const flowId = flows[(offset + pairId) % flows.length];
      const order: readonly CampaignRoute[] = pairId % 2 === 0 && pairId !== 0 ? ['nym', 'direct'] : routes;
      for (const [index, route] of order.entries()) samples.push({ flowId, route, pairId, phase: pairId === 0 ? 'cold' : 'warm',
        order: index === 0 ? 1 : 2, status: 'not_attempted', elapsedMs: null, gapMs: null, deadlineMs: null, identityMatches: false });
    }
  }
  let previousClock = -Infinity;
  function clock(): number {
    const value = now();
    if (!Number.isFinite(value) || value < previousClock) throw new Error('CAMPAIGN_CLOCK');
    previousClock = value;
    return value;
  }
  const start = clock();
  const overallDeadline = start + bounds.overallMs;
  if (!Number.isFinite(overallDeadline)) throw new Error('CAMPAIGN_CONFIG');
  let lastEnd = start;
  let attempted = 0;
  let stopped = false;
  let clockInvalid = false;
  const reserved = { requests: 0, bytes: 0, logs: 0 };
  for (const [index, sample] of samples.entries()) {
    let began: number;
    try { began = clock(); } catch { clockInvalid = true; stopped = true; break; }
    if (signal.aborted || began >= overallDeadline || attempted >= bounds.executions) { stopped = true; break; }
    const duration = sample.phase === 'cold' ? bounds.coldMs : bounds.warmMs;
    const deadline = Math.min(began + duration, overallDeadline);
    let budgetFailed = false;
    let active = true;
    let result: FlowResult | undefined;
    let status: SampleStatus = 'failed';
    attempted++;
    try {
      // This await cannot forcibly cancel a hung executor; deadlines require executor cooperation.
      result = await executors[sample.flowId]({ flowId: sample.flowId, route: sample.route, phase: sample.phase,
        pairId: sample.pairId, identity, signal, deadlineMs: deadline,
        remainingMs: (): number => Math.max(0, deadline - clock()),
        reserve(cost, range): void {
          if (!active || signal.aborted || clock() >= deadline ||
            !Number.isSafeInteger(range) || range < 0 || range > bounds.logBlockRange ||
            (['requests', 'bytes', 'logs'] satisfies readonly (keyof CampaignCost)[]).some((key) =>
              !Number.isSafeInteger(cost[key]) || cost[key] < 0 || cost[key] > bounds[key] - reserved[key])) {
            budgetFailed = true;
            throw new Error('CAMPAIGN_BUDGET');
          }
          reserved.requests += cost.requests;
          reserved.bytes += cost.bytes;
          reserved.logs += cost.logs;
        } });
      status = result.status;
    } catch { /* Executor exceptions are deliberately discarded, never serialized. */ }
    finally { active = false; }
    let ended: number | null = null;
    try { ended = clock(); } catch { clockInvalid = true; status = 'clock_invalid'; stopped = true; }
    let identityMatches = false;
    if (ended !== null) {
      if (signal.aborted || status === 'cancelled') { status = 'cancelled'; stopped = true; }
      else if (ended >= deadline || status === 'timed_out') status = 'timed_out';
      else if (budgetFailed) status = 'budget_exceeded';
      else if (result && !result.accountingComplete) status = 'accounting_unknown';
      else if (result?.status === 'succeeded') {
        const observed = result.identity;
        try { identityMatches = identityKeys.every((key) => observed[key] === identity[key]); }
        catch { identityMatches = false; }
        status = identityMatches ? 'succeeded' : 'identity_mismatch';
      }
      if (budgetFailed || result?.accountingComplete === false || ended >= overallDeadline) stopped = true;
    }
    samples[index] = { ...sample, status, elapsedMs: ended === null ? null : ended - began,
      gapMs: began - lastEnd, deadlineMs: deadline - began, identityMatches };
    if (ended !== null) lastEnd = ended;
    if (stopped) break;
  }
  const warm: WarmSummary[] = [];
  const matchedWarmDeltas: { flowId: CampaignFlow; pairId: number; nymMinusDirectMs: number }[] = [];
  for (const flowId of flows) {
    for (const route of routes) {
      const selected = samples.filter((sample) => sample.flowId === flowId && sample.route === route && sample.phase === 'warm');
      const values = selected.flatMap((sample) => sample.status === 'succeeded' && sample.elapsedMs !== null ? [sample.elapsedMs] : []).sort((a, b) => a - b);
      const middle = Math.floor(values.length / 2);
      warm.push({ flowId, route, scope: 'successful_warm_only_not_full_attempt_latency',
        attempted: selected.filter((sample) => sample.status !== 'not_attempted').length, succeeded: values.length,
        failed: selected.filter((sample) => !['not_attempted', 'succeeded', 'timed_out', 'cancelled'].includes(sample.status)).length,
        timedOut: selected.filter((sample) => sample.status === 'timed_out').length,
        cancelled: selected.filter((sample) => sample.status === 'cancelled').length,
        notAttempted: selected.filter((sample) => sample.status === 'not_attempted').length,
        medianMs: values.length === 0 ? null : values.length % 2 === 0 ? (values[middle - 1] + values[middle]) / 2 : values[middle],
        p95Ms: values.length === 0 ? null : values[Math.ceil(0.95 * values.length) - 1] });
    }
    for (let pairId = 1; pairId <= 10; pairId++) {
      const direct = samples.find((sample) => sample.flowId === flowId && sample.pairId === pairId && sample.route === 'direct');
      const nym = samples.find((sample) => sample.flowId === flowId && sample.pairId === pairId && sample.route === 'nym');
      if (direct?.status === 'succeeded' && nym?.status === 'succeeded' && direct.elapsedMs !== null && nym.elapsedMs !== null)
        matchedWarmDeltas.push({ flowId, pairId, nymMinusDirectMs: nym.elapsedMs - direct.elapsedMs });
    }
  }
  return { status: stopped ? 'stopped' : samples.every((sample) => sample.status === 'succeeded') ? 'completed' : 'completed_with_failures',
    plannedExecutions: 66, attempted, elapsedMs: clockInvalid ? null : lastEnd - start,
    reserved: { ...reserved }, hardCancellationImplemented: false, samples, warm, matchedWarmDeltas };
}
