const statuses = ['PASS', 'FAIL', 'PARTIAL', 'NOT_TESTED', 'BLOCKED_EXTERNAL'];
export const MANDATORY_ACCEPTANCE_IDS: readonly string[] = [
  'G1-ARTIFACTS', 'G1-CIRCUIT-BUILD', 'G1-PTAU-ZKEY', 'G1-VENDOR-BYTES', 'G1-SOURCE-LICENSE', 'G1',
  'G2-LOCAL-LIFECYCLE', 'G2-SIGNER-LEDGER', 'G2-STORAGE', 'G2-PROTECTED-CORE', 'G2-BUILT-WORKER-LIFECYCLE', 'G2',
  'G3', 'G4', 'G5', 'G6-CLEAN-COMMANDS', 'G6',
  'NYM-01', 'NYM-02', 'NYM-03', 'NYM-04', 'NYM-05', 'NYM-06', 'NYM-07',
  'SUB-01', 'SUB-02', 'SUB-03', 'SUB-04', 'SUB-05',
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateAcceptanceMatrix(value: unknown): void {
  if (!record(value) || !Array.isArray(value.rows) || typeof value.overallStatus !== 'string' || !statuses.includes(value.overallStatus)
    || typeof value.fullClosed !== 'boolean') throw new Error('ACCEPTANCE_SCHEMA_INVALID');
  for (const field of ['sourceIdentity', 'buildIdentity']) {
    if (typeof value[field] !== 'string' || !/^[0-9a-f]{64}$/.test(value[field])) throw new Error('ACCEPTANCE_IDENTITY_MISSING');
  }
  const rows = new Map<string, Record<string, unknown>>();
  for (const row of value.rows) {
    if (!record(row) || typeof row.id !== 'string' || rows.has(row.id)
      || typeof row.status !== 'string' || !statuses.includes(row.status)) throw new Error('ACCEPTANCE_ROW_INVALID');
    for (const field of ['implementation', 'executableCheck', 'evidence', 'gapOwnerGate']) {
      if (typeof row[field] !== 'string' || !row[field].trim()) throw new Error('ACCEPTANCE_EVIDENCE_MISSING');
    }
    rows.set(row.id, row);
  }
  for (const id of MANDATORY_ACCEPTANCE_IDS) {
    if (!rows.has(id)) throw new Error(`ACCEPTANCE_REQUIREMENT_MISSING:${id}`);
  }
  for (const gate of ['G1', 'G2', 'G6']) {
    if (rows.get(gate)?.status === 'PASS'
      && [...rows].some(([id, row]) => id.startsWith(`${gate}-`) && row.status !== 'PASS')) {
      throw new Error(`ACCEPTANCE_AGGREGATE_FALSE_PASS:${gate}`);
    }
  }
  if (rows.get('G3')?.status === 'PASS' && ['G1', 'G2'].some((id) => rows.get(id)?.status !== 'PASS')) {
    throw new Error('ACCEPTANCE_PREREQUISITE_FALSE_PASS:G3');
  }
  const allPass = [...rows.values()].every((row) => row.status === 'PASS');
  if ((value.fullClosed || value.overallStatus === 'PASS') && !allPass) throw new Error('ACCEPTANCE_FALSE_CLOSURE');
  if (value.fullClosed && value.overallStatus !== 'PASS') throw new Error('ACCEPTANCE_CLOSURE_STATUS_CONFLICT');
}
