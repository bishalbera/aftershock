import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeFile } from './changes.ts';
import { safePath } from './executables.ts';
import { digest } from './git.ts';
import { runBounded } from './process.ts';

export const readPrompt = 'Read README.md and src/job-identity.ts. Explain the logical ticket identity invariant in one sentence. Do not modify any files.';

// This is a connectivity probe, not a general-purpose generated-code runner.
// Restrict executable source to a reviewed template and its reviewed dependency.
export const probeTest = `import assert from 'node:assert/strict';
import test from 'node:test';
import { jobKey } from '../src/job-identity.ts';

test('job identity survives redelivery', () => {
  const job = { repository: 'demo/widgets', buildId: '42', jobId: 'unit', deliveryId: 'a' };
  const retry = { ...job, deliveryId: 'b' };
  assert.equal(jobKey(job), jobKey(retry));
  assert.notEqual(jobKey(job), jobKey({ ...job, buildId: '43' }));
});
`;
export const editPrompt = `Use write_file to create only ${probeFile} with the following exact TypeScript contents. Do not change any other file, including sample/writer.ts. Do not run commands, tests or Git. Aftershock will verify it separately. Reply with a short confirmation.\n\n${probeTest}`;

export async function verifyProbeTest(tree: string, signal?: AbortSignal) {
  const testPath = join(tree, probeFile);
  const identity = join(tree, 'src/job-identity.ts');
  const source = readFileSync(testPath, 'utf8');
  if (source.trimEnd() !== probeTest.trimEnd() ||
      digest(readFileSync(identity)) !== 'e2b1e1b1f9d6e1ca448e672bce9b5e84905dbbacdf528869628a62f26fd5b6a9') {
    return undefined;
  }
  // Invoke the single node:test module directly, never npm or a project hook.
  const result = await runBounded(process.execPath, [
    '--permission', '--no-addons', '--disable-proto=throw', '--disallow-code-generation-from-strings',
    `--allow-fs-read=${identity}`, `--allow-fs-read=${testPath}`, '--test-reporter=tap', testPath,
  ], { cwd: tree, env: { PATH: safePath }, timeoutMs: 5000, signal });
  if (result.code !== 0 || result.failure || !/^ok 1 - job identity survives redelivery$/m.test(result.stdout)) return undefined;
  return source;
}
