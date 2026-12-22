import { randomUUID } from 'node:crypto';
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep,
  InMemoryOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { revision } from '../tirion/git.ts';
import { dashboard, observeMain, type Observation } from './sonar.ts';

function decide(expectedSha: string | null, observation?: Observation) {
  const confirmed = expectedSha !== null && observation?.analyzedSha === expectedSha && observation.analysisId && observation.analysisDate && !observation.problem;
  const verdict = confirmed && observation.gate === 'OK' ? 'MAIN_PASS' :
    confirmed && observation.gate === 'ERROR' ? 'MAIN_FAIL' : 'HOLD';
  const nextAction = verdict === 'MAIN_PASS' ? 'Record the verified main gate and continue independent reliability trials.' :
    verdict === 'MAIN_FAIL' ? 'Inspect the failing conditions for this analysis; keep independent reliability trials running.' :
    'Check connectivity and the scan for the expected commit; keep independent reliability trials running.';
  return { schemaVersion: 1, scope: 'main' as const, expectedSha, analyzedSha: observation?.analyzedSha ?? null,
    analysisId: observation?.analysisId ?? null, analysisDate: observation?.analysisDate ?? null,
    observedAt: new Date().toISOString(), verdict, conditions: observation?.conditions ?? [],
    problem: verdict === 'HOLD' ? observation?.problem ?? (expectedSha ? 'No complete quality workflow result.' : 'Could not resolve committed HEAD.') : null,
    nextAction, dashboard, candidateGate: 'UNSCANNED' as const };
}

export type QualityReport = ReturnType<typeof decide> & { steps: string[] };

// Report data, not an authorization or a prerequisite for reliability trials.
// Only the HTTP implementation is injectable; expectedSha always comes from Git.
export async function checkQuality(transport = fetch): Promise<QualityReport> {
  let expectedSha: string;
  try { expectedSha = revision(process.cwd()); } catch { return { ...decide(null), steps: [] }; }

  const fetchMain = tool({ name: 'fetch_main_analysis', description: 'Read the public main analysis for committed HEAD.',
    execute(_input, context) { return observeMain(expectedSha, transport, context.signal); } });
  const decideMain = tool({ name: 'decide_main_gate', description: 'Decide the gate for the exact main revision only.',
    inputSchema: { observation: 'object' },
    execute({ observation }: { observation: Observation }) { return decide(expectedSha, observation); } });
  const graph = defineWorkflow({ name: 'Aftershock main quality check', version: '1', stepDefaults: { retry: { maxAttempts: 1 } },
    steps: [inputStep(), toolStep('analysis', fetchMain, { arguments: {}, config: { timeout: 9_000 } }),
      toolStep('decision', decideMain, { arguments: { observation: '{{nodes.analysis.content}}' } }),
      outputStep('final', { inputFrom: 'nodes.decision.content' })] });
  const app = createOmega({ autoTracing: false, askAgents: false, modelRetry: false,
    journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: randomUUID() } });
  try {
    const run = await app.runWorkflow(graph, { expectedSha }, { maxConcurrency: 1, nodeCache: false });
    const result = run.status === 'succeeded' && run.output ? run.output as ReturnType<typeof decide> : decide(expectedSha);
    return { ...result, steps: run.steps.map(step => step.nodeId) };
  } catch {
    return { ...decide(expectedSha), steps: [] };
  }
}
