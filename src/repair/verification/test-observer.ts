// Trusted preload, copied outside the reconstructed tree. Only the direct
// harness import of the proposed regression is wrapped. No harness bytes change.
import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { getTestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Scenario } from '../../scenarios.ts';

const tree = process.cwd();
const regression = pathToFileURL(join(tree, 'tests/regression/retry.test.ts')).href;
registerHooks({ resolve(specifier, context, next) {
  return context.parentURL === regression && specifier === '../../src/harness/index.ts' ?
    { url: import.meta.url, shortCircuit: true } : next(specifier, context);
} });

export async function runTrial(scenario: Scenario) {
  const context = getTestContext();
  const scratch = process.env.TMPDIR;
  if (!context || !scratch || arguments.length !== 1) throw new Error('Expected one observed test case.');
  const harness = pathToFileURL(join(tree, 'src/harness/index.ts')).href;
  const original = await import(harness) as typeof import('../../harness/index.ts');
  const result = await original.runTrial(scenario, 10_000, undefined, { scratch });
  appendFileSync(join(scratch, 'regression-observations.jsonl'), JSON.stringify({ name: context.name, result }) + '\n', { mode: 0o600 });
  return result;
}
