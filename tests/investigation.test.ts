import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { agent, agentStep, createOmega, defineWorkflow } from '@future-agi/omega-core';
import { parsePlan } from '../src/omega/contracts.ts';
import { aggregate, decide, validateDiagnosis, type Handoff } from '../src/omega/evidence.ts';
import { fixtureDiagnosis, fixturePlan } from '../src/omega/fixtures.ts';
import { createModels, directProvider, type AgentMetric } from '../src/omega/models.ts';
import { investigate, type Report } from '../src/omega/workflow.ts';

const faulty = new URL('./fixtures/faulty-worker.ts', import.meta.url);
const keyed = new URL('./fixtures/keyed-worker.ts', import.meta.url);

test('planner schema accepts every risk order, but no missing, duplicate or unknown cases or commands', () => {
  const entries = fixturePlan.orderedScenarios;
  const reversed = { ...fixturePlan, orderedScenarios: entries.toReversed() };
  assert.deepEqual(parsePlan(JSON.stringify(reversed)), reversed);
  for (const patch of [
    { orderedScenarios: entries.slice(1) },
    { orderedScenarios: [{ ...entries[0], scenario: entries[1].scenario }, ...entries.slice(1)] },
    { orderedScenarios: [{ ...entries[0], scenario: 'other' }, ...entries.slice(1)] },
    { orderedScenarios: [{ ...entries[0], trials: 1 }, ...entries.slice(1)] },
    { command: 'anything' }, { objective: 'run npm test' }, { objective: 'read /tmp/file' },
    { objective: '   ' }, { planId: 'unsafe path' }, { investigationStrategy: 'x'.repeat(451) },
  ]) assert.throws(() => parsePlan(JSON.stringify({ ...fixturePlan, ...patch })));
});

