import { readFileSync } from 'node:fs';
import { decryptIdentityEnvelope } from '../src/tacit/identity-envelope.ts';
import { makeEvmPoolZk } from '../vendor/tacit/dapp/evm-pool-zk.js';
import { evmPoolKeys } from '../vendor/tacit/dapp/evm-pool-wallet.js';
import { poseidon2, poseidon3, poseidon4, poseidon5, poseidon7 } from '../vendor/tacit/dapp/vendor/tacit-poseidon.min.js';

const P: Record<number, (values: readonly bigint[]) => bigint> = { 2: poseidon2, 3: poseidon3, 4: poseidon4, 5: poseidon5, 7: poseidon7 };
const zk = makeEvmPoolZk<{ readonly poseidon: (values: readonly bigint[]) => bigint }>({ poseidon: (values: readonly bigint[]): bigint => P[values.length](values) });

const input = JSON.parse(readFileSync(process.argv[2] as string, 'utf8')) as { envelope: string; passphrase: string };
const key = await decryptIdentityEnvelope(input.envelope, input.passphrase);
const keys = evmPoolKeys(zk, key);
process.stdout.write(JSON.stringify({ address: keys.address, v: keys.v.toString(), A: keys.A.map((value: bigint): string => value.toString()), N: keys.N.map((value: bigint): string => value.toString()), pq: 'pq' in keys }));
