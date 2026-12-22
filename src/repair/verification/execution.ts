import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { hash, Hold } from '../../campaign/identity.ts';
import { aggregate, independentTrials, type Trial } from '../../omega/evidence.ts';
import { deliveries } from '../../scenarios.ts';
import { inventory, policies } from '../../tirion/changes.ts';
import { preserve } from '../candidate.ts';
import type { Archive } from './archive.ts';
import { checkReport, compareRegression, compareReplay, readCase, Rejected } from './judgment.ts';
import type { Journal, Slot } from './journal.ts';
import type { Command, Verification } from './receipt.ts';
import type { TestReport } from './test-reporter.ts';
import { runIn, type Trees, type Tree } from './trees.ts';

const suite = 'tests/**/*.test.ts';
const [writer, regression] = policies.repair;
const typeCheck = ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--module', 'nodenext',
  '--target', 'es2023', '--allowImportingTsExtensions', '--types', 'node', writer, regression];
const phases = ['baseline', 'candidate'] as const;
type Check = { command: Command; tests?: TestReport; case?: { input: unknown; trial: Trial } };

export function operations(archive: Archive, identity: string, trees: Trees) {
  const slot = (phase: string, input: unknown): Slot => ({ phase, key: hash([identity, phase, input]) });
  const cases = Object.fromEntries(phases.map(phase => [phase, archive.historical.map(trial => ({
    trial, slot: slot(`${phase}_${trial.caseId.replaceAll('-', '_')}`, [trial.scenario, deliveries(trial.scenario), trial.trial]),
    tree: phase === 'baseline' ? trees.before : trees.after,
  }))])) as Record<typeof phases[number], { trial: Trial; slot: Slot; tree: Tree }[]>;
  const before = slot('baseline_regression', archive.files[1].after);
  const after = slot('candidate_regression', archive.files[1].after);
  const typed = slot('typecheck', typeCheck);
  const offline = slot('suite', suite);
  const slots = [...cases.baseline.map(c => c.slot), ...cases.candidate.map(c => c.slot), before, after, typed, offline];

  async function execute(operation: Slot, tree: Tree, args: string[], timeout: number, signal?: AbortSignal,
    scope?: 'regression' | 'suite'): Promise<{ stdout: string; command: Command }> {
    const actual = ['--import', join(trees.scratch, 'watchdog.ts'), ...args];
    const result = await runIn(trees, tree, actual, timeout, signal, scope);
    if (result.failure) throw new Hold(`${operation.phase}: ${result.failure}.`);
    return { stdout: result.stdout, command: { name: operation.phase, argv: ['node', ...actual.map(arg => arg.replace(trees.scratch, '<scratch>'))],
      code: result.code, timeoutMs: timeout, durationMs: result.durationMs } };
  }

  function checkCase(data: Check, trial: Trial) {
    if (!data.case || data.command.code !== 0) throw new Hold('Independent replay did not complete.');
    return readCase(data.case, trial);
  }

  const replay = phases.flatMap(phase => cases[phase]).map(item => ({ slot: item.slot, async run(signal?: AbortSignal) {
    const result = await execute(item.slot, item.tree, [join(trees.scratch, 'replay-child.ts'), item.trial.caseId], 17_000, signal);
    const data: Check = { command: result.command, case: JSON.parse(result.stdout) };
    checkCase(data, item.trial);
    return data;
  } }));

  function checkTests(data: Check, full = false) {
    const tests = data.tests;
    if (!tests) throw new Hold('Missing test results.');
    checkReport(tests, data.command.code);
    if (full) {
      const expected = Object.keys(inventory(join(trees.after.path, 'tests')))
        .filter(path => path.endsWith('.test.ts')).map(path => `tests/${path}`)
        .sort((a, b) => a.localeCompare(b, 'en') || (a < b ? -1 : Number(a > b)));
      if (!isDeepStrictEqual(tests.files, expected)) throw new Hold('The offline suite did not report all committed test files.');
      if (tests.counts.failed) throw new Rejected('The candidate fails the full offline suite.');
    }
    return tests;
  }

  const testOperation = (operation: Slot, tree: Tree, full: boolean) => ({ slot: operation, async run(signal?: AbortSignal) {
    const preload = full ? [] : ['--import', join(trees.scratch, 'test-observer.ts')];
    const args = [...preload, '--test', `--test-reporter=${join(trees.scratch, 'test-reporter.ts')}`, full ? suite : regression];
    const result = await execute(operation, tree, args, full ? 180_000 : 30_000, signal, full ? 'suite' : 'regression');
    const data: Check = { command: result.command, tests: JSON.parse(result.stdout) };
    // A completed, failing full suite is a reusable observation, not a pass.
    checkReport(data.tests!, data.command.code);
    return data;
  } });
  const regressionSteps = [testOperation(before, trees.before, false), testOperation(after, trees.after, false)];
  const checks = [{ slot: typed, async run(signal?: AbortSignal): Promise<Check> {
    const result = await execute(typed, trees.after, typeCheck, 35_000, signal);
    if (result.command.code !== 0) result.command.diagnostics = [...new Set(result.stdout.match(/\bTS\d{4}\b/g) ?? [])];
    return { command: result.command };
  } }, testOperation(offline, trees.after, true)];

  function trials(journal: Journal, phase: typeof phases[number]) {
    return cases[phase].flatMap(item => {
      const cached = journal.read<Check>(item.slot);
      return cached ? [checkCase(cached.data, item.trial)] : [];
    });
  }
  function checkReplay(journal: Journal) {
    const a = trials(journal, 'baseline'), b = trials(journal, 'candidate');
    if (a.length !== archive.historical.length || b.length !== a.length || !independentTrials([...a, ...b])) {
      throw new Hold('Incomplete, invalid or shared replay evidence.');
    }
    compareReplay(archive.historical, a, b);
    return a;
  }
  function must(journal: Journal, operation: Slot) {
    const item = journal.read<Check>(operation)?.data;
    if (!item || item.command.name !== operation.phase || !Number.isSafeInteger(item.command.durationMs) || item.command.durationMs < 0) {
      throw new Hold('Missing or inconsistent verification command receipt.');
    }
    return item;
  }
  function checkRegression(journal: Journal, baseline: Trial[], report?: Verification) {
    const a = checkTests(must(journal, before)), b = checkTests(must(journal, after));
    if (report) Object.assign(report.tests, { baselineRegression: a, candidateRegression: b });
    compareRegression(a, b, baseline, archive.test);
  }
  function checkTypecheck(journal: Journal) {
    if (must(journal, typed).command.code !== 0) throw new Hold('Strict type-check did not pass.');
  }
  function populate(journal: Journal, report: Verification, folder: string) {
    report.completions = journal.references();
    report.recovery = journal.recovery();
    report.commands = slots.flatMap(slot => journal.read<Check>(slot)?.data.command ?? []);
    report.tests = { baselineRegression: journal.read<Check>(before)?.data.tests,
      candidateRegression: journal.read<Check>(after)?.data.tests, suite: journal.read<Check>(offline)?.data.tests };
    for (const phase of phases) {
      const records = trials(journal, phase);
      report.counts[phase] = { ...aggregate(records), findings: Object.fromEntries([...new Set(records.flatMap(t => t.findings))]
        .map(finding => [finding, records.filter(t => t.findings.includes(finding)).length])) };
    }
    for (const [name, records] of [['historical', archive.historical], ...phases.map(phase => [phase, trials(journal, phase)] as const)] as const) {
      const file = `${name}-trials.json`;
      report.evidence.push({ name: file, digest: preserve(folder, file, JSON.stringify(records, null, 2) + '\n') });
    }
  }
  return { slots, replay, regressionSteps, checks, checkReplay, checkRegression, checkTypecheck,
    checkSuite: (journal: Journal) => checkTests(must(journal, offline), true), populate };
}
