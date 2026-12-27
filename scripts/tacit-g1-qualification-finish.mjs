import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXISTING_PTAU, inspectContainer, qualifyIdentity } from './tacit-g1-qualification.ts';

const app = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(app, 'evidence/tacit-g1/20261218-finish-a');
const stage = process.argv[2];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function save(name, value) {
  await writeFile(resolve(root, name), typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}
await mkdir(root, { recursive: true });
if (stage === 'red' || stage === 'green') {
  const args = ['--experimental-strip-types', '--test', 'tests/tacit-g1-qualification.test.ts'];
  const result = spawnSync(process.execPath, args, { cwd: app, encoding: 'utf8', timeout: 60000, windowsHide: true });
  await save(`${stage}.stdout.txt`, result.stdout ?? '');
  await save(`${stage}.stderr.txt`, result.stderr ?? '');
  await save(`${stage}.json`, { checkedAt: new Date().toISOString(), executable: process.execPath, args, cwd: app,
    exitStatus: result.status, error: result.error ? String(result.error) : null,
    stdout: `${stage}.stdout.txt`, stderr: `${stage}.stderr.txt` });
  process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '');
  process.exitCode = result.status ?? 1;
} else if (stage === 'acquire') {
  const url = 'https://artifacts.api.zeroverify.net/ptau/powersOfTau28_hez_final_16.ptau';
  const record = { startedAt: new Date().toISOString(), url, requestsAttempted: 1, timeoutMs: 90000,
    capBytes: EXISTING_PTAU.bytes, redirects: 'error', bytes: 0, bodyComplete: false,
    documentarySource: 'https://api.github.com/repos/ZeroVerify/circuits/pulls/15/files?per_page=5',
    sourceRevision: 'af56699ff2695e392adcc50648720edf0ab8e409', sourceGitBlob: '99081fc1ae6ec34aab5e9d698d820ed4e4c02879',
    reason: 'New third-party documented locator with exact required BLAKE2b; no failed endpoint repeated' };
  await save('acquisition-start.json', record);
  const parts = [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), record.timeoutMs);
  try {
    const response = await fetch(url, { redirect: 'error', signal: controller.signal });
    record.httpStatus = response.status; record.contentType = response.headers.get('content-type');
    record.contentLength = response.headers.get('content-length');
    if (!response.body) throw new Error('Missing response body');
    const cap = response.ok ? record.capBytes : 65536;
    for await (const chunk of response.body) {
      if (record.bytes + chunk.length > cap) { controller.abort(); throw new Error('Response bound exceeded'); }
      record.bytes += chunk.length; parts.push(Buffer.from(chunk));
    }
    record.bodyComplete = true;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = Buffer.concat(parts);
    record.identity = qualifyIdentity(bytes, EXISTING_PTAU);
    record.sections = inspectContainer(bytes, 'ptau');
    record.artifact = 'powersOfTau28_hez_final_16.ptau';
    await save(record.artifact, bytes); record.status = 'identity-qualified';
  } catch (error) {
    record.status = 'failed'; record.error = String(error);
    if (error instanceof Error && error.cause instanceof Error) record.cause = String(error.cause);
    const bytes = Buffer.concat(parts); record.sha256 = hash(bytes);
    if (bytes.length) { record.artifact = 'new-mirror-response.bin'; await save(record.artifact, bytes); }
  } finally { clearTimeout(timer); record.finishedAt = new Date().toISOString(); }
  await save('acquisition-result.json', record);
  process.stdout.write(JSON.stringify(record, null, 2) + '\n');
} else if (stage === 'checkpoint') {
  const prior = [
    'evidence/tacit-g1/20261218-closure-a/final-checkpoint.json',
    'evidence/tacit-g1/20261218-closure-a/qualification-result-1797609098323.json',
    'evidence/tacit-g1/20261218-durable-research/research-receipt.json',
    'evidence/tacit-g1/20261218-durable-research/s3-acquisition-result.json',
    'evidence/tacit-g1/20261218-continuation-g1/ptau-new-source-review.json',
    ...['result.json', 'result-02.json', 'ptau-result.json', 'ptau-result-02.json', 'ptau-result-03.json', 'ptau-result-04.json', 'summary.json']
      .map((name) => `evidence/tacit-g1/circuit-20261218/${name}`),
  ];
  const owned = ['scripts/tacit-g1-qualification.ts', 'scripts/tacit-g1-qualification-run.mjs',
    'scripts/tacit-g1-qualification-finish.mjs', 'tests/tacit-g1-qualification.test.ts'];
  async function identities(paths) {
    const result = [];
    for (const path of paths) { const bytes = await readFile(resolve(app, path)); result.push({ path, bytes: bytes.length, sha256: hash(bytes) }); }
    return result;
  }
  const acquisition = JSON.parse(await readFile(resolve(root, 'acquisition-result.json'), 'utf8'));
  const green = JSON.parse(await readFile(resolve(root, 'green.json'), 'utf8'));
  if (green.exitStatus !== 0 || acquisition.status !== 'failed') throw new Error('Checkpoint assumptions do not match actual receipts');
  const toolsDir = process.env.TACIT_TOOLING_DIR || 'tacit-tooling-20261218';
  const source = await readFile(toolsDir + '/node_modules/snarkjs/src/powersoftau_verify.js');
  const record = {
    checkedAt: new Date().toISOString(), question: 'Can newly documented exact PTAU availability close production zkey qualification, and does the existing success gate fail closed?',
    scope: 'One new exact-hash mirror GET; public documentary text; owned qualification helper and targeted node:test only',
    revision: 'a956fa4ee9c221f31c1aaa9e451611e6c346001e', status: 'PARTIAL',
    priorEvidenceReadBeforeAcquisition: await identities(prior), ownedFinalFiles: await identities(owned),
    documentaryRequests: [
      { url: 'https://docs.circom.io/getting-started/proving-circuits/', timeoutSeconds: 30, result: 'Transport error; not retried, no source content inspected' },
      { url: 'https://api.github.com/search/issues?q=%22powersOfTau28_hez_final_16.ptau%22+repo%3Aiden3%2Fsnarkjs&per_page=5', timeoutSeconds: 30, result: '0 results; not evidence no mirrors exist' },
      { url: 'https://api.github.com/search/issues?q=%22powersOfTau28_hez_final_16.ptau%22&per_page=5', timeoutSeconds: 30, result: '14 results, first5 inspected; ZeroVerify PR15 gives new mirror and published-hash requirement' },
      { url: acquisition.documentarySource, timeoutSeconds: 30, result: 'Single changed script; git blob99081fc1ae6ec34aab5e9d698d820ed4e4c02879 at af56699ff2695e392adcc50648720edf0ab8e409 pins exact required BLAKE2b512 and mirror base; minimal locator notes retained, no third-party execution' },
    ],
    acquisition, acquisitionReceipt: 'acquisition-result.json',
    successGateCorrection: {
      sourceLocator: 'tacit-tooling-20261218/node_modules/snarkjs/src/powersoftau_verify.js',
      sourceBytes: source.length, sourceSha256: hash(source), method: 'Read source lines128-477; intermediate contribution completion at125 versus whole-file completion after phase2 checks and fd.close at287',
      rejectedIntermediateMarker: 'Powers Of tau file OK!', terminalWholeFileMarker: 'Powers of Tau Ok!',
      result: 'Allowlisted final exact success record, ANSI logger prefix normalized, nonzero/null exit and contradictory ERROR records rejected',
      applicability: 'Acceptance helper regression, NOT execution of cryptographic verification',
    },
    commands: ['red', 'acquire', 'green'].map((stage) => `node --experimental-strip-types scripts/tacit-g1-qualification-finish.mjs ${stage}`),
    red: { tests: 8, passed: 6, failed: 2, exitStatus: 1, stdout: 'red.stdout.txt', stderr: 'red.stderr.txt', receipt: 'red.json' },
    green: { tests: 8, passed: 8, failed: 0, skipped: 0, exitStatus: 0, stdout: 'green.stdout.txt', stderr: 'green.stderr.txt', receipt: 'green.json' },
    historicalChecksNotRepeated: ['Fresh VK/verifier exports', 'Circuit double compilation', 'Historical circuit/build rehash', 'Failed Google/circom.info/filebase/S3/ipfs.io binary endpoints'],
    fullPtau: 'NOT_QUALIFIED', powersoftauVerify: 'NOT_EXECUTED', existingZkeyVerify: 'NOT_EXECUTED',
    preciseMissingInput: EXISTING_PTAU,
    nextVerification: 'A complete exact-identity public PTAU copy from independently confirmed new source or changed availability; qualify full size/SHA256/BLAKE2b before whole powersoftau verify and existing-zkey verify against prior exact R1CS. No unchanged failed retry. Reset is not a timeout: higher duration alone has no supporting evidence.',
    unresolved: ['Contributor entropy destruction and ex-ante beacon trust remain separate from mathematical verification', 'Full embedded zkey transcript/beacon correspondence', 'G1 preferred-source/license acceptance is agent B/coordinator scope', 'G2 and real BSC97/Nym/full release gates remain separate'],
    applicability: 'Pinned local candidate qualification-tool improvement and failed public-input acquisition only; no mathematical disproval, ceremony honesty, legal acceptance, production safety, full privacy or readiness claim',
    operations: { newCeremony: false, DEV: false, BSC97: false, realKeys: false, spending: false, publication: false, git: false, driveD: false, globalBuild: false, fullNpmTest: false },
    coordinatorVerification: 'Final integrated npm test/typecheck/build owned by coordinator; not executed by A during parallel work',
    treasuryBeforeAfterDelta: 'UNKNOWN',
    outputs: await identities(['acquisition-start.json', 'acquisition-result.json', 'new-mirror-response.bin', 'red.json', 'red.stdout.txt', 'red.stderr.txt', 'green.json', 'green.stdout.txt', 'green.stderr.txt'].map((name) => `evidence/tacit-g1/20261218-finish-a/${name}`)),
  };
  await save('final-checkpoint.json', record);
  process.stdout.write(JSON.stringify(record, null, 2) + '\n');
} else throw new Error('Use red, green, acquire or checkpoint; exclusive receipts prevent unchanged reruns');
