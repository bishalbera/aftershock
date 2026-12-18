import { isDeepStrictEqual } from 'node:util';
import { runTrial, type TrialContext } from '../harness/index.ts';
import { jobKey } from '../job-identity.ts';
import { deliveries, scenarios, type Scenario } from '../scenarios.ts';
import { verify, type Evidence, type Result } from '../verifier/index.ts';
import { diagnosisSchema, parseOutput, type Diagnosis, type Plan } from './contracts.ts';

export function casesFor(order: Scenario[]) {
  return order.flatMap(scenario => Array.from({ length: scenario === 'lost-ack' ? 5 : 1 }, (_, index) => ({
    scenario, trial: index + 1, caseId: `${scenario}-${index + 1}`,
  })));
}
export const mandatory = casesFor([...scenarios]);
type Case = typeof mandatory[number];
export type Trial = Case & Result & { durationMs: number };

// Copy only synthetic identifiers and bounded collections from the observer.
// Unexpected values fail closed instead of being forwarded to a model.
function safeEvidence(scenario: Scenario, evidence: Evidence): Evidence {
  const jobs = deliveries(scenario);
  const ids = jobs.map(job => job.deliveryId);
  const keys = jobs.map(jobKey);
  const receipt = ({ deliveryId, ticketId }: Evidence['replies'][number]) => {
    if (!ids.includes(deliveryId) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(ticketId)) {
      throw new Error('Unexpected ticket data');
    }
    return { deliveryId, ticketId };
  };
  function snapshot(rows: NonNullable<Evidence['rows']>) {
    if (rows.length > 10) throw new Error('Too many rows');
    return rows.map(row => {
      if (!keys.includes(row.jobKey)) throw new Error('Unexpected identity');
      return { ...receipt(row), jobKey: row.jobKey };
    });
  }
  if (evidence.replies.length > 2) throw new Error('Too many replies');
  const clean: Evidence = { replies: evidence.replies.map(receipt) };
  if (evidence.rows) clean.rows = snapshot(evidence.rows);
  if (evidence.beforeRetry) clean.beforeRetry = snapshot(evidence.beforeRetry);
  if (evidence.commit) clean.commit = receipt(evidence.commit);
  if (evidence.stoppedBy === 'SIGKILL') clean.stoppedBy = 'SIGKILL';
  if (evidence.overlap?.length === 2 && evidence.overlap.every(id => ids.includes(id))) clean.overlap = evidence.overlap;
  return clean;
}

export function verifiedRecord(trial: Trial) {
  const clean = safeEvidence(trial.scenario, trial.evidence);
  const checked = verify(trial.scenario, clean);
  return trial.verdict !== 'HOLD' && checked.verdict === trial.verdict &&
    sameUniqueStrings(checked.findings, trial.findings) && isDeepStrictEqual(clean, trial.evidence);
}

export async function executeCase(item: Case, timeoutMs: number, worker?: URL, context?: TrialContext): Promise<Trial> {
  const start = performance.now();
  let result: Result;
  try {
    const observed = await runTrial(item.scenario, timeoutMs, worker, context);
    const evidence = safeEvidence(item.scenario, observed.evidence);
    result = observed.verdict === 'HOLD' ? { ...observed, evidence } : verify(item.scenario, evidence);
  } catch {
    result = { scenario: item.scenario, evidence: { replies: [] }, verdict: 'HOLD', findings: ['observation-failed'] };
  }
  return { ...item, ...result, durationMs: Math.round(performance.now() - start) };
}

export function aggregate(trials: Trial[]) {
  const count = (verdict: Result['verdict']) => trials.filter(t => t.verdict === verdict).length;
  const occurrences = (finding: string) => trials.filter(t => t.findings.includes(finding)).length;
  const failed = trials.filter(t => t.verdict === 'FAIL');
  return {
    total: trials.length, passed: count('PASS'), failed: failed.length, held: count('HOLD'),
    duplicateTickets: occurrences('duplicate-ticket'), changedRetryIds: occurrences('retry-id-changed'),
    missingTickets: occurrences('missing-ticket'), incorrectDeduplication: occurrences('incorrect-deduplication'),
    affectedScenarios: [...new Set(failed.map(t => t.scenario))],
  };
}

