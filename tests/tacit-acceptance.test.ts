import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MANDATORY_ACCEPTANCE_IDS, validateAcceptanceMatrix } from '../scripts/tacit-acceptance.ts';

function matrix(): {
  sourceIdentity: string; buildIdentity: string; overallStatus: string; fullClosed: boolean;
  rows: { id: string; status: string; implementation: string; executableCheck: string; evidence: string; gapOwnerGate: string }[];
} {
  return { sourceIdentity: 'a'.repeat(64), buildIdentity: 'b'.repeat(64), overallStatus: 'PARTIAL', fullClosed: false,
    rows: MANDATORY_ACCEPTANCE_IDS.map((id) => ({ id, status: 'PARTIAL', implementation: 'Bound implementation',
      executableCheck: 'Exact executable check', evidence: 'receipt.json', gapOwnerGate: 'Unresolved mandatory input' })) };
}

test('acceptance preserves honest partial status and requires every mandatory row', () => {
  const value = matrix();
  validateAcceptanceMatrix(value);
  value.rows.pop();
  assert.throws(() => validateAcceptanceMatrix(value), /REQUIREMENT_MISSING:SUB-05/);
});

test('acceptance refuses false aggregate passes and full closure with an external gate', () => {
  for (const gate of ['G1', 'G2', 'G6']) {
    const value = matrix();
    const row = value.rows.find((item) => item.id === gate);
    assert.ok(row);
    row.status = 'PASS';
    assert.throws(() => validateAcceptanceMatrix(value), /AGGREGATE_FALSE_PASS/);
  }
  const value = matrix();
  for (const row of value.rows) row.status = 'PASS';
  value.overallStatus = 'PASS';
  value.fullClosed = true;
  validateAcceptanceMatrix(value);
  const storage = value.rows.find((row) => row.id === 'G2-STORAGE');
  assert.ok(storage);
  storage.status = 'BLOCKED_EXTERNAL';
  assert.throws(() => validateAcceptanceMatrix(value), /FALSE_PASS|FALSE_CLOSURE/);
});

test('acceptance refuses duplicate rows, old status vocabulary and missing identities or evidence', () => {
  const duplicate = matrix();
  const first = duplicate.rows[0];
  assert.ok(first);
  duplicate.rows.push({ ...first });
  assert.throws(() => validateAcceptanceMatrix(duplicate), /ROW_INVALID/);
  for (const status of ['DONE', 'verified', 'READY']) {
    const value = matrix();
    value.overallStatus = status;
    assert.throws(() => validateAcceptanceMatrix(value), /SCHEMA_INVALID/);
  }
  const identity = matrix();
  identity.sourceIdentity = '';
  assert.throws(() => validateAcceptanceMatrix(identity), /IDENTITY_MISSING/);
  const evidence = matrix();
  const row = evidence.rows[0];
  assert.ok(row);
  row.evidence = '';
  assert.throws(() => validateAcceptanceMatrix(evidence), /EVIDENCE_MISSING/);
});

test('acceptance refuses coercible non-string aggregate status', () => {
  const value = { ...matrix(), overallStatus: ['PARTIAL'] };
  assert.throws(() => validateAcceptanceMatrix(value), /SCHEMA_INVALID/);
});

test('acceptance refuses G3 pass before mandatory G1 and G2 prerequisites', () => {
  const value = matrix();
  const row = value.rows.find((item) => item.id === 'G3');
  assert.ok(row);
  row.status = 'PASS';
  assert.throws(() => validateAcceptanceMatrix(value), /PREREQUISITE_FALSE_PASS:G3/);
});
