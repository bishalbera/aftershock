import { coordinate } from '../src/campaign/coordinator.ts';
import { Hold } from '../src/campaign/identity.ts';
import { inspect, listCampaigns } from '../src/campaign/status.ts';
import type { Report } from '../src/omega/workflow.ts';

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
  if (path.startsWith('runs/')) console.log('Export:', path);
  console.log(`Decision: ${report.decision} (${report.durationMs} ms)`);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'list' && !args.length) {
    for (const id of listCampaigns()) {
      try {
        const state = inspect(id);
        console.log(id, state.mode, state.status, state.completed, 'completed', state.decision ?? '');
      } catch {
        console.log(id, 'HOLD: check integrity');
      }
    }
    return;
  }
  if (command === 'status' && args.length === 1) {
    const state = inspect(args[0]);
    const { cases, attempts, receipts, interrupted, agents, ...summary } = state;
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  const exportReport = args.at(-1) === '--export';
  if (exportReport) args.pop();
  const resume = command === 'resume';
  if ((!resume && command !== 'offline' && command !== 'live') || args.length !== Number(resume)) {
    throw new Hold('Expected offline, live, list, status <id> or resume <id> with optional --export.');
  }
  const { report, path } = await coordinate(resume ? { id: args[0], exportReport } : { mode: command, exportReport });
  summarize(report, path);
  if (report.decision === 'HOLD') process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error('HOLD:', error instanceof Hold ? error.message : 'Check campaign integrity, configuration and storage permissions.');
  process.exitCode = 1;
}
