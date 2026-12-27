import { createHash } from 'node:crypto';

export interface ArtifactIdentity {
  readonly bytes: number;
  readonly sha256: string;
  readonly blake2b512?: string;
}

export const EXISTING_PTAU: ArtifactIdentity = Object.freeze({
  bytes: 75580568,
  sha256: '1c401abb57c9ce531370f3015c3e75c0892e0f32b8b1e94ace0f6682d9695922',
  blake2b512: '6a6277a2f74e1073601b4f9fed6e1e55226917efb0f0db8a07d98ab01df1ccf43eb0e8c3159432acd4960e2f29fe84a4198501fa54c8dad9e43297453efec125',
});

export function qualifyIdentity(bytes: Uint8Array, expected: ArtifactIdentity): ArtifactIdentity {
  if (!Number.isSafeInteger(expected.bytes) || expected.bytes <= 0 || !/^[0-9a-f]{64}$/.test(expected.sha256)
    || (expected.blake2b512 !== undefined && !/^[0-9a-f]{128}$/.test(expected.blake2b512))) throw new Error('Invalid artifact identity');
  if (bytes.byteLength !== expected.bytes) throw new Error('Artifact size mismatch');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== expected.sha256) throw new Error('Artifact SHA256 mismatch');
  if (expected.blake2b512 !== undefined) {
    const blake2b512 = createHash('blake2b512').update(bytes).digest('hex');
    if (blake2b512 !== expected.blake2b512) throw new Error('Artifact BLAKE2b512 mismatch');
    return { bytes: bytes.byteLength, sha256, blake2b512 };
  }
  return { bytes: bytes.byteLength, sha256 };
}

export interface BinarySection {
  readonly id: number;
  readonly offset: number;
  readonly bytes: number;
}

export function inspectContainer(bytes: Uint8Array, magic: 'ptau' | 'zkey' | 'r1cs'): readonly BinarySection[] {
  const buffer = Buffer.from(bytes);
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== magic || buffer.readUInt32LE(4) !== 1) throw new Error('Invalid binary container header');
  const count = buffer.readUInt32LE(8);
  if (count === 0 || count > 64) throw new Error('Invalid binary section count');
  const sections: BinarySection[] = [];
  let offset = 12;
  for (let index = 0; index < count; index++) {
    if (offset + 12 > buffer.length) throw new Error('Truncated binary section header');
    const id = buffer.readUInt32LE(offset);
    const size = buffer.readBigUInt64LE(offset + 4);
    offset += 12;
    if (id === 0 || sections.some((section) => section.id === id)) throw new Error('Invalid or duplicate binary section');
    if (size > BigInt(buffer.length - offset)) throw new Error('Truncated binary section');
    const length = Number(size);
    sections.push({ id, offset, bytes: length });
    offset += length;
  }
  if (offset !== buffer.length) throw new Error('Trailing binary bytes');
  return sections;
}

export function countOpcodes(hex: string): Readonly<Record<string, number>> {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) throw new Error('Invalid bytecode');
  const bytes = Buffer.from(hex, 'hex');
  const selected: Readonly<Record<number, string>> = { 0x5f: 'PUSH0', 0x5c: 'TLOAD', 0x5d: 'TSTORE', 0x5e: 'MCOPY', 0x49: 'BLOBHASH', 0x4a: 'BLOBBASEFEE' };
  const counts: Record<string, number> = { PUSH0: 0, TLOAD: 0, TSTORE: 0, MCOPY: 0, BLOBHASH: 0, BLOBBASEFEE: 0 };
  for (let offset = 0; offset < bytes.length; offset++) {
    const opcode = bytes[offset];
    if (opcode === undefined) throw new Error('Missing opcode');
    const name = selected[opcode];
    if (name !== undefined) counts[name] = (counts[name] ?? 0) + 1;
    if (opcode >= 0x60 && opcode <= 0x7f) offset += opcode - 0x5f;
  }
  return counts;
}

export function requireVerificationSuccess(exitStatus: number | null, stdout: string, marker: string): void {
  const lines = stdout.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const final = lines.at(-1)?.replace(/^\[INFO\]\s+snarkJS:\s*/, '');
  if (exitStatus !== 0 || (marker !== 'Powers of Tau Ok!' && marker !== 'ZKey Ok!')
    || final !== marker || lines.some((line) => /^\[ERROR\]/.test(line))) throw new Error('Cryptographic verification did not confirm success');
}
