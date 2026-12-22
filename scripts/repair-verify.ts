import { Hold } from '../src/campaign/identity.ts';
import { sha256 } from '../src/repair/verification/archive.ts';
import { exportVerification } from '../src/repair/verification/export.ts';
import type { Verification } from '../src/repair/verification/receipt.ts';
import { runVerification, verificationStatus } from '../src/repair/verification/workflow.ts';

function display(report: Verification) {
  if (report.candidate) console.log(`Base: ${report.candidate.base}\nPatch SHA-256: ${report.candidate.patchDigest}`);
  const before = report.counts.baseline, after = report.counts.candidate;
  const baselineTest = report.tests.baselineRegression, candidateTest = report.tests.candidateRegression;
  const row = (name: string, a: number | string | undefined, b: number | string | undefined) =>
    console.log(`${name.padEnd(24)} ${String(a ?? '—').padStart(8)} ${String(b ?? '—').padStart(8)}`);
  row('Check', 'Baseline', 'Candidate');
  row('Replay passed', before?.passed, after?.passed);
  row('Replay failed', before?.failed, after?.failed);
  row('Replay held', before?.held, after?.held);
  for (const finding of new Set([...Object.keys(before?.findings ?? {}), ...Object.keys(after?.findings ?? {})])) {
    row(finding, before && (before.findings[finding] ?? 0), after && (after.findings[finding] ?? 0));
  }
  row('Regression passed', baselineTest?.counts.passed, candidateTest?.counts.passed);
  row('Regression failed', baselineTest?.counts.failed, candidateTest?.counts.failed);
  for (const { name, failure, attributed } of baselineTest?.named ?? []) {
    if (failure) console.log(`Baseline assertion: ${JSON.stringify(name)} (${attributed ? `${attributed.scenario}: ${attributed.assertion}` : failure.reason})`);
  }
  const typed = report.commands.find(command => command.name === 'typecheck');
  console.log(`Type-check: ${typed ? typed.code === 0 && !typed.failure ? 'PASS' : 'not passed' : 'not run'}`);
  const suite = report.tests.suite?.counts;
  console.log(`Full suite: ${suite ? `${suite.passed}/${suite.tests} passed (${suite.failed} failed, ${suite.skipped} skipped)` : 'no complete result'}`);
  const historical = report.verifierVersion === 1 ? 'Historical v1 (not a current-policy verdict): ' : '';
  console.log(`\n${historical}${report.verdict}: ${report.reason}\nReceipt: ${report.receipt}`);
}

const [command, id, flag, digest, ...extra] = process.argv.slice(2);
const controller = new AbortController();
const abort = () => controller.abort();
process.on('SIGINT', abort);
process.on('SIGTERM', abort);
try {
  const historical = command === 'status' && flag === '--historical' && digest === undefined;
  const exporting = command === 'status' && flag === '--export' && digest === undefined;
  if (!id || extra.length || (command !== 'verify' && command !== 'status') ||
      (flag !== undefined && !historical && !exporting && (command !== 'verify' || flag !== '--reviewed-patch' || !sha256.test(digest ?? '')))) {
    throw new Hold('Expected verify <repair-id> [--reviewed-patch SHA-256] or status <repair-id> [--historical | --export].');
  }
  const report = command === 'verify' ? await runVerification(id, { reviewedPatch: digest, signal: controller.signal }) : verificationStatus(id, historical);
  if (exporting) console.log(JSON.stringify(exportVerification(report), null, 2));
  else display(report);
  if (historical || report.verdict !== 'LOCAL_PASS') process.exitCode = 1;
} catch (error) {
  console.error('HOLD:', error instanceof Hold ? error.message : 'Verification evidence is missing, unreadable or incomplete.');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', abort);
  process.off('SIGTERM', abort);
}
