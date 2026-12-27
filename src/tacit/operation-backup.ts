import { decryptRecoveryRecord, encryptRecoveryRecord, parseRecoveryRecord } from './user-recovery.ts';
import type { RecoveryRecord } from './user-recovery.ts';
import type { SignableTransaction, UserOperationContinuity } from './signer.ts';
import type { ReleaseKind } from './release-ledger.ts';

export interface BackupReadback {
  readonly ciphertext: string;
  readonly passphrase: string;
  readonly userConfirmedIndependentBackup: true;
}
export interface BackupExport { readonly ciphertext: string; readonly fingerprint: string; readonly operation: string }

export async function recoveryFingerprint(record: RecoveryRecord): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parseRecoveryRecord(record)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Readback proves possession of exact authenticated bytes, not disk flush, backup lifetime or cross-device exclusion.
export class OperationBackup implements UserOperationContinuity {
  private readonly intent: RecoveryRecord;
  private current: RecoveryRecord;
  private acknowledged: string | null = null;
  private attempted = false;
  private revision = 0;
  private intentRevision: number | null = null;
  private readonly saveSigned: ((record: RecoveryRecord) => Promise<BackupReadback>) | null;
  constructor(record: RecoveryRecord, saveSigned: ((record: RecoveryRecord) => Promise<BackupReadback>) | null = null) {
    this.intent = parseRecoveryRecord(record);
    if (this.intent.stage.type !== 'intent') throw new Error('BACKUP_INTENT_REQUIRED');
    this.current = this.intent;
    this.saveSigned = saveSigned;
  }
  record(): RecoveryRecord { return this.current; }
  invalidate(): void { this.revision++; this.acknowledged = null; }
  async export(passphrase: string): Promise<BackupExport> {
    const record = this.current;
    return Object.freeze({ ciphertext: await encryptRecoveryRecord(record, passphrase),
      fingerprint: await recoveryFingerprint(record), operation: record.operation });
  }
  async acknowledge(readback: BackupReadback): Promise<string> {
    const revision = this.revision;
    const record = this.current;
    if (readback.userConfirmedIndependentBackup !== true) throw new Error('BACKUP_USER_CONFIRMATION_REQUIRED');
    const recovered = await decryptRecoveryRecord(readback.ciphertext, readback.passphrase);
    if (revision !== this.revision || JSON.stringify(recovered) !== JSON.stringify(record)) throw new Error('BACKUP_EXACT_READBACK_REQUIRED');
    const fingerprint = await recoveryFingerprint(record);
    if (revision !== this.revision) throw new Error('BACKUP_STALE_ACKNOWLEDGEMENT');
    this.acknowledged = fingerprint;
    return fingerprint;
  }
  async persistIntent(operation: string, kind: ReleaseKind, transaction: SignableTransaction, reservationWei: bigint): Promise<void> {
    if (this.attempted) throw new Error('BACKUP_OPERATION_UNRESOLVED');
    this.attempted = true;
    const revision = this.revision;
    const fingerprint = await recoveryFingerprint(this.intent);
    if (revision !== this.revision) throw new Error('BACKUP_STALE_ACKNOWLEDGEMENT');
    if (operation !== this.intent.operation || kind !== 'positive' ||
      JSON.stringify(transaction) !== JSON.stringify(this.intent.transaction) ||
      reservationWei !== BigInt(transaction.gasLimit) * BigInt(transaction.pricing.type === 'legacy' ? transaction.pricing.gasPrice : transaction.pricing.maxFeePerGas) ||
       this.acknowledged !== fingerprint) throw new Error('BACKUP_INTENT_NOT_ACKNOWLEDGED');
    this.intentRevision = revision;
  }
  async persistSignedHash(operation: string, hash: string, reservationWei: bigint): Promise<void> {
    if (!this.attempted || this.current.stage.type !== 'intent' || operation !== this.intent.operation) throw new Error('BACKUP_STAGE_ORDER');
    if (this.intentRevision !== this.revision) throw new Error('BACKUP_STALE_ACKNOWLEDGEMENT');
    this.invalidate();
    const revision = this.revision;
    this.current = parseRecoveryRecord({ ...this.intent, stage: { type: 'signed', hash, reservationWei: reservationWei.toString() } });
    if (this.saveSigned === null) throw new Error('BACKUP_SIGNED_WRITER_UNAVAILABLE');
    const readback = await this.saveSigned(this.current);
    if (revision !== this.revision) throw new Error('BACKUP_STALE_ACKNOWLEDGEMENT');
    await this.acknowledge(readback);
    if (revision !== this.revision) throw new Error('BACKUP_STALE_ACKNOWLEDGEMENT');
  }
}
