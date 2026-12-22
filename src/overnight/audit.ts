import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { campaignPattern, hash } from '../campaign/identity.ts';
import { casesFor, independentTrials, verifiedRecord, type Trial } from '../omega/evidence.ts';
import { scenarios, type Scenario } from '../scenarios.ts';
import { revision } from '../tirion/git.ts';
import { privateDirectory } from '../tirion/workspace.ts';
import { verify } from '../verifier/index.ts';
import { checkpointHistory, type HandoffEvent } from './audit-handoff.ts';
import { artifactLines, digest, requireEvidence as check, sha, timestamp, whole } from './audit-stream.ts';
import { storageCap, type Line } from './log.ts';
import { byCondition, combine, profiles, summarize, targetMs, trialMs, unexpected, type Profile } from './measure.ts';

type LogEvent<T extends Line['event']> = Extract<Line, { event: T }>;
type PrivateBatch = { id: string; batch: number; profile: Profile; trials: Trial[]; evidenceRef: string };
const isSha = (value: unknown): value is string => typeof value === 'string' && sha.test(value);
const isDigest = (value: unknown): value is string => typeof value === 'string' && digest.test(value);
const retryCases = new Set(['lost-ack', 'concurrent', 'before-send']);
const timingTolerance = 2_000; // recorded wall clock vs monotonic measurements

function gate(line: LogEvent<'quality'>, at: number) {
  const r = line.result;
  check(r?.schemaVersion === 1 && r.scope === 'main' && r.candidateGate === 'UNSCANNED' &&
    (r.expectedSha === null || isSha(r.expectedSha)) && (r.analyzedSha === null || isSha(r.analyzedSha)) &&
    line.source === (line.mode === 'live' ? 'public-read' : 'offline-fixture') && line.matchesShift === (r.expectedSha === line.revision) &&
    timestamp(r.observedAt) <= at && ['MAIN_PASS', 'MAIN_FAIL', 'HOLD'].includes(r.verdict) && Array.isArray(r.conditions) &&
    r.conditions.length <= 64, 'Invalid recorded quality result');
  const id = r.analysisId;
  check((id === null && r.analysisDate === null && r.analyzedSha === null) || (typeof id === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.+/=-]{0,127}$/.test(id) && isSha(r.analyzedSha) && timestamp(r.analysisDate) <= at), 'Invalid quality analysis identity');
  check(r.verdict === 'HOLD' || (id !== null && r.analyzedSha === r.expectedSha && r.conditions.length > 0 &&
    r.conditions.every(c => c.status === 'OK' || c.status === 'ERROR') &&
    (r.verdict === 'MAIN_FAIL') === r.conditions.some(c => c.status === 'ERROR')), 'Inconsistent recorded quality verdict');
  const coverage = r.conditions.filter(c => c.metric === 'new_coverage' && c.scope === 'new-code');
  check(coverage.length <= 1 && (!coverage.length || (typeof coverage[0].actualValue === 'string' &&
    /^(?:\d{1,2}(?:\.\d{1,10})?|100(?:\.0{1,10})?)$/.test(coverage[0].actualValue))), 'Invalid recorded new-code coverage');
  return { phase: line.phase, source: line.source, scope: r.scope, verdict: r.verdict, matchesShift: line.matchesShift, expectedSha: r.expectedSha,
    analyzedSha: r.analyzedSha, analysisId: id, analysisDate: r.analysisDate, observedAt: r.observedAt, coverage: coverage[0]?.actualValue ?? null };
}

function checkedTrials(row: LogEvent<'batch'>, saved: PrivateBatch, order: Scenario[]) {
  const profile = profiles[(row.batch - 1) % profiles.length];
  check(equal(row.profile, profile) && equal(saved.profile, profile), 'Unexpected batch profile');
  const expected = casesFor(profile.ordering === 'planner' ? order : [...order.slice(1), order[0]]);
  const { trials } = saved;
  check(Array.isArray(trials) && trials.length > 0 && trials.length <= expected.length && trials.length % profile.workers === 0 &&
    trials.every((t, i) => t?.scenario === expected[i].scenario && t.caseId === expected[i].caseId && t.trial === expected[i].trial &&
      whole(t.durationMs) && t.durationMs <= row.durationMs + timingTolerance && Array.isArray(t.findings)), 'Missing or out-of-order trial slots');
  for (const [index, trial] of trials.entries()) {
    if (trial.verdict !== 'HOLD') check(verifiedRecord(trial), 'Independent verdict disagrees with trial receipt');
    else check(index >= trials.length - profile.workers && verify(trial.scenario, trial.evidence).verdict === 'HOLD' &&
      trial.findings.length === 1 && ['timeout', 'observation-failed', 'incomplete-evidence'].includes(trial.findings[0]), 'Invalid held trial receipt');
  }
  check(independentTrials(trials.filter(t => t.verdict !== 'HOLD')), 'Shared ticket evidence within a batch');
  const totals = summarize(trials);
  check(equal(row.totals, totals) && equal(row.conditions, byCondition(trials, profile)) &&
    row.retries === trials.filter(t => t.verdict !== 'HOLD' && retryCases.has(t.scenario)).length &&
    row.complete === (trials.length === expected.length && totals.held === 0), 'Public batch disagrees with recomputed observations');
  return { trials, totals };
}

