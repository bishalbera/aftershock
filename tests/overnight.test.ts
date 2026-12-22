import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { requestBudget } from '../src/overnight/agents.ts';
import { morningReport } from '../src/overnight/log.ts';
import { overnight, plannedWork } from '../src/overnight/shift.ts';
import { revision } from '../src/tirion/git.ts';

test('OFFLINE SMOKE: two real batches, stale gates, cancellation and a morning report', { timeout: 30_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'aftershock-overnight-smoke-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = new AbortController();
  const run = await overnight({ mode: 'smoke', smokeRoot: root, signal: stop.signal, onBatch(batch) { if (batch === 2) stop.abort(); } });
  assert.equal(run.state, 'cancelled');
  assert.equal(run.completedBatches, 2);
  assert.equal(run.totals.trials, 18);
  assert.equal(run.requestsReserved, 0);
  assert.equal(run.requestsSent, 0);
  assert.ok(run.measurementMs > 0 && run.estimate?.bytesPerBatch && run.estimate.trialsPerSecond > 0);
  const publicLog = readFileSync(run.path, 'utf8');
  const lines = publicLog.trimEnd().split('\n').map(line => JSON.parse(line));
  const gates = lines.filter(line => line.event === 'quality');
  const handoffs = lines.filter(line => line.event === 'handoff');
  const batches = lines.filter(line => line.event === 'batch');
  assert.ok(lines.every(line => line.shiftId === run.id && line.revision === revision(process.cwd()) && line.mode === 'smoke'));
  assert.deepEqual(gates.map(line => line.phase), ['startup', 'closeout']);
  assert.ok(gates.every(line => line.matchesShift && line.source === 'offline-fixture' && line.result.verdict === 'HOLD' &&
    line.result.analyzedSha !== line.result.expectedSha && line.result.candidateGate === 'UNSCANNED'));
  assert.deepEqual(handoffs.map(line => [line.phase, line.status, line.metric.requests]), [['plan', 'completed', 0], ['final', 'completed', 0]]);
  assert.deepEqual(batches.map(line => [line.profile.ordering, line.profile.workers, line.totals.trials]), [['planner', 1, 9], ['rotated', 3, 9]]);
  assert.equal(lines.at(-1).state, 'cancelled');
  assert.doesNotMatch(publicLog, /ticketId|beforeRetry|prompt|rootCauseHypothesis|\/Users\//);
  const raw = readFileSync(join(root, '.aftershock', 'overnight', run.id, 'evidence.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const receipts = raw.filter(line => line.trials).flatMap(batch => batch.trials);
  assert.equal(receipts.length, batches.reduce((n, batch) => n + batch.totals.trials, 0));
  assert.ok(raw.some(line => line.checkpoint));
  assert.notEqual(batches[0].evidenceRef, batches[1].evidenceRef);
  const markdown = readFileSync(run.summary, 'utf8');
  assert.equal(await morningReport(run.path), markdown);
  assert.match(markdown, /offline smoke — not qualification/);
  assert.match(markdown, /18 repeated trials in 2 batches across 10 distinct conditions/);
  assert.match(markdown, /Check connectivity and the scan/);
  assert.match(markdown, /Unpublished candidate: UNSCANNED/);
  assert.match(markdown, /cancelled/);
});

test('overnight preflight declares the full model ceiling, reserved final handoff and 6.5-hour target', () => {
  assert.throws(() => plannedWork(1), /ceiling/);
  assert.throws(() => plannedWork(13), /ceiling/);
  const plan = plannedWork(2);
  assert.equal(plan.requestCeiling, 2);
  assert.equal(plan.durationHours, 6.5);
  assert.equal(plan.trialSlotsPerBatch, 9);
  assert.match(plan.requests, /reserved final/);
  assert.equal(plan.candidateGate, 'UNSCANNED');
});

test('shift budget refuses interim calls that would consume the final reservation', () => {
  const journal: string[] = [];
  const budget = requestBudget(3, (phase, used) => journal.push(`${phase}:${used}`));
  budget.reserve('plan');
  assert.equal(budget.canReview, true);
  budget.reserve('interim');
  assert.equal(budget.canReview, false);
  assert.throws(() => budget.reserve('interim'), /budget exhausted/);
  budget.reserve('final');
  assert.throws(() => budget.reserve('final'), /budget exhausted/);
  assert.deepEqual(journal, ['plan:1', 'interim:2', 'final:3']);
  assert.equal(budget.used, 3);
});
