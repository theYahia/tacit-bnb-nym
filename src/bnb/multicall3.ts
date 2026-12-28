// Zero-dependency Multicall3 (0xcA11bde05977b3631167028862bE2a173976CA11)
// ABI encoder & decoder for batching multiple BSC / opBNB eth_call reads into
// a SINGLE JSON-RPC round-trip over the Nym mixnet (~3x mixnet RTT reduction).

export const MULTICALL3_ADDRESS: string = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const AGGREGATE3_SELECTOR: string = '82ad56cb'; // aggregate3((address,bool,bytes)[])
export const GET_ETH_BALANCE_SELECTOR: string = '4d2301cc'; // getEthBalance(address)
export const ERC20_BALANCE_OF_SELECTOR: string = '70a08231'; // balanceOf(address)
export const POOL_HEAD_SELECTOR: string = '8f7dcfa3'; // head()
export const POOL_EVER_KNOWN_ROOT_SELECTOR: string = '8269b1ce'; // everKnownRoot(bytes32)
export const POOL_ROOT_SIZE_SELECTOR: string = '6449b364'; // rootSize(bytes32)

export interface Multicall3Call {
  readonly target: string;
  readonly allowFailure: boolean;
  readonly callData: string;
}

export interface Multicall3Result {
  readonly success: boolean;
  readonly returnData: string;
}

export interface PoolSnapshot {
  readonly root: string;
  readonly leavesCount: bigint;
  readonly checkpointRootKnown: boolean;
  readonly checkpointRootSize: bigint;
  readonly poolBalanceWei: bigint;
  readonly exitBalanceWei: bigint;
}

function strip0x(hex: string): string {
  return hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
}

function padWord(value: bigint): string {
  if (value < 0n) throw new Error('MULTICALL3_NEGATIVE_WORD');
  return value.toString(16).padStart(64, '0');
}

function encodeAddressWord(address: string): string {
  const clean = strip0x(address).toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error('MULTICALL3_BAD_ADDRESS');
  return clean.padStart(64, '0');
}

function encodeBytes32Word(hex: string): string {
  const clean = strip0x(hex).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error('MULTICALL3_BAD_BYTES32');
  return clean;
}

function padBytesRight(hexNoPrefix: string): string {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hexNoPrefix)) throw new Error('MULTICALL3_BAD_BYTES');
  const paddedLen = Math.ceil(hexNoPrefix.length / 64) * 64;
  return hexNoPrefix.padEnd(paddedLen, '0');
}

export function encodeGetEthBalance(address: string): string {
  return '0x' + GET_ETH_BALANCE_SELECTOR + encodeAddressWord(address);
}

export function encodeErc20BalanceOf(address: string): string {
  return '0x' + ERC20_BALANCE_OF_SELECTOR + encodeAddressWord(address);
}

export function encodeEverKnownRoot(rootBytes32: string): string {
  return '0x' + POOL_EVER_KNOWN_ROOT_SELECTOR + encodeBytes32Word(rootBytes32);
}

export function encodeRootSize(rootBytes32: string): string {
  return '0x' + POOL_ROOT_SIZE_SELECTOR + encodeBytes32Word(rootBytes32);
}

export function encodeAggregate3(calls: readonly Multicall3Call[]): string {
  const n = calls.length;
  // Dynamic tuple encoding per element:
  //   word 0: address target
  //   word 1: bool allowFailure
  //   word 2: offset to callData bytes = 0x60 (96)
  //   word 3: callData.length
  //   word 4..: right-padded callData bytes
  const encodedTuples: string[] = [];
  for (const call of calls) {
    const dataHex = strip0x(call.callData).toLowerCase();
    const byteLen = dataHex.length / 2;
    if (!Number.isInteger(byteLen)) throw new Error('MULTICALL3_ODD_HEX');
    const tuple = encodeAddressWord(call.target)
      + padWord(call.allowFailure ? 1n : 0n)
      + padWord(96n)
      + padWord(BigInt(byteLen))
      + padBytesRight(dataHex);
    encodedTuples.push(tuple);
  }

  // Array body starts with n relative offsets (each 32 bytes) followed by tuple payloads.
  const offsetsBytes = BigInt(n) * 32n;
  let runningBytes = offsetsBytes;
  const offsets: string[] = [];
  for (const tuple of encodedTuples) {
    offsets.push(padWord(runningBytes));
    runningBytes += BigInt(tuple.length / 2);
  }

  // Top-level parameter 0 is dynamic array offset 0x20 (32), then array length n, then offsets, then tuples.
  return '0x' + AGGREGATE3_SELECTOR
    + padWord(32n)
    + padWord(BigInt(n))
    + offsets.join('')
    + encodedTuples.join('');
}

