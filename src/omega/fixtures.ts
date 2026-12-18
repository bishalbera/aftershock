import type { Diagnosis, Plan } from './contracts.ts';
import type { Handoff } from './evidence.ts';

// Deterministic model fixtures, not live reasoning or a substitute for trial data.
export const fixturePlan: Plan = {
  planId: 'fixture-risk-first', objective: 'Test retry safety and preserve distinct jobs.',
  orderedScenarios: [
    { scenario: 'lost-ack', priority: 'high', rationale: 'Expose ambiguous delivery after commit.', expectedInvariant: 'All five retries must recover the first ID.' },
    { scenario: 'concurrent', priority: 'high', rationale: 'Test overlapping deliveries.', expectedInvariant: 'Both replies must identify one row.' },
    { scenario: 'distinct', priority: 'high', rationale: 'Detect overly broad deduplication.', expectedInvariant: 'Matching errors from different builds need different IDs.' },
    { scenario: 'before-send', priority: 'medium', rationale: 'Separate pre-write loss from a lost acknowledgement.', expectedInvariant: 'Zero rows before retry and one after.' },
    { scenario: 'normal', priority: 'low', rationale: 'Check basic persistence and reply integrity.', expectedInvariant: 'One reply matching one stored ticket.' },
  ],
  investigationStrategy: 'Compare the interruption points with normal delivery. Distinct builds rule out deduplication by message alone.',
};

export function fixtureDiagnosis({ summary, trials }: Handoff): Diagnosis {
  const duplicate = summary.duplicateTickets > 0;
  const healthy = summary.failed === 0 && summary.held === 0;
  const controls = trials.filter(t => t.verdict === 'PASS').map(t => t.scenario);
  return {
    investigationId: 'fixture-evidence-review', affectedScenarios: summary.affectedScenarios,
    summary: `${summary.failed} failures, ${summary.held} held. Passing cases: ${[...new Set(controls)].join(', ') || 'none'}. Distinct jobs test for false merging.`,
    evidenceReferences: trials.map(t => t.caseId),
    observedFacts: trials.map(t => ({ reference: t.caseId, verdict: t.verdict, findings: t.findings })),
    rootCauseHypothesis: duplicate ? 'Repeated submissions may not share an atomic logical job identity.' : 'No supported duplicate hypothesis.',
    violatedInvariants: duplicate ? ['At most one stored ticket per logical job.'] : [],
    confidence: healthy ? 'high' : duplicate && !summary.held ? 'medium' : 'low',
    recommendedRepair: duplicate ? 'Use a stable job key across retries and return the original ticket on conflict.' : 'No repair indicated by this fixture.',
    requiredRegressionTests: duplicate ? ['Replay after commit and overlap retries. Assert one row and one ID.', 'Keep separate IDs for different builds with identical messages.'] : [],
    uncertainties: ['Black-box observations cannot identify the exact implementation defect.'],
  };
}
