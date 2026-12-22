import { checkQuality } from '../src/quality/workflow.ts';

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--json')) {
  console.error('Usage: npm run quality:check -- [--json]');
  process.exitCode = 1;
} else {
  const report = await checkQuality();
  if (args.length) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`${report.verdict} — main gate for committed HEAD ${report.expectedSha ?? 'unavailable'}`);
    if (report.analyzedSha) console.log(`Analysis ${report.analysisId} at ${report.analysisDate}: ${report.analyzedSha}`);
    if (report.problem) console.log(report.problem);
    for (const condition of report.conditions.filter(item => item.status === 'ERROR')) {
      console.log(`- ${condition.scope}: ${condition.metric}, measured ${condition.actualValue}; fails when ${condition.comparator} ${condition.threshold}`);
    }
    console.log(`Unpublished candidate: ${report.candidateGate}. ${report.nextAction}\n${report.dashboard}`);
  }
  if (report.verdict !== 'MAIN_PASS') process.exitCode = 1;
}
