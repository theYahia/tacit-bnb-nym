import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve as resolvePath } from 'node:path';

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'poseidon-lite' || specifier.startsWith('@noble/hashes/')) {
    const root = process.env.TACIT_TEST_TOOLING;
    if (!root) throw new Error('Explicit qualified temporary test tooling required');
    const require = createRequire(pathToFileURL(resolvePath(root, 'package.json')));
    return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true };
  }
  return await nextResolve(specifier, context);
}
