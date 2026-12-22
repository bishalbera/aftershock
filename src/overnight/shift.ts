import { randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { hash, Hold, sourceIdentity } from '../campaign/identity.ts';
import { parsePlan, type Plan } from '../omega/contracts.ts';
import { aggregate } from '../omega/evidence.ts';
import { checkQuality } from '../quality/workflow.ts';
import { git, revision, verifyBase } from '../tirion/git.ts';
import { shiftAgents, type HandoffPhase, type Mode, type Review } from './agents.ts';
import { openLog, saveMorning, storageCap, type End, type Estimate } from './log.ts';
import { byCondition, combine, measure, profiles, smokeBatches, summarize, targetMs, unexpected, type Counts } from './measure.ts';
import { staleSmokeGate } from './quality-fixture.ts';

const control = 'sample writer (original vulnerable control; duplicate writes and changed retry IDs are expected in retry cases)';
const reviewIntervalMs = 60 * 60 * 1000;
const modelMs = 35_000;
const smokeMs = 75_000;
export function plannedWork(maxRequests: number) {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 2 || maxRequests > 12) throw new Hold('Choose a total request ceiling of 2–12.');
  return { revision: revision(process.cwd()), durationHours: 6.5, trialSlotsPerBatch: 9, profiles, requestCeiling: maxRequests,
    requests: 'One Planner, one reserved final Investigator; optional interim only for new unexpected evidence, at most once per hour.',
    control, candidateGate: 'UNSCANNED', storageCapBytes: storageCap };
}

type Options = Mode & { signal?: AbortSignal; smokeRoot?: string; onBatch?: (index: number) => void };

