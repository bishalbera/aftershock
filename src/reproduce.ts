import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jobKey } from './job-identity.ts';
import { runTrial } from './harness/index.ts';
import { deliveries, scenarios } from './scenarios.ts';
import type { Result } from './verifier/index.ts';

export async function reproduce(directory: string) {
  mkdirSync(directory, { recursive: true });
  const results: Result[] = [];
  for (const scenario of scenarios) {
    const attempts = deliveries(scenario).map(job => ({ deliveryId: job.deliveryId, jobKey: jobKey(job) }));
    const trials = [];
    const count = scenario === 'lost-ack' ? 5 : 1;
    for (let trial = 1; trial <= count; trial++) {
      const result = await runTrial(scenario);
      results.push(result);
      const { verdict, findings, evidence } = result;
      trials.push({ trial, verdict, findings, evidence });
    }
    const report = { scenario, attempts, trials };
    writeFileSync(join(directory, `${scenario}.json`), JSON.stringify(report, null, 2) + '\n');
  }
  return results;
}

if (import.meta.main) {
  const results = await reproduce('runs/milestone-a');
  for (const { scenario, verdict, findings, evidence } of results) {
    console.log(scenario, verdict, 'rows:', evidence.rows?.length ?? 'unknown', ...findings);
  }
  // FAIL describes the target. Only an incomplete experiment fails the runner.
  if (results.some(result => result.verdict === 'HOLD')) process.exitCode = 1;
}
