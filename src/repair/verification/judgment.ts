import { isDeepStrictEqual } from 'node:util';
import { hash, Hold } from '../../campaign/identity.ts';
import { independentTrials, mandatory, verifiedRecord, type Trial } from '../../omega/evidence.ts';
import { deliveries } from '../../scenarios.ts';
import { policies } from '../../tirion/changes.ts';
import { bindAssertions } from './regression-source.ts';
import { changedIdFinding, duplicateFinding, operandDigest, type TestReport } from './test-reporter.ts';

export class Rejected extends Error {}
const retryFindings = [duplicateFinding, changedIdFinding];

export function readCase(value: { input: unknown; trial: Trial }, expected: Pick<Trial, 'caseId' | 'trial' | 'scenario'>) {
  const { trial, input } = value;
  if (!trial || trial.caseId !== expected.caseId || trial.trial !== expected.trial || trial.scenario !== expected.scenario ||
      !Number.isSafeInteger(trial.durationMs) || trial.durationMs < 0 || !verifiedRecord(trial) ||
      !isDeepStrictEqual(input, deliveries(expected.scenario))) throw new Hold('Independent replay is incomplete or inconsistent.');
  return trial;
}

export function readReplay(value: { inputs: Record<string, unknown>; trials: Trial[] }, expected: Trial[]) {
  const { trials, inputs } = value;
  if (!Array.isArray(trials) || expected.length !== mandatory.length || trials.length !== mandatory.length ||
      Object.keys(inputs).length !== mandatory.length || !independentTrials(trials)) throw new Hold('Independent replay is incomplete or inconsistent.');
  return trials.map((trial, i) => readCase({ trial, input: inputs[trial.caseId] }, expected[i]));
}

export function compareReplay(historical: Trial[], baseline: Trial[], candidate: Trial[]) {
  if (baseline.every(trial => trial.verdict === 'PASS')) throw new Rejected('The unchanged writer already satisfies the contract.');
  if (baseline.some((trial, i) => trial.verdict !== historical[i].verdict ||
      (!['lost-ack', 'concurrent'].includes(trial.scenario) && trial.verdict !== 'PASS') ||
      !isDeepStrictEqual(new Set(trial.findings), new Set(historical[i].findings)) ||
      trial.findings.some(finding => !retryFindings.includes(finding)))) {
    throw new Hold('Baseline observations do not reproduce the campaign’s retry failures and passing controls.');
  }
  if (candidate.some(trial => trial.verdict !== 'PASS' || (trial.scenario === 'lost-ack' &&
      !isDeepStrictEqual(trial.evidence.rows, trial.evidence.beforeRetry)))) {
    throw new Rejected('Independent replay found candidate contract failures.');
  }
}

export function checkReport(report: TestReport, code: number | null) {
  const { tests, passed, failed, skipped, cancelled, todo } = report.counts;
  if ([tests, passed, failed, skipped, cancelled, todo].some(n => !Number.isSafeInteger(n) || n < 0) ||
      tests < 1 || tests !== passed + failed || skipped || cancelled || todo ||
      code !== (failed ? 1 : 0) || report.success !== !failed) throw new Hold('Tests did not complete with usable results.');
}

export function compareRegression(before: TestReport, after: TestReport, baseline: Trial[], source = '') {
  for (const report of [before, after]) {
    if (report.named.length !== report.counts.tests || report.named.some(test => test.file !== policies.repair[1] || !test.name.trim()) ||
        report.named.filter(test => test.failure).length !== report.counts.failed) throw new Hold('Missing named regression results.');
  }
  const key = ({ nesting, name }: TestReport['named'][number]) => JSON.stringify([nesting, name]);
  const a = before.named.map(key), b = after.named.map(key);
  const compare = (left: string, right: string) => left.localeCompare(right, 'en') || (left < right ? -1 : Number(left > right));
  if (new Set(a).size !== a.length || !isDeepStrictEqual(a.toSorted(compare), b.toSorted(compare))) {
    throw new Hold('The same named tests must run before and after.');
  }
  if (!before.counts.failed) throw new Rejected('The proposed regression passes on the unchanged writer.');
  const bindings = bindAssertions(source);
  const unbound = () => new Hold('Regression attribution is not supported by a named, observed retry case and a bound assertion.');
  if (bindings.size !== before.named.length) throw unbound();
  const seen: Trial[] = [...baseline];
  for (const report of [before, after]) {
    const captures = report.observations ?? [];
    if (captures.length !== report.named.length || new Set(captures.map(item => item.name)).size !== captures.length) throw unbound();
    for (const named of report.named) {
      const binding = bindings.get(named.name);
      const observed = captures.find(item => item.name === named.name)?.result;
      if (named.nesting !== 0 || !binding || observed?.scenario !== binding.scenario) throw unbound();
      const item = mandatory.find(entry => entry.scenario === binding.scenario)!;
      const trial = { ...item, ...observed, durationMs: 0 };
      if (!verifiedRecord(trial)) throw unbound();
      seen.push(trial);
      if (!named.failure) {
        if (trial.verdict !== 'PASS') throw unbound();
        continue;
      }
      const { rows, beforeRetry } = trial.evidence;
      const expected = binding.assertion === 'persisted-rows' ? operandDigest(rows, beforeRetry, 'deepStrictEqual') :
        operandDigest(rows?.length, 1, 'strictEqual');
      if (named.failure.reason !== 'assertion' || named.failure.line !== binding.line || !expected ||
          named.failure.operands !== expected || !trial.findings.includes(duplicateFinding) ||
          !baseline.some(t => t.scenario === trial.scenario && t.findings.includes(duplicateFinding))) throw unbound();
      named.attributed = { scenario: binding.scenario, assertion: binding.assertion, evidenceHash: hash(observed) };
    }
  }
  if (!independentTrials(seen)) throw unbound();
  if (after.counts.failed) throw new Rejected('The candidate fails the proposed regression assertions.');
}
