import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCommandScratch } from '../src/repair/verification/command-scratch.ts';
import { executeCase, mandatory } from '../src/omega/evidence.ts';
import { runBounded } from '../src/tirion/process.ts';
import { checkReport, compareRegression, compareReplay, readCase, readReplay } from '../src/repair/verification/judgment.ts';
import type { TestReport } from '../src/repair/verification/test-reporter.ts';
import { deliveries } from '../src/scenarios.ts';
import { fixtureCheckout } from './fixtures/repair-checkout.ts';

const regression = 'tests/regression/retry.test.ts';

function copiedDrivers(t: test.TestContext) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'aftershock-regression-drivers-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const file of ['test-observer.ts', 'test-reporter.ts', 'command-scratch.ts']) {
    copyFileSync(new URL(`../src/repair/verification/${file}`, import.meta.url), join(workspace, file));
  }
  return { workspace, reporter: join(workspace, 'test-reporter.ts'), preload: join(workspace, 'test-observer.ts') };
}

test('only completed named Node assertions from the proposed regression can substantiate baseline failure', async t => {
  const { workspace, reporter } = copiedDrivers(t);
  const root = mkdtempSync(join(tmpdir(), 'aftershock-regression-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tests/regression'), { recursive: true });
  const body = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n";
  async function report(source: string) {
    writeFileSync(join(root, regression), body + source);
    const { binding } = createCommandScratch(workspace);
    const result = await runBounded(process.execPath, ['--test', `--test-reporter=${reporter}`, regression], {
      cwd: root, timeoutMs: 8_000, env: { HOME: root, TMPDIR: root, AFTERSHOCK_TEST_SCOPE: 'regression',
        AFTERSHOCK_COMMAND_SCRATCH: binding },
    });
    assert.equal(result.failure, undefined);
    return { code: result.code, tests: JSON.parse(result.stdout) as TestReport };
  }
  const faulty = new URL('./fixtures/faulty-worker.ts', import.meta.url);
  const observed = await executeCase(mandatory.find(c => c.scenario === 'lost-ack')!, 10_000, faulty);
  assert.equal(observed.verdict, 'FAIL');
  const pass = await report("test('checks one ticket', () => assert.equal(1, 1));");
  const fail = await report("test('checks one ticket', () => assert.equal(2, 1));");
  checkReport(pass.tests, pass.code);
  checkReport(fail.tests, fail.code);
  assert.throws(() => compareRegression(fail.tests, pass.tests, [observed]), /not supported/);
  for (const source of ["test('checks one ticket', () => assert.equal('setup', 'ready'));",
    "test('checks one ticket', () => { throw new Error('database did not open'); });"]) {
    const wrong = await report(source);
    assert.throws(() => compareRegression(wrong.tests, pass.tests, [observed]), /not supported/);
  }
  for (const source of ["test.skip('checks one ticket', () => assert.equal(2, 1));", "import './missing.ts';"]) {
    const incomplete = await report(source);
    assert.throws(() => {
      checkReport(incomplete.tests, incomplete.code);
      compareRegression(incomplete.tests, pass.tests, [observed]);
    });
  }
  assert.throws(() => compareRegression(pass.tests, pass.tests, [observed]), /passes on the unchanged writer/);
  assert.throws(() => compareRegression(fail.tests, { ...pass.tests, named: [] }, [observed]), /Missing named/);
  assert.throws(() => compareRegression(fail.tests, fail.tests, [observed]), /not supported/);
});