export type Handoff = { plan: Plan; summary: ReturnType<typeof aggregate>; trials: Trial[] };

function sameUniqueStrings(left: string[], right: string[]) {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === left.length && b.size === right.length && isDeepStrictEqual(a, b);
}

function supportedCitations(diagnosis: Diagnosis, trials: Trial[]) {
  const { evidenceReferences, observedFacts } = diagnosis;
  const cited = new Set(evidenceReferences);
  const facts = new Map(observedFacts.map(fact => [fact.reference, fact]));
  if (cited.size !== evidenceReferences.length || facts.size !== observedFacts.length || facts.size !== cited.size) return false;
  for (const reference of cited) {
    const trial = trials.find(t => t.caseId === reference);
    const fact = facts.get(reference);
    if (!trial || !fact || fact.verdict !== trial.verdict || !sameUniqueStrings(fact.findings, trial.findings)) return false;
  }
  const controls = trials.filter(t => t.verdict === 'PASS');
  return trials.every(t => t.verdict !== 'FAIL' || cited.has(t.caseId)) &&
    (!controls.length || controls.some(t => cited.has(t.caseId)));
}

export function validateDiagnosis(text: string, trials: Trial[]) {
  const diagnosis = parseOutput<Diagnosis>(text, diagnosisSchema);
  if (!supportedCitations(diagnosis, trials)) throw new Error('Missing or unsupported evidence citation');
  const actual = aggregate(trials).affectedScenarios;
  if (!sameUniqueStrings(diagnosis.affectedScenarios, actual)) {
    throw new Error('Unsupported scenario claims');
  }
  return diagnosis;
}

export function independentTrials(trials: Trial[]) {
  const seen = new Set<string>();
  for (const { evidence } of trials) {
    // Within one database the receipt, snapshots and replies can all name the
    // same ticket. No other isolated database may claim any of those IDs.
    if (!evidence.rows) return false;
    const records = [...evidence.replies, ...evidence.rows, ...(evidence.beforeRetry ?? [])];
    if (evidence.commit) records.push(evidence.commit);
    const ids = new Set(records.map(record => record.ticketId));
    for (const id of ids) {
      if (seen.has(id)) return false;
      seen.add(id);
    }
  }
  return true;
}

function complete(plan: Plan, trials: Trial[]) {
  const expected = casesFor(plan.orderedScenarios.map(entry => entry.scenario));
  if (trials.length !== mandatory.length || !mandatory.every(item => expected.some(c => c.caseId === item.caseId))) return false;
  return trials.every((t, i) => {
    const item = expected[i];
    if (t.caseId !== item.caseId || t.scenario !== item.scenario || t.trial !== item.trial || t.verdict === 'HOLD') return false;
    const checked = verify(t.scenario, t.evidence);
    return checked.verdict === t.verdict && sameUniqueStrings(checked.findings, t.findings);
  });
}

export function decide(plan: Plan, trials: Trial[], diagnosis: Diagnosis) {
  if (!complete(plan, trials) || !independentTrials(trials) || !supportedCitations(diagnosis, trials)) return 'HOLD';
  const failures = trials.filter(t => t.verdict === 'FAIL');
  if (!failures.length) return 'HEALTHY';
  const reproduced = failures.some((t, i) => failures.slice(i + 1).some(other =>
    t.scenario === other.scenario && sameUniqueStrings(t.findings, other.findings)));
  if (!reproduced || diagnosis.confidence === 'low' ||
      !diagnosis.violatedInvariants.length || !diagnosis.requiredRegressionTests.length ||
      /^(none|unknown|no repair|no change|not applicable)/i.test(diagnosis.recommendedRepair.trim()) ||
      /^(none|unknown|not enough evidence|insufficient evidence)/i.test(diagnosis.rootCauseHypothesis.trim())) return 'HOLD';
  return 'REPAIR_REQUIRED';
}