export function decodeAggregate3Result(rawHex: string): readonly Multicall3Result[] {
  const hex = strip0x(rawHex).toLowerCase();
  if (hex.length < 128 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) {
    throw new Error('MULTICALL3_DECODE_INVALID');
  }
  const readWord = (byteOffset: number): bigint => {
    const start = byteOffset * 2;
    if (start + 64 > hex.length) throw new Error('MULTICALL3_DECODE_OOB');
    return BigInt('0x' + hex.slice(start, start + 64));
  };

  const arrayOffset = Number(readWord(0));
  if (!Number.isSafeInteger(arrayOffset) || arrayOffset < 32) throw new Error('MULTICALL3_DECODE_OFFSET');
  const count = Number(readWord(arrayOffset));
  if (!Number.isSafeInteger(count) || count < 0 || count > 256) throw new Error('MULTICALL3_DECODE_COUNT');

  const elemHeadBase = arrayOffset + 32;
  const results: Multicall3Result[] = [];
  for (let i = 0; i < count; i++) {
    const relTupleOffset = Number(readWord(elemHeadBase + i * 32));
    const tupleBase = elemHeadBase + relTupleOffset;
    const successWord = readWord(tupleBase);
    if (successWord !== 0n && successWord !== 1n) throw new Error('MULTICALL3_DECODE_BOOL');
    const dataRelOffset = Number(readWord(tupleBase + 32));
    const dataLenBase = tupleBase + dataRelOffset;
    const dataByteLen = Number(readWord(dataLenBase));
    const dataHexStart = (dataLenBase + 32) * 2;
    const dataHexEnd = dataHexStart + dataByteLen * 2;
    if (!Number.isSafeInteger(dataByteLen) || dataByteLen < 0 || dataHexEnd > hex.length) {
      throw new Error('MULTICALL3_DECODE_DATA_OOB');
    }
    results.push(Object.freeze({
      success: successWord === 1n,
      returnData: '0x' + hex.slice(dataHexStart, dataHexEnd),
    }));
  }
  return Object.freeze(results);
}

export function buildPoolSnapshotCalls(params: {
  readonly pool: string;
  readonly exitRecipient: string;
  readonly checkpointRoot: string;
  readonly tokenAddress?: string;
}): readonly Multicall3Call[] {
  const isBep20 = params.tokenAddress !== undefined && BigInt(params.tokenAddress) !== 0n;
  return Object.freeze([
    { target: params.pool, allowFailure: false, callData: '0x' + POOL_HEAD_SELECTOR },
    { target: params.pool, allowFailure: false, callData: encodeEverKnownRoot(params.checkpointRoot) },
    { target: params.pool, allowFailure: true, callData: encodeRootSize(params.checkpointRoot) },
    isBep20
      ? { target: params.tokenAddress!, allowFailure: false, callData: encodeErc20BalanceOf(params.pool) }
      : { target: MULTICALL3_ADDRESS, allowFailure: false, callData: encodeGetEthBalance(params.pool) },
    isBep20
      ? { target: params.tokenAddress!, allowFailure: false, callData: encodeErc20BalanceOf(params.exitRecipient) }
      : { target: MULTICALL3_ADDRESS, allowFailure: false, callData: encodeGetEthBalance(params.exitRecipient) },
  ]);
}

export function decodePoolSnapshot(results: readonly Multicall3Result[]): PoolSnapshot {
  if (results.length !== 5) throw new Error('MULTICALL3_SNAPSHOT_LEN');
  const [headRes, knownRes, sizeRes, poolBalRes, exitBalRes] = results;
  if (!headRes.success || !knownRes.success || !poolBalRes.success || !exitBalRes.success) {
    throw new Error('MULTICALL3_SNAPSHOT_CALL_FAILED');
  }
  const headHex = strip0x(headRes.returnData);
  if (headHex.length !== 128) throw new Error('MULTICALL3_SNAPSHOT_HEAD_INVALID');
  return Object.freeze({
    root: '0x' + headHex.slice(0, 64),
    leavesCount: BigInt('0x' + headHex.slice(64, 128)),
    checkpointRootKnown: BigInt(knownRes.returnData) === 1n,
    checkpointRootSize: sizeRes.success && sizeRes.returnData.length === 66 ? BigInt(sizeRes.returnData) : 0n,
    poolBalanceWei: BigInt(poolBalRes.returnData),
    exitBalanceWei: BigInt(exitBalRes.returnData),
  });
}
