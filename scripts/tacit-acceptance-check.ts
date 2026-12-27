import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { validateAcceptanceMatrix } from './tacit-acceptance.ts';

const [path, ...extra] = process.argv.slice(2);
if (!path || extra.length) throw new Error('Usage: node --experimental-strip-types scripts/tacit-acceptance-check.ts <matrix.json>');
const value: unknown = JSON.parse(await readFile(resolve(path), 'utf8'));
validateAcceptanceMatrix(value);
process.stdout.write('ACCEPTANCE_MATRIX_VALID: schema and closure consistency only; evidence is not independently authenticated\n');