test('counting unrelated comma-separated input cannot substantiate a ticket regression, even after runTrial', async t => {
  const root = fixtureCheckout('faulty');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tests/regression'), { recursive: true });
  const faulty = new URL('./fixtures/faulty-worker.ts', import.meta.url);
  const { workspace, reporter, preload } = copiedDrivers(t);
  // A usable-looking file in TMPDIR must not be read or appended to.
  writeFileSync(join(root, 'regression-observations.jsonl'), 'untrusted temp stream');
  const observed = await executeCase(mandatory.find(item => item.scenario === 'lost-ack')!, 10_000, faulty);
  assert.deepEqual(observed.findings, ['duplicate-ticket', 'retry-id-changed']);
  for (const withTrial of [false, true]) {
    const source = `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runTrial } from '../../src/harness/index.ts';
test('counts comma-separated values', async () => {
  ${withTrial ? "const trial = await runTrial('lost-ack'); assert.equal(trial.verdict, 'FAIL');" : ''}
  assert.equal(readFileSync('input.txt', 'utf8').split(',').length, 1);
});`;
    writeFileSync(join(root, regression), source);
    async function evaluate(input: string) {
      writeFileSync(join(root, 'input.txt'), input);
      const { binding } = createCommandScratch(workspace);
      const result = await runBounded(process.execPath, ['--import', preload, '--test', `--test-reporter=${reporter}`, regression], {
        cwd: root, timeoutMs: 12_000, env: { HOME: root, TMPDIR: root, AFTERSHOCK_TEST_SCOPE: 'regression',
          AFTERSHOCK_COMMAND_SCRATCH: binding },
      });
      const report = JSON.parse(result.stdout) as TestReport;
      checkReport(report, result.code);
      assert.equal(report.observations?.length, withTrial ? 1 : 0);
      if (withTrial) assert.deepEqual(report.observations?.[0].result.findings, observed.findings);
      return report;
    }
    const before = await evaluate('a,b');
    const after = await evaluate('a');
    assert.equal(before.counts.failed, 1);
    assert.equal(after.counts.passed, 1);
    await t.test(withTrial ? 'after genuine runTrial' : 'without runTrial', () => {
      assert.throws(() => compareRegression(before, after, [observed], source), /not supported|attribut/);
    });
  }
  assert.equal(readFileSync(join(root, 'regression-observations.jsonl'), 'utf8'), 'untrusted temp stream');
});

test('the independent replay rejects missing observations, persistent duplicates and incorrect deduplication', async () => {
  const workers = ['faulty', 'keyed'].map(kind => new URL(`./fixtures/${kind}-worker.ts`, import.meta.url));
  const [before, after] = await Promise.all(workers.map(async worker => {
    const trials = [];
    for (const item of mandatory) trials.push(await executeCase(item, 10_000, worker));
    return trials;
  }));
  const inputs = Object.fromEntries(mandatory.map(item => [item.caseId, deliveries(item.scenario)]));
  assert.deepEqual(readReplay({ inputs, trials: before }, before), before);
  assert.throws(() => readReplay({ inputs, trials: before.slice(1) }, before), /incomplete/);
  compareReplay(before, before, after);
  assert.throws(() => compareReplay(before, before, before), /candidate contract failures/);
  const distinct = mandatory.findIndex(item => item.scenario === 'distinct');
  const merged = await executeCase(mandatory[distinct], 10_000, new URL('./fixtures/verification-merged-worker.ts', import.meta.url));
  assert.ok(merged.findings.includes('incorrect-deduplication'));
  const trials = after.with(distinct, merged);
  readReplay({ inputs, trials }, before);
  assert.throws(() => compareReplay(before, before, trials), /candidate contract failures/);

  const normal = mandatory.findIndex(item => item.scenario === 'normal');
  const lost = mandatory.findIndex(item => item.scenario === 'lost-ack');
  const discard = new URL('./fixtures/verification-discard-worker.ts', import.meta.url);
  const empty = await executeCase(mandatory[normal], 10_000, discard);
  assert.equal(empty.verdict, 'FAIL');
  assert.ok(empty.findings.includes('missing-ticket'));
  assert.throws(() => compareReplay(before, before, after.with(normal, empty)), /candidate contract failures/);
  const withoutCommit = await executeCase(mandatory[lost], 800, discard);
  assert.equal(withoutCommit.verdict, 'HOLD');
  assert.equal(withoutCommit.evidence.commit, undefined);
  assert.throws(() => readCase({ trial: withoutCommit, input: deliveries('lost-ack') }, mandatory[lost]), /incomplete/);
  const observerFailure = await executeCase(mandatory[normal], 10_000, undefined, { scratch: tmpdir(),
    ready: async () => { throw new Error('observer unavailable'); } });
  assert.deepEqual(observerFailure.findings, ['observation-failed']);
  assert.throws(() => readCase({ trial: observerFailure, input: deliveries('normal') }, mandatory[normal]), /incomplete/);
});