export async function auditShift(id: string, root = process.cwd()) {
  check(campaignPattern.test(id), 'Invalid shift ID');
  const checkout = realpathSync(root);
  const auditRevision = revision(checkout);
  const publicDir = join(checkout, 'runs', 'overnight');
  const rawDir = join(checkout, '.aftershock', 'overnight');
  const shiftDir = join(rawDir, id);
  const directories = [join(checkout, 'runs'), publicDir, join(checkout, '.aftershock'), rawDir, shiftDir];
  for (const path of directories) privateDirectory(path, false);
  const history = checkpointHistory();
  const cohorts = new Map<number, string>();
  const privateRecords = artifactLines(join(shiftDir, 'evidence.jsonl'));
  let batch = 0, full = 0, rawBytes = 0, publicBytes = 0, partial = 0, both = 0, largestBatchGapMs = 0;
  let start: LogEvent<'start'> | undefined, end: LogEvent<'end'> | undefined;
  let previousAt = 0, largestLogGapMs = 0, planAt = 0, lastBatchAt = 0, lastBatchEnd = 0, measuredSpan = 0;
  let totals = summarize([]), expectedOdd: LogEvent<'unexpected'> | undefined, oddSeen = false, pilot = false;
  const counts = new Map(scenarios.map(scenario => [scenario, summarize([])]));
  const gates: ReturnType<typeof gate>[] = [];
  const handoffs: { event: HandoffEvent; at: number }[] = [];
  let pending: HandoffEvent['phase'] | undefined, reserved = 0, sent = 0;
  let order: Scenario[] | undefined, final = false;
  async function nextBatch() {
    for (;;) {
      const item = await privateRecords.next();
      if (item.done) return undefined;
      rawBytes += item.value.bytes;
      const record = item.value.record as PrivateBatch & { checkpoint?: unknown };
      if (!Object.hasOwn(record, 'checkpoint')) return record;
      history.add(record, batch);
    }
  }
  try {
    for await (const { record, bytes } of artifactLines(join(publicDir, `${id}.jsonl`))) {
      const line = record as Line;
      const at = timestamp(line.at);
      check(!end && line.shiftId === id && isSha(line.revision) && ['smoke', 'live'].includes(line.mode) && at >= previousAt &&
        (start ? line.revision === start.revision && line.mode === start.mode : line.event === 'start'), 'Shift identity, chronology or event boundary disagrees');
      if (previousAt) largestLogGapMs = Math.max(largestLogGapMs, at - previousAt);
      previousAt = at;
      if (expectedOdd) check(line.event === 'unexpected', 'Missing first unexpected observation event');
      if (line.event === 'end') {
        check(!pending && gates.length === 2 && order && batch > 0 && ['held', 'cancelled', 'target-reached', 'smoke-complete'].includes(line.state) &&
          equal(line.totals, totals) && line.completedBatches === full && line.requestsReserved === reserved && line.requestsSent === sent &&
          whole(line.measurementMs) && line.measurementMs + timingTolerance >= measuredSpan &&
          line.measurementMs <= lastBatchAt - planAt + timingTolerance && (line.state !== 'target-reached' ||
          (line.mode === 'live' && final && line.measurementMs >= start!.targetMs && !totals.held)) &&
          (line.state !== 'smoke-complete' || (line.mode === 'smoke' && final && full === profiles.length)) &&
          (line.state !== 'held' || typeof line.reason === 'string'), 'Terminal totals, timing, budget or closeout disagree');
        end = line;
        continue;
      }
      publicBytes += bytes;
      switch (line.event) {
        case 'start':
          check(!start && isDigest(line.sourceDigest) && whole(line.targetMs) && line.targetMs > 0 && whole(line.requestCeiling) &&
            (line.mode === 'live' ? line.targetMs === targetMs && line.requestCeiling >= 2 && line.requestCeiling <= 12 : line.requestCeiling === 0),
          'Invalid shift start');
          start = line; break;
        case 'quality':
          check(gates.length === 0 ? line.phase === 'startup' && !order : gates.length === 1 && line.phase === 'closeout' && !pending && !!order,
            'Quality event out of order');
          gates.push(gate(line, at)); break;
        case 'reservation':
          check(line.mode === 'live' && gates.length === 1 && !pending && !final && line.requestsReserved === reserved + 1 &&
            line.requestsReserved <= start!.requestCeiling - Number(line.phase !== 'final') &&
            (!order ? line.phase === 'plan' : batch > 0 && ['interim', 'final'].includes(line.phase)), 'Invalid request reservation');
          pending = line.phase; reserved++; break;
        case 'handoff': {
          const metric = line.metric;
          check(gates.length === 1 && !final && (line.mode === 'smoke' ? metric?.requests === 0 :
            (metric?.requests === 1 ? pending === line.phase : metric?.requests === 0 && pending === undefined && line.status === 'HOLD')) &&
            whole(metric.durationMs) && metric.role === (line.phase === 'plan' ? 'planner' : 'investigator') &&
            ['HOLD', 'completed'].includes(line.status) && handoffs.length < 12, 'Invalid recorded agent handoff');
          if (line.phase === 'plan') {
            check(!order && !batch && line.status === 'completed' && Array.isArray(line.order) && line.order.length === scenarios.length &&
              scenarios.every(s => line.order!.includes(s)), 'Invalid Planner order');
            order = line.order as Scenario[]; planAt = at;
          } else {
            check(order && (line.phase === 'interim' || line.phase === 'final') && line.batch && cohorts.has(line.batch), 'Unrecognized Investigator cohort');
            final = line.phase === 'final';
          }
          pending = undefined; sent += metric.requests;
          handoffs.push({ event: line, at }); break;
        }
        case 'batch': {
          check(order && gates.length === 1 && !final && pending !== 'final' && !partial && !totals.held &&
            line.batch === batch + 1 && batch < 100_000 && whole(line.durationMs) && line.durationMs > 0 && isDigest(line.evidenceRef),
          'Gap or unexpected batch event');
          const batchAt = timestamp(line.startedAt);
          const batchGap = lastBatchAt ? at - lastBatchAt : 0;
          check(batchAt >= (lastBatchAt || planAt) && batchAt >= lastBatchEnd - timingTolerance && batchAt <= at &&
            batchAt + line.durationMs <= at + timingTolerance && batchGap < 9 * trialMs + timingTolerance,
          'Batch timestamp or measurement gap disagrees');
          lastBatchAt = at; lastBatchEnd = batchAt + line.durationMs; measuredSpan = Math.max(measuredSpan, lastBatchEnd - planAt);
          largestBatchGapMs = Math.max(largestBatchGapMs, batchGap);
          const saved = await nextBatch();
          check(saved?.id === id && saved.batch === line.batch && saved.evidenceRef === line.evidenceRef &&
            hash({ id: saved.id, batch: saved.batch, profile: saved.profile, trials: saved.trials }) === line.evidenceRef,
          'Missing or mismatched private batch evidence');
          const observed = checkedTrials(line, saved, order);
          totals = combine(totals, observed.totals);
          for (const trial of observed.trials) {
            counts.set(trial.scenario, combine(counts.get(trial.scenario)!, summarize([trial])));
            if (trial.findings.includes('duplicate-ticket') && trial.findings.includes('retry-id-changed')) both++;
          }
          const odd = !oddSeen && observed.trials.find(unexpected);
          if (odd) expectedOdd = { event: 'unexpected', batch: line.batch, caseId: odd.caseId, verdict: odd.verdict,
            findings: odd.findings, evidenceRef: line.evidenceRef, shiftId: id, revision: line.revision, mode: line.mode, at: line.at };
          batch++; full += Number(line.complete); partial += Number(!line.complete);
          if (line.complete) cohorts.set(batch, hash(observed.trials));
          break;
        }
        case 'unexpected':
          check(expectedOdd && equal({ ...expectedOdd, at: line.at }, line), 'Unexpected observation marker disagrees');
          oddSeen = true; expectedOdd = undefined; break;
        case 'pilot':
          check(!pilot && batch === profiles.length && gates.length === 1 && !final, 'Pilot event out of order');
          pilot = true; break;
        default: check(false, 'Unknown shift log event');
      }
    }
    check(start && end && !await nextBatch() && end.bytes === publicBytes + rawBytes && end.bytes <= storageCap, 'Missing terminal event, extra evidence or byte totals disagree');
  } finally { await privateRecords.return(undefined); }
  check(handoffs.length === history.size && new Set(handoffs.map(h => h.event.runId)).size === handoffs.length,
    'Public and private handoff counts disagree');
  let diagnosis = 'not-recorded';
  for (const { event, at } of handoffs) {
    const status = history.inspect(event, at, order, cohorts, event.phase === 'final' ? totals : undefined);
    if (event.phase === 'final') diagnosis = status;
  }
  check(!['target-reached', 'smoke-complete'].includes(end.state) || diagnosis === 'accepted', 'Successful shift lacks accepted diagnosis');
  return { id, testedRevision: start.revision, auditRevision, sourceDigest: start.sourceDigest, mode: start.mode,
    durationMs: end.measurementMs, targetMs: start.targetMs, largestLogGapMs, largestBatchGapMs, full, partial, totals,
    byScenario: Object.fromEntries(counts), both, gates, sent, reserved, ceiling: start.requestCeiling, original: end.state,
    measurement: end.measurementMs >= start.targetMs && !totals.held ? 'target-reached' : end.state === 'smoke-complete' ? 'smoke-complete' : 'short-or-held',
    diagnosis, audit: 'RECONCILED' as const };
}
