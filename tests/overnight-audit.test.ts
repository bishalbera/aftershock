import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { hash, input } from '../src/campaign/identity.ts';
import { jobKey } from '../src/job-identity.ts';
import { aggregate, casesFor, type Trial } from '../src/omega/evidence.ts';
import { fixtureDiagnosis, fixturePlan } from '../src/omega/fixtures.ts';
import { auditShift } from '../src/overnight/audit.ts';
import { byCondition, combine, profiles, summarize } from '../src/overnight/measure.ts';
import { deliveries } from '../src/scenarios.ts';
import { git, revision } from '../src/tirion/git.ts';
import { verify, type Evidence } from '../src/verifier/index.ts';

function fixtureTrial(item: ReturnType<typeof casesFor>[number]): Trial {
  const { scenario } = item;
  const rows = deliveries(scenario).map(job => ({ jobKey: jobKey(job), deliveryId: job.deliveryId, ticketId: randomUUID() }));
  const replies = rows.map(({ deliveryId, ticketId }) => ({ deliveryId, ticketId }));
  const evidence: Evidence = { rows, replies };
  if (scenario === 'before-send') Object.assign(evidence, { stoppedBy: 'SIGKILL', beforeRetry: [], rows: rows.slice(1), replies: replies.slice(1) });
  if (scenario === 'lost-ack') Object.assign(evidence, { stoppedBy: 'SIGKILL', commit: replies[0], beforeRetry: rows.slice(0, 1), replies: replies.slice(1) });
  if (scenario === 'concurrent') evidence.overlap = replies.map(reply => reply.deliveryId);
  return { ...item, ...verify(scenario, evidence), durationMs: 25 };
}