test('two Omega agents exchange a validated plan and real faulty-worker evidence through nine tool steps', async t => {
  const plan = { ...fixturePlan, orderedScenarios: fixturePlan.orderedScenarios.toReversed() };
  let received: Handoff | undefined;
  const result = await investigate({ mode: 'offline', worker: faulty, fixture(role, input) {
    if (role === 'planner') {
      assert.match(input, /catalog/);
      assert.doesNotMatch(input, /faulty|deliveryId|T-101|writer\.ts/);
      return JSON.stringify(plan);
    }
    received = JSON.parse(input) as Handoff;
    return JSON.stringify(fixtureDiagnosis(received));
  } });
  assert.equal(result.decision, 'REPAIR_REQUIRED');
  assert.deepEqual(result.errors, []);
  assert.ok(result.workflowRunId);
  assert.deepEqual(result.agents.map(a => [a.role, a.requests]), [['planner', 0], ['investigator', 0]]);
  assert.deepEqual(result.steps, ['input', 'planner', 'validate_plan',
    ...Array.from({ length: 9 }, (_, i) => `case_${i + 1}`), 'aggregate', 'investigator',
    'validate_investigation', 'decision', 'final']);
  assert.deepEqual(received, { plan, trials: result.trials, summary: result.summary });
  assert.deepEqual(result.trials.map(t => t.caseId), ['normal-1', 'before-send-1', 'distinct-1', 'concurrent-1',
    'lost-ack-1', 'lost-ack-2', 'lost-ack-3', 'lost-ack-4', 'lost-ack-5']);
  assert.deepEqual(result.summary, {
    total: 9, passed: 3, failed: 6, held: 0, duplicateTickets: 6, changedRetryIds: 6,
    missingTickets: 0, incorrectDeduplication: 0, affectedScenarios: ['concurrent', 'lost-ack'],
  });
  const trial = result.trials.at(-1)!;
  assert.equal(trial.evidence.stoppedBy, 'SIGKILL');
  assert.equal(trial.evidence.commit?.ticketId, trial.evidence.rows![0].ticketId);
  assert.notEqual(trial.evidence.commit?.ticketId, trial.evidence.replies[0].ticketId);
  const diagnosis = result.diagnosis!;
  await t.test('relabeling one lost-ack observation as five trials cannot establish reproduction', () => {
    const replayed = result.trials.map(item => item.scenario === 'lost-ack'
      ? { ...item, evidence: structuredClone(trial.evidence) } : item);
    assert.equal(decide(plan, replayed, diagnosis), 'HOLD');
  });

  await t.test('shared original, retry or control IDs invalidate otherwise distinct trials', () => {
    const first = result.trials.find(item => item.scenario === 'lost-ack')!;
    const original = structuredClone(trial);
    const id = first.evidence.commit!.ticketId;
    original.evidence.commit!.ticketId = id;
    original.evidence.beforeRetry![0].ticketId = id;
    original.evidence.rows![0].ticketId = id;
    assert.equal(decide(plan, result.trials.with(-1, original), diagnosis), 'HOLD');
    for (const reused of [first.evidence.replies[0].ticketId, result.trials[0].evidence.rows![0].ticketId]) {
      const retry = structuredClone(trial);
      retry.evidence.replies[0].ticketId = reused;
      retry.evidence.rows![1].ticketId = reused;
      assert.equal(decide(plan, result.trials.with(-1, retry), diagnosis), 'HOLD');
    }
  });

  await t.test('all failures and one available passing control must be cited with matching facts', () => {
    const failures = diagnosis.observedFacts.filter(fact => fact.verdict === 'FAIL');
    const control = diagnosis.observedFacts.find(fact => fact.verdict === 'PASS')!;
    const cite = (facts: typeof failures) => ({
      ...diagnosis, evidenceReferences: facts.map(fact => fact.reference), observedFacts: facts,
    });
    for (const incomplete of [cite(failures), cite([control, ...failures.slice(1)])]) {
      assert.throws(() => validateDiagnosis(JSON.stringify(incomplete), result.trials));
      assert.equal(decide(plan, result.trials, incomplete), 'HOLD');
    }
    const sufficient = validateDiagnosis(JSON.stringify(cite([...failures, control])), result.trials);
    assert.equal(decide(plan, result.trials, sufficient), 'REPAIR_REQUIRED');
    const failedTrials = result.trials.filter(item => item.verdict === 'FAIL');
    assert.deepEqual(validateDiagnosis(JSON.stringify(cite(failures)), failedTrials), cite(failures));
  });

  await t.test('affected scenarios must match the failed scenarios exactly, in any order', () => {
    const validate = (affectedScenarios: typeof diagnosis.affectedScenarios) =>
      validateDiagnosis(JSON.stringify({ ...diagnosis, affectedScenarios }), result.trials);
    const reordered = result.summary.affectedScenarios.toReversed();
    assert.deepEqual(validate(reordered).affectedScenarios, reordered);
    assert.throws(() => validate(['lost-ack']), { message: 'Unsupported scenario claims' });
    assert.throws(() => validate([...reordered, 'normal']), { message: 'Unsupported scenario claims' });
    assert.throws(() => validate([...reordered, 'lost-ack']));
  });

  await t.test('finding order is immaterial but duplicates, omissions and substitutions are invalid', () => {
    const reordered = structuredClone(diagnosis);
    const fact = reordered.observedFacts.find(item => item.reference === trial.caseId)!;
    fact.findings.reverse();
    assert.notDeepEqual(fact.findings, trial.findings);
    const validated = validateDiagnosis(JSON.stringify(reordered), result.trials);
    assert.equal(decide(plan, result.trials, validated), 'REPAIR_REQUIRED');
    const [a, b] = trial.findings;
    for (const invalid of [[a, b, a], [a, a], [b], [a, 'invented'], [a, 'missing-ticket']]) {
      fact.findings = invalid;
      assert.throws(() => validateDiagnosis(JSON.stringify(reordered), result.trials));
    }
  });

  assert.throws(() => validateDiagnosis(JSON.stringify({ ...diagnosis, evidenceReferences: ['invented'] }), result.trials));
  const fabricated = structuredClone(diagnosis);
  fabricated.observedFacts[0].verdict = 'FAIL';
  assert.throws(() => validateDiagnosis(JSON.stringify(fabricated), result.trials));
  assert.throws(() => validateDiagnosis(JSON.stringify({ ...diagnosis, decision: 'HEALTHY' }), result.trials));
  assert.equal(decide(plan, result.trials, { ...diagnosis, confidence: 'low' }), 'HOLD');
  assert.equal(decide(plan, result.trials, { ...diagnosis, recommendedRepair: 'No change' }), 'HOLD');
  assert.equal(decide(plan, result.trials.slice(1), diagnosis), 'HOLD');
  const partial = structuredClone(result.trials);
  delete partial.at(-1)!.evidence.beforeRetry;
  assert.equal(decide(plan, partial, diagnosis), 'HOLD');
  assert.equal(decide(plan, result.trials.with(0, trial), diagnosis), 'HOLD');
  assert.equal(decide(plan, result.trials.with(0, { ...trial, verdict: 'HOLD' }), diagnosis), 'HOLD');
});

