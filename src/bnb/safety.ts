export const CHAIN_ID = 97;
export const DENOMINATION = 10_000_000_000_000_000n;
export const GAS_BUDGET = 50_000_000_000_000_000n;

export function requireTestnet(chain: unknown): void {
  if (chain !== '0x61') throw new Error('Only BSC testnet chain 97 is authorized');
}

export function reserveGas(spent: bigint, reserved: bigint, gas: bigint, price: bigint): bigint {
  if (spent < 0n || reserved < 0n || gas <= 0n || price <= 0n) throw new Error('Invalid gas accounting');
  const total = spent + reserved + gas * price;
  if (total > GAS_BUDGET) throw new Error('Aggregate gas budget exceeds .05 tBNB');
  return gas * price;
}

export function requireFunding(balance: bigint, maxFees: bigint): void {
  if (maxFees < 0n || maxFees > GAS_BUDGET || balance < DENOMINATION + maxFees) {
    throw new Error('Insufficient free faucet funding for denomination and reserved fees');
  }
}

export function validateReceipt(value: unknown, hash: string): Record<string, unknown> {
  const receipt = validateMinedReceipt(value, hash);
  if (receipt.status !== '0x1') throw new Error('Failed transaction receipt');
  return receipt;
}

export function validateMinedReceipt(value: unknown, hash: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Missing receipt');
  const receipt = Object.fromEntries(Object.entries(value));
  const fullHash = /^0x[0-9a-fA-F]{64}$/;
  const quantity = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;
  if (!fullHash.test(hash) || receipt.transactionHash !== hash || !['0x0', '0x1'].includes(String(receipt.status)) ||
      typeof receipt.blockHash !== 'string' || !fullHash.test(receipt.blockHash) ||
      typeof receipt.blockNumber !== 'string' || !quantity.test(receipt.blockNumber) ||
      typeof receipt.gasUsed !== 'string' || !quantity.test(receipt.gasUsed) || BigInt(receipt.gasUsed) === 0n ||
      typeof receipt.effectiveGasPrice !== 'string' || !quantity.test(receipt.effectiveGasPrice) || BigInt(receipt.effectiveGasPrice) === 0n ||
      !Array.isArray(receipt.logs)) {
    throw new Error('Failed or malformed transaction receipt');
  }
  return receipt;
}

export interface JournalEntry {
  readonly hash: string;
  readonly reservationWei: string;
  receipt?: Record<string, unknown>;
}

export interface JournalState {
  spentWei: string;
  readonly transactions: JournalEntry[];
}

export function accountMinedReceipt(state: JournalState, entry: JournalEntry, value: unknown): Record<string, unknown> {
  const mined = validateMinedReceipt(value, entry.hash);
  if (entry.receipt) {
    if (JSON.stringify(entry.receipt) !== JSON.stringify(mined)) throw new Error('Journaled receipt changed');
    return mined;
  }
  const fee = BigInt(String(mined.gasUsed)) * BigInt(String(mined.effectiveGasPrice));
  if (fee > BigInt(entry.reservationWei)) throw new Error('Actual fee exceeds reservation');
  const spent = BigInt(state.spentWei) + fee;
  const held = state.transactions.filter((tx) => tx !== entry && !tx.receipt).reduce((sum, tx) => sum + BigInt(tx.reservationWei), 0n);
  if (spent < 0n || spent + held > GAS_BUDGET) throw new Error('Aggregate gas budget exceeded');
  entry.receipt = mined;
  state.spentWei = spent.toString();
  return mined;
}

export async function reconcileJournal(state: JournalState, readReceipt: (hash: string) => Promise<unknown>,
  persist: () => Promise<void>): Promise<void> {
  let pending = false;
  let reverted = false;
  for (const entry of state.transactions) {
    const value = entry.receipt ?? await readReceipt(entry.hash);
    if (value === null) { pending = true; continue; }
    const mined = accountMinedReceipt(state, entry, value);
    await persist();
    if (mined.status === '0x0') reverted = true;
  }
  if (pending) throw new Error('Journaled receipt pending; no rebroadcast or new transaction allowed');
  if (reverted) throw new Error('Journaled transaction reverted; actual fees persisted; flow blocked');
}