// Serialize deliberately small log/checkpoint fixtures; no actual shift, agent or provider is started.
function fixture(t: test.TestContext, options: { rejected?: boolean; partial?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aftershock-closeout-audit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  git(root, 'init', '--template=');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Audit fixture');
  const id = randomUUID(), tested = 'a'.repeat(40);
  const log = join(root, 'runs', 'overnight', `${id}.jsonl`);
  const raw = join(root, '.aftershock', 'overnight', id, 'evidence.jsonl');
  for (const path of [log, raw]) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const publicLines: object[] = [], privateLines: object[] = [];
  const iso = (ms: number) => new Date(1_800_000_000_000 + ms).toISOString();
  const event = (ms: number, data: object) => publicLines.push({ ...data, at: iso(ms), shiftId: id, revision: tested, mode: 'smoke' });
  const serialize = (lines: object[]) => lines.map(record => JSON.stringify(record) + '\n').join('');
  function quality(phase: string, ms: number) {
    event(ms, { event: 'quality', phase, source: 'offline-fixture', matchesShift: true, result: { schemaVersion: 1, scope: 'main',
      expectedSha: tested, analyzedSha: 'b'.repeat(40), analysisId: 'offline-stale', analysisDate: iso(0), observedAt: iso(ms),
      verdict: 'HOLD', candidateGate: 'UNSCANNED', conditions: [] } });
  }
  const checkpoint = (phase: string, at: number, state: object) => ({ id: `workflow_checkpoint_${randomUUID()}`,
    phase, createdAt: iso(at), graphFingerprint: 'fixture', superstep: 2, state });
  const metric = (role: string) => ({ role, requests: 0, durationMs: 1 });
  const start = { event: 'start', targetMs: 2000, requestCeiling: 0, sourceDigest: 'c'.repeat(64) };
  event(0, start); quality('startup', 1);
  const plannerRun = `workflow_run_${randomUUID()}`, investigatorRun = `workflow_run_${randomUUID()}`;
  const order = fixturePlan.orderedScenarios.map(item => item.scenario);
  const planner = JSON.stringify(fixturePlan);
  const done = (nodeId: string, output?: unknown) => ({ nodeId, status: 'succeeded', output });
  privateLines.push({ run: plannerRun, checkpoint: checkpoint('finished', 2, { input,
    steps: [done('input'), done('planner', { content: planner }), done('final', planner)] }) });
  event(2, { event: 'handoff', phase: 'plan', status: 'completed', metric: metric('planner'), runId: plannerRun, order });
  let totals = summarize([]);
  let trials: Trial[] = [];
  for (const [index, profile] of profiles.entries()) {
    const finalPartial = options.partial && index === 3;
    const measuredOrder = profile.ordering === 'planner' ? order : [...order.slice(1), order[0]];
    const batch = index + 1, begin = 3 + index * 500;
    const result = casesFor(measuredOrder).slice(0, finalPartial ? 2 : 9).map(fixtureTrial);
    if (!finalPartial) trials = result;
    const evidence = { id, batch, profile, trials: result };
    const evidenceRef = hash(evidence), counts = summarize(result);
    totals = combine(totals, counts);
    privateLines.push({ ...evidence, evidenceRef });
    event(begin + 499, { event: 'batch', batch, profile, startedAt: iso(begin), durationMs: 498, complete: !finalPartial,
      totals: counts, conditions: byCondition(result, profile), evidenceRef,
      retries: result.filter(t => ['lost-ack', 'concurrent', 'before-send'].includes(t.scenario)).length });
  }
  const review = { batch: options.partial ? 3 : 4, trials, plan: fixturePlan, summary: aggregate(trials), shiftTotals: totals };
  const diagnosis = JSON.stringify(fixtureDiagnosis(review));
  const steps = options.rejected ? [done('input'), { nodeId: 'investigator', status: 'failed', error: 'Unsafe agent output' }] :
    [done('input'), done('investigator', { content: diagnosis }), done('final', diagnosis)];
  privateLines.push({ run: investigatorRun, checkpoint: checkpoint(options.rejected ? 'failed' : 'finished', 2003, { input: review, steps }) });
  event(2003, { event: 'handoff', phase: 'final', status: options.rejected ? 'HOLD' : 'completed', metric: metric('investigator'),
    runId: investigatorRun, batch: review.batch });
  quality('closeout', 2004);
  const evidence = serialize(privateLines), end = { event: 'end', state: options.rejected ? 'held' : options.partial ? 'cancelled' : 'smoke-complete',
    reason: 'Fixture only', measurementMs: 2000, completedBatches: options.partial ? 3 : 4, totals, requestsReserved: 0, requestsSent: 0,
    bytes: Buffer.byteLength(serialize(publicLines) + evidence) };
  event(2005, end);
  const original = serialize(publicLines);
  writeFileSync(log, original, { mode: 0o600 });
  writeFileSync(raw, evidence, { mode: 0o600 });
  return { root, id, tested, log, raw, evidence, original, publicLines, privateLines, end, serialize };
}

test('audit separates a complete measurement from a held final response and a different controller revision', async t => {
  const f = fixture(t, { rejected: true });
  const report = await auditShift(f.id, f.root);
  assert.equal(report.measurement, 'target-reached');
  assert.equal(report.diagnosis, 'unsafe-agent-output');
  assert.equal(report.original, 'held');
  assert.equal(report.audit, 'RECONCILED');
  assert.equal(report.testedRevision, f.tested);
  assert.equal(report.auditRevision, revision(f.root));
  assert.notEqual(report.testedRevision, report.auditRevision);
  assert.equal(report.both, 24);
  assert.equal(readFileSync(f.log, 'utf8'), f.original);
  assert.equal(readFileSync(f.raw, 'utf8'), f.evidence);
  assert.doesNotMatch(JSON.stringify(report), /ticketId|checkpoint|hypothesis|Unsafe agent output/);
});

test('audit recognizes an ordinary accepted handoff and a separate partial terminal batch', async t => {
  const full = fixture(t);
  const pass = await auditShift(full.id, full.root);
  assert.equal(pass.original, 'smoke-complete');
  assert.equal(pass.diagnosis, 'accepted');
  assert.equal(pass.totals.trials, 36);
  const partial = fixture(t, { partial: true });
  const result = await auditShift(partial.id, partial.root);
  assert.equal(result.full, 3);
  assert.equal(result.partial, 1);
  assert.equal(result.totals.trials, 29);
});

test('audit rejects missing evidence, mismatched totals, truncation and unsafe paths', async t => {
  const f = fixture(t);
  writeFileSync(f.raw, f.serialize(f.privateLines.filter((_, i) => i !== 1)));
  await assert.rejects(auditShift(f.id, f.root), /private batch evidence/);
  writeFileSync(f.raw, f.evidence);
  f.end.totals.passed++;
  const wrong = [...f.publicLines.slice(0, -1), { ...f.publicLines.at(-1), ...f.end }];
  writeFileSync(f.log, f.serialize(wrong));
  await assert.rejects(auditShift(f.id, f.root), /Terminal totals/);
  writeFileSync(f.log, f.original.slice(0, -1));
  await assert.rejects(auditShift(f.id, f.root), /Truncated/);
  writeFileSync(f.log, f.original);
  appendFileSync(f.log, f.original.split('\n')[0] + '\n');
  await assert.rejects(auditShift(f.id, f.root), /event boundary/);
  rmSync(f.raw);
  symlinkSync(f.log, f.raw);
  await assert.rejects(auditShift(f.id, f.root), { code: 'ELOOP' });
});

test('audit rejects a batch sequence gap and does not trust a rehashed false trial verdict', async t => {
  const f = fixture(t);
  const publicLines = f.original.trimEnd().split('\n').map(line => JSON.parse(line));
  const privateLines = f.evidence.trimEnd().split('\n').map(line => JSON.parse(line));
  const row = publicLines.find(line => line.event === 'batch');
  row.batch++;
  writeFileSync(f.log, f.serialize(publicLines));
  await assert.rejects(auditShift(f.id, f.root), /batch event/);
  row.batch--;
  const privateBatch = privateLines.find(line => line.batch === row.batch);
  const item = privateBatch.trials[0];
  item.verdict = item.verdict === 'PASS' ? 'FAIL' : 'PASS';
  const { id, batch, profile, trials } = privateBatch;
  row.evidenceRef = privateBatch.evidenceRef = hash({ id, batch, profile, trials });
  writeFileSync(f.log, f.serialize(publicLines));
  writeFileSync(f.raw, f.serialize(privateLines));
  await assert.rejects(auditShift(f.id, f.root), /Independent verdict disagrees/);
});