test('healthy worker stays HEALTHY even if a model recommends an unnecessary change', async () => {
  const result = await investigate({ mode: 'offline', worker: keyed, fixture(role, input) {
    if (role === 'planner') return JSON.stringify(fixturePlan);
    return JSON.stringify({ ...fixtureDiagnosis(JSON.parse(input)), recommendedRepair: 'Change the key anyway.' });
  } });
  assert.equal(result.summary.passed, 9);
  assert.equal(result.decision, 'HEALTHY');
  const lost = result.trials.filter(t => t.scenario === 'lost-ack');
  assert.equal(new Set(lost.map(t => t.evidence.commit!.ticketId)).size, 5);
  for (const { evidence } of lost) assert.equal(evidence.commit!.ticketId, evidence.replies[0].ticketId);
  const copied = result.trials.map(t => t.scenario === 'lost-ack' ? { ...t, evidence: lost[0].evidence } : t);
  assert.equal(decide(fixturePlan, copied, result.diagnosis!), 'HOLD');
  assert.deepEqual(result.summary.affectedScenarios, []);
  assert.equal(result.agents.length, 2);
});

test('invalid agent output, provider failure and timeouts HOLD without leaking rejected content', async () => {
  for (const fixture of [
    () => 'not json', () => JSON.stringify({ ...fixturePlan, objective: 'Bearer private-marker' }),
    () => { throw new Error('provider error private-marker'); },
  ]) {
    const checkpoints: unknown[] = [];
    const result = await investigate({ mode: 'offline', fixture, recorder: {
      checkpoint: (_, cp) => checkpoints.push(cp), completed: () => assert.fail('No trials allowed'),
    } });
    assert.equal(result.decision, 'HOLD');
    assert.equal(result.trials.length, 0);
    assert.equal(result.agents.length, 1);
    assert.ok(result.errors.length);
    assert.doesNotMatch(JSON.stringify({ result, checkpoints }), /private-marker|not json/);
  }
  const timeout = await investigate({ mode: 'offline', deadlineMs: 0 });
  assert.equal(timeout.decision, 'HOLD');
  assert.ok(timeout.errors.length);
});

