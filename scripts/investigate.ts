import { loadEnvFile } from 'node:process';
import { createCampaign } from '../src/omega/reports.ts';
import { investigate, type Report } from '../src/omega/workflow.ts';

function summarize(report: Report, path: string) {
  const { summary, plan, diagnosis, agents } = report;
  console.log(report.mode === 'offline' ? 'OFFLINE — deterministic agent fixtures, real harness' : 'LIVE — configured model');
  console.log('Campaign:', report.campaignId, 'Omega run:', report.workflowRunId ?? 'not started');
  if (plan) console.log('Planner →', plan.orderedScenarios.map(entry => entry.scenario).join(' → '));
  console.log(`Harness + verifier → ${summary.total} trials: ${summary.passed} passed, ${summary.failed} failed, ${summary.held} held`);
  console.log(`Evidence → ${summary.duplicateTickets} duplicates, ${summary.changedRetryIds} changed IDs, ${summary.missingTickets} missing, ${summary.incorrectDeduplication} incorrect merges`);
  if (diagnosis) {
    console.log('Investigator →', diagnosis.summary, diagnosis.rootCauseHypothesis);
    console.log('Recommendation:', diagnosis.recommendedRepair);
  }
  for (const agent of agents) {
    console.log(`${agent.role}: ${agent.durationMs} ms, ${agent.requests} provider requests`, agent.tokens ?? 'no reported tokens');
  }
  for (const error of report.errors) console.error(error);
  console.log('Report:', path);
  console.log(`Decision: ${report.decision} (${report.durationMs} ms)`);
}

async function main() {
  const [mode, flag, ...extra] = process.argv.slice(2);
  if ((mode !== 'offline' && mode !== 'live') || (flag && flag !== '--export') || extra.length) {
    throw new Error('Invalid options');
  }
  const campaign = createCampaign();
  const shared = { campaignId: campaign.campaignId, recorder: campaign.recorder };
  let env: NodeJS.ProcessEnv = {};
  if (mode === 'live') {
    try {
      loadEnvFile('.env');
      env = process.env;
    } catch {
      // Empty configuration fails closed and still produces a HOLD report.
    }
  }
  const report = await investigate(mode === 'live' ? { ...shared, mode, env } : { ...shared, mode });
  const path = campaign.finish(report, flag === '--export');
  summarize(report, path);
  if (report.decision === 'HOLD') process.exitCode = 1;
}

try {
  await main();
} catch {
  console.error('HOLD: check the mode, optional --export flag and report directory permissions.');
  process.exitCode = 1;
}
