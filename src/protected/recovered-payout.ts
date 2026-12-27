import { assertRecoveryScope, parseRecoveryRecord } from '../tacit/user-recovery.ts';
import type { RecoveryRecord, RecoveryScope } from '../tacit/user-recovery.ts';
import type { RecoveredPayout } from './payout-runtime.ts';
import type { BroadcastState } from '../tacit/broadcast.ts';
import { SingleBroadcast } from '../tacit/broadcast.ts';
import { validateMinedReceipt } from '../bnb/safety.ts';
import type { ProductionHistory } from '../tacit/production-core.ts';
import type { ProtectedTransport } from './transport.ts';
import { PAYOUT_TRANSACT_TOPIC } from './production-payout.ts';
import { makeEvmPoolZk } from '../../vendor/tacit/dapp/evm-pool-zk.js';
import { poseidon2 } from '../../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';
const tree = makeEvmPoolZk({ poseidon: (values: readonly bigint[]): bigint => poseidon2(values) });

type AttemptedState = Exclude<BroadcastState, { readonly status: 'idle' }>;
export interface RecoveryReader {
  readReceipt(hash: string): Promise<unknown>;
  readTransaction(hash: string): Promise<unknown>;
  readBlockHash(number: string): Promise<unknown>;
  readHistory(block: { readonly number: string; readonly hash: string }): Promise<ProductionHistory>;
  qualify(record: RecoveryRecord): Promise<void>;
}

export function verifyRecoveredEffect(record: RecoveryRecord, state: AttemptedState,
  receiptValue: unknown, history: ProductionHistory): boolean {
  try {
    record = parseRecoveryRecord(record);
    if (state.status !== 'confirmed' || history.tipHash !== state.blockHash) return false;
    const receipt = validateMinedReceipt(receiptValue, state.hash);
    if (receipt.blockHash !== state.blockHash || receipt.blockNumber !== state.blockNumber || receipt.status !== '0x1') return false;
    const expectation = record.expectation;
    if (expectation.sourceLeaves.some((leaf, index) => history.leaves[index] !== BigInt(leaf)) ||
      expectation.inputNullifiers.some((nf) => nf !== '0' && !history.spent.has(nf))) return false;
    const events = history.transacts.filter((event) => event.transactionHash === state.hash && event.blockHash === state.blockHash &&
      event.blockNumber === state.blockNumber && event.address === record.pool);
    if (events.length !== 1) return false;
    const event = events[0];
    if (event === undefined || event.transactionIndex !== receipt.transactionIndex) return false;
    const logs: unknown = receipt.logs;
    if (!Array.isArray(logs)) return false;
    const matching = logs.filter((log: unknown) => typeof log === 'object' && log !== null &&
      Reflect.get(log, 'address') === record.pool && Array.isArray(Reflect.get(log, 'topics')) &&
      Reflect.get(log, 'topics')[0] === PAYOUT_TRANSACT_TOPIC);
    if (matching.length !== 1) return false;
    const log: unknown = matching[0];
    if (typeof log !== 'object' || log === null || Reflect.get(log, 'removed') !== false ||
      Reflect.get(log, 'transactionHash') !== state.hash || Reflect.get(log, 'blockHash') !== state.blockHash ||
      Reflect.get(log, 'blockNumber') !== state.blockNumber || Reflect.get(log, 'transactionIndex') !== event.transactionIndex ||
      Reflect.get(log, 'logIndex') !== event.logIndex || Reflect.get(log, 'data') !== event.data ||
      JSON.stringify(Reflect.get(log, 'topics')) !== JSON.stringify(event.topics)) return false;
    const word = (value: bigint): string => BigInt.asUintN(256, value).toString(16).padStart(64, '0');
    const memo = (value: string): string => word(BigInt((value.length - 2) / 2)) + value.slice(2).padEnd(Math.ceil((value.length - 2) / 64) * 64, '0');
    const first = memo(expectation.outputs[0]?.memo ?? '');
    const second = memo(expectation.outputs[1]?.memo ?? '');
    const expected = expectation.outputs.map((output) => word(BigInt(output.leaf))).join('') + word(event.firstIndex) + word(event.newRoot) +
      word(record.kind === 'exit' ? BigInt(expectation.recipient) : 0n) + word(record.kind === 'exit' ? -BigInt(expectation.amountWei) : 0n) +
      word(0n) + word(0n) + word(320n) + word(320n + BigInt(first.length / 2)) + first + second;
    if (event.data !== '0x' + expected || event.topics[0] !== PAYOUT_TRANSACT_TOPIC ||
      event.topics[1] !== '0x' + word(BigInt(expectation.inputNullifiers[0] ?? '-1')) ||
      event.topics[2] !== '0x' + word(BigInt(expectation.inputNullifiers[1] ?? '-1')) ||
      event.firstIndex < BigInt(expectation.sourceLeaves.length)) return false;
    if (record.kind === 'payment') {
      return event.firstIndex === BigInt(expectation.sourceLeaves.length) &&
        event.newRoot === BigInt(record.publicSignals[2] ?? '-1') && expectation.outputs.every((output, slot) => {
        const index = Number(event.firstIndex) + slot;
        return history.leaves[index] === BigInt(output.leaf) && history.outputs.some((item) =>
          item.index === index && item.leaf === BigInt(output.leaf) && item.memo === output.memo);
      });
    }
    return event.firstIndex <= BigInt(history.leaves.length) && event.firstIndex % 2n === 0n &&
      tree.tree(history.leaves.slice(0, Number(event.firstIndex))).root === event.newRoot &&
      expectation.outputs.every((output) => output.leaf === '0' && output.memo === '0x');
  } catch { return false; }
}

