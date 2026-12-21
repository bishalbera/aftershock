// OFFLINE ONLY. Adapt the repository's existing positive control into a
// deterministic diff. No model reasoning or candidate execution is simulated.
import { readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const value = (flag: string) => args[args.indexOf(flag) + 1];
const tools = args.flatMap((arg, i) => arg === '--allow-tool' ? [args[i + 1]] : []);
if (value('--mode') !== 'build' || value('--access') !== 'workspace' || value('--timeout') !== '240' ||
    value('--format') !== 'result-json' || value('--prompt-permission-mode') !== 'fail-on-ask' ||
    !value('--prompt').includes('failedCaseReferences') || tools.join(',') !== 'read_slice,apply_patch') {
  process.exit(2);
}
const positive = readFileSync('tests/fixtures/keyed-worker.ts', 'utf8');
const headers = positive.split('\n').find(line => line.trimStart().startsWith('headers:'));
const helper = positive.split('\n').find(line => line.includes('src/job-identity.ts'));
const writer = readFileSync('sample/writer.ts', 'utf8').split('\n');
const start = writer.findIndex(line => line.trimStart().startsWith('headers:'));
const end = writer.findIndex(line => line.trimStart().startsWith('body:'));
if (!headers || !helper || start < 0 || end <= start) process.exit(1);
writeFileSync('tests/regression/retry.test.ts', `import assert from 'node:assert/strict';
import test from 'node:test';
import { runTrial } from '../../src/harness/index.ts';

test('a committed ticket survives redelivery and overlap', async () => {
  for (const scenario of ['lost-ack', 'concurrent'] as const) {
    const { verdict, evidence } = await runTrial(scenario);
    assert.equal(verdict, 'PASS');
    assert.equal(evidence.rows?.length, 1);
    for (const reply of evidence.replies) assert.equal(reply.ticketId, evidence.rows![0].ticketId);
  }
});
`, { flag: 'wx' });
// Borrow only the positive control's request headers. Keep the sample's
// response validation and error behavior intact in this synthetic diff.
writer.splice(start, end - start, headers);
writer.splice(1, 0, helper.replace('../../src/', '../src/'));
writeFileSync('sample/writer.ts', writer.filter(line => !line.trimStart().startsWith('//')).join('\n'));
console.log(JSON.stringify({ schema_version: 1, outcome: { status: 'completed' }, exit_code: 0,
  exit_classification: 'success', model_steps: 1, final_text: 'Synthetic offline fixture. No provider calls.' }));