export async function overnight(options: Options) {
  const live = options.mode === 'live';
  const root = realpathSync(process.cwd());
  const source = sourceIdentity();
  if (revision(root) !== source.revision || git(root, 'rev-parse', '--show-toplevel').trim() !== root) {
    throw new Hold('Run the shift from the project root.');
  }
  if (live) {
    plannedWork(options.maxRequests);
    verifyBase(root, source.revision);
    const changes = git(root, 'status', '--porcelain', '--untracked-files=all', '--', 'src', 'sample', 'scripts', 'tests/fixtures', 'package.json', 'package-lock.json');
    if (changes.split('\n').some(line => line && line !== '?? sample/.gitkeep')) throw new Hold('Live shifts require committed tested sources.');
  }
  const id = randomUUID();
  const log = openLog((!live && options.smokeRoot) || root, id, source.revision, options.mode);
  const target = live ? targetMs : smokeMs;
  let totals = summarize([]), completedBatches = 0, measurementMs = 0, sent = 0;
  let estimate: Estimate | null = null;
  let state: End['state'] = 'held', reason = 'Shift could not complete';
  let stop = false;
  let interim: Promise<void> | undefined;
  const conditions = new Map<string, Counts>();
  const agent = shiftAgents(options, event => log.evidence(event), (phase, used) => log.event({ event: 'reservation', phase, requestsReserved: used }));
  const caller = options.signal ?? new AbortController().signal;
  function verifySource() {
    if (!isDeepStrictEqual(sourceIdentity(), source)) throw new Hold('Tested revision or source digest changed');
  }
  async function quality(phase: 'startup' | 'closeout') {
    const result = live ? await checkQuality() : await staleSmokeGate(source.revision);
    const matchesShift = result.expectedSha === source.revision;
    const maintainerAction = matchesShift ? result.nextAction : 'Check the main gate for the exact shift SHA before making any gate claim.';
    log.event({ event: 'quality', phase, source: live ? 'public-read' : 'offline-fixture', result, matchesShift, maintainerAction });
  }
  async function handoff(phase: HandoffPhase, evidence?: Review) {
    const deadline = AbortSignal.timeout(modelMs);
    const result = await agent.handoff(phase, live || phase !== 'final' ? AbortSignal.any([deadline, caller]) : deadline, evidence);
    const order = phase === 'plan' && result.output ? parsePlan(result.output).orderedScenarios.map(item => item.scenario) : undefined;
    sent += result.metric.requests;
    log.event({ event: 'handoff', phase, metric: result.metric, status: result.status, runId: result.runId, batch: evidence?.batch, order });
    return result.output;
  }
  let last: Review | undefined, notable: Review | undefined;
  const withTotals = (review: Review): Review => ({ ...review, shiftTotals: totals,
    byCondition: [...conditions].map(([condition, counts]) => ({ ...counts, condition })) });
  const signatures = new Set<string>();
  let reviewedSignatures = 0, pilotBytes = 0, pilotMs = 0, pilotTrials = 0, lastReviewMs = 0;
  const remember = (plan: Plan, batch: number, trials: Review['trials'], odd: Review['trials']) => {
    const had = signatures.size;
    for (const trial of odd) signatures.add(JSON.stringify([trial.scenario, trial.verdict, trial.findings.toSorted((a, b) => a.localeCompare(b, 'en'))]));
    if (trials.length !== 9 || trials.some(t => t.verdict === 'HOLD')) return;
    last = { plan, trials, batch, summary: aggregate(trials), shiftTotals: totals, byCondition: [] };
    if (signatures.size > had) notable = last;
  };
  try {
    log.event({ event: 'start', targetMs: target, requestCeiling: live ? options.maxRequests : 0, sourceDigest: source.digest, control });
    await quality('startup');
    verifySource();
    caller.throwIfAborted();
    const text = await handoff('plan');
    if (!text) throw new Hold('Planner did not produce a valid plan');
    const plan = parsePlan(text);
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const deadline = () => elapsed() >= target;
    try {
      for (let batch = 1; !stop && !deadline() && !caller.aborted && (live || batch <= smokeBatches); batch++) {
        log.checkSpace();
        verifySource();
        const startedAt = new Date().toISOString();
        const batchStart = performance.now();
        const before = log.bytes;
        const profile = profiles[(batch - 1) % profiles.length];
        const trials = await measure(plan, profile, log.scratch, () => caller.aborted || stop || deadline());
        const durationMs = Math.max(1, Math.round(performance.now() - batchStart));
        verifySource();
        if (!trials.length) break;
        const counts = summarize(trials);
        const complete = trials.length === 9 && counts.held === 0;
        const odd = trials.filter(unexpected);
        const evidence = { id, batch, profile, trials };
        const evidenceRef = hash(evidence);
        log.evidence({ ...evidence, evidenceRef });
        const observed = byCondition(trials, profile);
        log.event({ event: 'batch', batch, profile, startedAt, durationMs, complete, totals: counts, conditions: observed,
          retries: trials.filter(t => t.verdict !== 'HOLD' && ['lost-ack', 'concurrent', 'before-send'].includes(t.scenario)).length, evidenceRef });
        totals = combine(totals, counts);
        for (const item of observed) conditions.set(item.condition, combine(conditions.get(item.condition) ?? summarize([]), item));
        if (!signatures.size && odd.length) {
          const { caseId, verdict, findings } = odd[0];
          log.event({ event: 'unexpected', batch, caseId, verdict, findings, evidenceRef });
        }
        remember(plan, batch, trials, odd);
        completedBatches += Number(complete);
        if (batch <= smokeBatches) {
          pilotBytes += log.bytes - before; pilotMs += durationMs; pilotTrials += counts.trials;
          estimate = { bytesPerBatch: Math.ceil(pilotBytes / batch), estimatedShiftBytes: Math.ceil(pilotBytes * targetMs / pilotMs),
            trialsPerSecond: pilotTrials * 1000 / pilotMs };
          if (batch === smokeBatches) log.event({ event: 'pilot', estimate });
        }
        options.onBatch?.(batch);
        if (counts.held) throw new Hold('Harness returned incomplete observations; see the first unexpected evidence');
        if (live && !interim && notable && !caller.aborted && elapsed() - lastReviewMs >= reviewIntervalMs &&
            signatures.size > reviewedSignatures && agent.canReview) {
          reviewedSignatures = signatures.size; lastReviewMs = elapsed();
          interim = handoff('interim', withTotals(notable)).then(answer => { if (!answer) stop = true; }, () => { stop = true; })
            .finally(() => { interim = undefined; });
        }
      }
    } finally { measurementMs = elapsed(); }
    if (caller.aborted) { state = 'cancelled'; reason = 'Operator cancelled the shift; already running trials were drained'; }
    else if (!live && completedBatches === smokeBatches) { state = 'smoke-complete'; reason = 'All smoke pilot batches completed'; }
    else if (live && !stop && measurementMs >= target) { state = 'target-reached'; reason = 'Requested measurement interval reached'; }
    else reason = stop ? 'Interim Investigator failed' : 'Smoke deadline expired before all pilot batches completed';
  } catch (error) {
    state = caller.aborted ? 'cancelled' : 'held';
    reason = caller.aborted ? 'Operator cancelled the shift' : error instanceof Hold ? error.message : 'Shift stopped on an execution or storage error';
  }
  try {
    await interim;
    if (state !== 'cancelled' && stop) { state = 'held'; reason = 'Interim Investigator failed'; }
    verifySource();
    const review = notable ?? last;
    if (review && (!live || !caller.aborted)) {
      if (!await handoff('final', withTotals(review))) { state = 'held'; reason = 'Final Investigator did not produce a valid diagnosis'; }
    } else if (state === 'target-reached' || state === 'smoke-complete') { state = 'held'; reason = 'No complete cohort for final diagnosis'; }
  } catch { state = 'held'; reason = 'Source identity or final handoff could not be verified'; }
  try {
    await quality('closeout');
    verifySource();
  } catch { state = 'held'; reason = 'Could not record closeout or verify unchanged source'; }
  if (caller.aborted && state !== 'held') { state = 'cancelled'; reason = 'Operator cancelled the shift'; }
  const end: End = { state, reason, measurementMs, completedBatches, totals, requestsReserved: agent.used, requestsSent: sent,
    estimate, bytes: log.bytes };
  try { log.event({ event: 'end', ...end }); } finally {
    log.close();
    rmSync(log.scratch, { recursive: true, force: true });
  }
  await saveMorning(log.logPath, log.summaryPath);
  return { id, path: log.logPath, summary: log.summaryPath, ...end };
}