export function createRecoveredPayout(input: RecoveryRecord, reader: RecoveryReader, expected?: RecoveryScope): RecoveredPayout {
  const record = parseRecoveryRecord(input);
  const scope = expected === undefined ? undefined : Object.freeze({ ...expected });
  if (scope !== undefined) assertRecoveryScope(record, scope);
  else if (record.version === 2) throw new Error('RECOVERY_EXPECTED_SCOPE_REQUIRED');
  if (record.stage.type === 'intent') throw new Error('RECOVERY_TRANSACTION_IDENTITY_UNKNOWN');
  const restored: AttemptedState = record.stage.type === 'mined' ? record.stage.state :
    Object.freeze({ status: 'unknown', hash: record.stage.hash, reservationWei: record.stage.reservationWei });
  const captured = Object.freeze({ readReceipt: reader.readReceipt.bind(reader), readTransaction: reader.readTransaction.bind(reader),
    readBlockHash: reader.readBlockHash.bind(reader), readHistory: reader.readHistory.bind(reader), qualify: reader.qualify.bind(reader) });
  let receipt: unknown;
  let terminal: Extract<BroadcastState, { readonly status: 'confirmed' | 'reverted' }> | null =
    restored.status === 'unknown' ? null : restored;
  let current: AttemptedState = restored;
  const controller = new SingleBroadcast({ hashSigned: (): never => { throw new Error('RECOVERY_SEND_FORBIDDEN'); },
    sendRaw: async (): Promise<never> => { throw new Error('RECOVERY_SEND_FORBIDDEN'); }, persist: async (): Promise<void> => {},
    readReceipt: async (hash): Promise<unknown> => {
      if (scope !== undefined) assertRecoveryScope(record, scope);
      await captured.qualify(record);
      if (scope !== undefined) assertRecoveryScope(record, scope);
      receipt = await captured.readReceipt(hash);
      if (receipt === null) return null;
      const mined = validateMinedReceipt(receipt, hash);
      const tx = await captured.readTransaction(hash);
      const requested = record.transaction;
      const quantity = (value: string): string => '0x' + BigInt(value).toString(16);
      if (typeof tx !== 'object' || tx === null || Reflect.get(tx, 'hash') !== hash ||
        Reflect.get(tx, 'type') !== (requested.pricing.type === 'legacy' ? '0x0' : '0x2') ||
        Reflect.get(tx, 'chainId') !== '0x61' || Reflect.get(tx, 'from') !== requested.sender || Reflect.get(tx, 'to') !== requested.to ||
        Reflect.get(tx, 'nonce') !== quantity(requested.nonce) || Reflect.get(tx, 'value') !== quantity(requested.value) ||
        Reflect.get(tx, 'gas') !== quantity(requested.gasLimit) || Reflect.get(tx, 'input') !== requested.data ||
        Reflect.get(tx, 'blockHash') !== mined.blockHash || Reflect.get(tx, 'blockNumber') !== mined.blockNumber ||
        Reflect.get(tx, 'transactionIndex') !== mined.transactionIndex) throw new Error('RECOVERY_TRANSACTION_MISMATCH');
      for (const [key, value] of Object.entries(requested.pricing)) {
        if (key !== 'type' && Reflect.get(tx, key) !== quantity(value)) throw new Error('RECOVERY_TRANSACTION_MISMATCH');
      }
      return receipt;
    }, readBlockHash: captured.readBlockHash,
    validateReceipt: (value): void => {
      const tx = record.transaction;
      const maxPrice = BigInt(tx.pricing.type === 'legacy' ? tx.pricing.gasPrice : tx.pricing.maxFeePerGas);
      if (value.from !== tx.sender || value.to !== tx.to || BigInt(String(value.gasUsed)) > BigInt(tx.gasLimit) ||
        BigInt(String(value.effectiveGasPrice)) > maxPrice) throw new Error('RECOVERY_RECEIPT_MISMATCH');
    }, validateEffect: async (state): Promise<void> => {
      if (state.status === 'reverted') return;
      const history = await captured.readHistory({ number: state.blockNumber, hash: state.blockHash });
      if (!verifyRecoveredEffect(record, state, receipt, history) ||
        await captured.readBlockHash(state.blockNumber) !== state.blockHash) throw new Error('RECOVERY_EFFECT_UNVERIFIED');
    } }, restored);
  return Object.freeze({ snapshot: (): AttemptedState => current, reconcile: async (): Promise<AttemptedState> => {
    try {
      const state = await controller.reconcile();
      if (state.status === 'idle') throw new Error('RECOVERY_IDLE_FORBIDDEN');
      if (state.status !== 'unknown' && terminal !== null && JSON.stringify(state) !== JSON.stringify(terminal))
        throw new Error('RECOVERY_RECEIPT_CHANGED');
      terminal = state.status === 'unknown' ? null : state;
      current = state;
      return current;
    } catch (error) {
      current = Object.freeze({ status: 'unknown', hash: restored.hash, reservationWei: restored.reservationWei });
      throw error;
    }
  } });
}

export function createRecoveryReader(transport: ProtectedTransport): RecoveryReader {
  return {
    readReceipt: async (hash): Promise<unknown> => await transport.rpc('eth_getTransactionReceipt', [hash]),
    readTransaction: async (hash): Promise<unknown> => await transport.rpc('eth_getTransactionByHash', [hash]),
    readBlockHash: async (number): Promise<unknown> => {
      const value = await transport.rpc('eth_getBlockByNumber', [number, false]);
      return typeof value === 'object' && value !== null ? Reflect.get(value, 'hash') : null;
    },
    readHistory: async (): Promise<never> => { throw new Error('RECOVERY_QUALIFIED_HISTORY_CONFIG_REQUIRED'); },
    qualify: async (): Promise<never> => { throw new Error('RECOVERY_DEPLOYMENT_RUNTIME_AND_LIVE_SCOPE_REQUIRED'); },
  };
}
