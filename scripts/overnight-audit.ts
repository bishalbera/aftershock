import { Hold } from '../src/campaign/identity.ts';
import { auditShift } from '../src/overnight/audit.ts';

try {
  if (process.argv.length !== 3) throw new Hold('Usage: npm run overnight:audit -- <shift-id>');
  const report = await auditShift(process.argv[2]);
  const diagnosis = report.diagnosis === 'accepted' ? 'accepted in the original run' : `${report.diagnosis}; no accepted diagnosis`;
  console.log(`Shift ${report.id} (${report.mode})\nTested commit: ${report.testedRevision}\nRecorded source digest: ${report.sourceDigest}\nAudit HEAD (not the tested commit): ${report.auditRevision}`);
  console.log(`Measurement: ${report.measurement} — ${report.durationMs} ms / ${report.targetMs} ms target`);
  console.log(`Largest public log gap: ${report.largestLogGapMs} ms; largest gap between batch records: ${report.largestBatchGapMs} ms`);
  console.log(`Batches: ${report.full} full, ${report.partial} partial | ${report.totals.trials} trials`);
  console.log('Scenario     PASS / FAIL / HOLD');
  for (const [scenario, count] of Object.entries(report.byScenario)) console.log(`${scenario.padEnd(12)} ${count.passed} / ${count.failed} / ${count.held}`);
  console.log(`Totals: ${report.totals.passed} pass, ${report.totals.failed} fail, ${report.totals.held} hold`);
  console.log(`Duplicate tickets: ${report.totals.duplicates}; changed retry IDs: ${report.totals.changedIds}; both: ${report.both}`);
  for (const gate of report.gates) {
    console.log(`Sonar ${gate.phase} (${gate.source}, ${gate.scope}): ${gate.matchesShift ? gate.verdict : `HOLD (recorded ${gate.verdict}, wrong expected SHA)`}; ` +
      `SHA ${gate.analyzedSha ?? 'unavailable'}; analysis ${gate.analysisId ?? 'unavailable'} at ${gate.analysisDate ?? 'unavailable'}; ` +
      `observed ${gate.observedAt}; new-code coverage ${gate.coverage === null ? 'unavailable' : `${gate.coverage}%`}`);
  }
  console.log(`Model budget: ${report.sent} sent, ${report.reserved} reserved, ceiling ${report.ceiling}\nInvestigator: ${diagnosis}`);
  console.log(`Original shift: ${report.original}\nPost-run audit: ${report.audit} (evidence consistency only; candidate UNSCANNED)`);
  if (report.gates.some(gate => !gate.matchesShift || gate.verdict !== 'MAIN_PASS')) {
    console.log('Maintainer: check the main gate for the tested revision separately from the trial evidence.');
  }
  console.log(report.diagnosis === 'accepted' ? 'Maintainer: review the recorded outcomes without changing the original verdict.' :
    'Maintainer: retain the held or incomplete diagnosis separately from the measurements; do not retry the provider.');
} catch (error) {
  console.error(`Post-run audit: HOLD — ${error instanceof Hold ? error.message : 'Missing, unreadable or invalid shift evidence'}.`);
  process.exitCode = 1;
}