test('the direct SDK adapter uses one HTTP attempt, reports real usage fields and masks credentials offline', async () => {
  const env = { OMEGA_MODEL: 'anthropic:fixture', ANTHROPIC_API_KEY: 'offline-marker' };
  const request = {
    agent: agent({ name: 'Test', instructions: 'Fixture', model: env.OMEGA_MODEL, tools: [] }).spec,
    messages: [{ role: 'user' as const, content: 'Synthetic input' }], tools: [], modalities: ['text' as const],
  };
  const signal = AbortSignal.timeout(5000);
  assert.throws(() => directProvider({}, signal, async () => assert.fail('No credentials')));
  const metric: AgentMetric = { role: 'planner', requests: 0, durationMs: 0 };
  const adapter = directProvider(env, signal, async (_, init) => {
    assert.equal(init?.redirect, 'error');
    assert.doesNotMatch(String(init?.body), /offline-marker/);
    return Response.json({ content: [{ type: 'text', text: 'offline-marker' }],
      stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
  });
  const response = await adapter.generate(request, metric);
  assert.equal(response.content, '[redacted]');
  assert.equal(response.usage?.inputTokens, 10);
  assert.equal(response.usage?.outputTokens, 5);
  assert.equal(metric.requests, 1);
  const rejected = directProvider(env, signal, async () => new Response('sensitive-error-body', { status: 429 }));
  await assert.rejects(rejected.generate(request, metric), /Model request failed/);
  assert.equal(metric.requests, 2);
  assert.match(rejected.failure!, /quota/);
});

test('the model budget refuses a third Omega step before dispatch', async () => {
  const handoff = { summary: aggregate([]), plan: fixturePlan, trials: [] };
  const models = createModels({ mode: 'offline', fixture: role => JSON.stringify(role === 'planner' ? fixturePlan : {
    ...fixtureDiagnosis(handoff), evidenceReferences: ['normal-1'],
    observedFacts: [{ reference: 'normal-1', verdict: 'PASS', findings: [] }],
  }) }, AbortSignal.timeout(5000));
  const app = createOmega({ providers: [models.provider], autoTracing: false, modelRetry: false });
  const make = (id: string) => agent({ id, name: id, instructions: 'Fixture only', tools: [], model: models.provider.id });
  const workflow = defineWorkflow({ name: 'Budget check', steps: [
    agentStep('first', make('planner')), agentStep('second', make('investigator')),
    agentStep('extra', make('planner')),
  ] });
  const run = await app.runWorkflow(workflow, 'fixture');
  assert.equal(run.status, 'failed');
  assert.equal(run.steps.at(-1)?.nodeId, 'extra');
  assert.deepEqual(models.metrics.map(m => m.role), ['planner', 'investigator']);
});

test('failure-only citations stop the offline workflow when controls passed', async () => {
  const result = await investigate({ mode: 'offline', worker: faulty, fixture(role, input) {
    if (role === 'planner') return JSON.stringify(fixturePlan);
    const diagnosis = fixtureDiagnosis(JSON.parse(input));
    diagnosis.observedFacts = diagnosis.observedFacts.filter(fact => fact.verdict === 'FAIL');
    diagnosis.evidenceReferences = diagnosis.observedFacts.map(fact => fact.reference);
    return JSON.stringify(diagnosis);
  } });
  assert.equal(result.summary.passed, 3);
  assert.equal(result.summary.failed, 6);
  assert.equal(result.decision, 'HOLD');
  assert.equal(result.diagnosis, undefined);
  assert.equal(result.steps.at(-1), 'investigator');
});

test('fabricated citations in an otherwise valid investigation stop the real workflow', async () => {
  const result = await investigate({ mode: 'offline', worker: faulty, fixture(role, input) {
    if (role === 'planner') return JSON.stringify(fixturePlan);
    const diagnosis = fixtureDiagnosis(JSON.parse(input));
    diagnosis.evidenceReferences[0] = 'lost-ack-100';
    diagnosis.observedFacts[0].reference = 'lost-ack-100';
    return JSON.stringify(diagnosis);
  } });
  assert.equal(result.decision, 'HOLD');
  assert.equal(result.steps.at(-1), 'investigator');
  assert.equal(result.trials.length, 9);
  assert.equal(result.diagnosis, undefined);
  assert.ok(result.errors.length);
});

test('offline export contains only the report, leaving checkpoints and receipts private', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'aftershock-export-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../scripts/investigate.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, 'offline', '--export'], {
    cwd, env: { PRIVATE_VALUE: 'private-marker' }, timeout: 45_000,
  });
  assert.match(stdout, /OFFLINE .*deterministic agent fixtures/);
  const [id] = readdirSync(join(cwd, '.aftershock'));
  const directory = join(cwd, '.aftershock', id);
  const files = readdirSync(directory);
  assert.equal(files.filter(name => name.startsWith('case-')).length, 9);
  const checkpoints = files.filter(name => name.startsWith('checkpoint-'));
  assert.ok(checkpoints.length >= 9);
  const exported = join(cwd, 'runs', 'investigations');
  assert.deepEqual(readdirSync(exported), [`${id}.json`]);
  const json = readFileSync(join(exported, `${id}.json`), 'utf8');
  assert.equal(json, readFileSync(join(directory, 'report.json'), 'utf8'));
  assert.doesNotMatch(json + stdout, /private-marker|checkpoint|\.sqlite|127\.0\.0\.1|traceId|\.env/);
  const report: Report = JSON.parse(json);
  assert.equal(report.mode, 'offline');
  assert.equal(report.campaignId, id);
  assert.equal(report.summary.total, 9);
  assert.ok(report.workflowRunId);
  const checkpoint = JSON.parse(readFileSync(join(directory, checkpoints[0]), 'utf8'));
  assert.equal(checkpoint.runId, report.workflowRunId);
  assert.ok(checkpoint.checkpoint.state);
});
