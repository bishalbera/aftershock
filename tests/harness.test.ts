import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runTrial } from '../src/harness/index.ts';
import { withSandbox } from '../src/harness/processes.ts';
import { reproduce } from '../src/reproduce.ts';
import { deliveries, scenarios } from '../src/scenarios.ts';
import { readTickets } from '../src/verifier/observe.ts';
import type { Result } from '../src/verifier/index.ts';

const faultyWorker = new URL('./fixtures/faulty-worker.ts', import.meta.url);
const keyedWorker = new URL('./fixtures/keyed-worker.ts', import.meta.url);

test('the faulty fixture duplicates a committed ticket in five isolated lost-ack trials', async () => {
  const uniqueIds = new Set<string>();
  for (let trial = 0; trial < 5; trial++) {
    const { verdict, findings, evidence } = await runTrial('lost-ack', undefined, faultyWorker);
    assert.equal(verdict, 'FAIL');
    assert.deepEqual(findings, ['duplicate-ticket', 'retry-id-changed']);
    assert.equal(evidence.stoppedBy, 'SIGKILL');
    assert.equal(evidence.beforeRetry?.length, 1);
    assert.equal(evidence.rows?.length, 2);
    const [first, retry] = evidence.rows!;
    assert.deepEqual(evidence.beforeRetry, [first]);
    assert.equal(first.ticketId, evidence.commit?.ticketId);
    assert.equal(first.jobKey, retry.jobKey);
    assert.notEqual(first.ticketId, retry.ticketId);
    assert.deepEqual(evidence.replies, [{ deliveryId: 'delivery-2', ticketId: retry.ticketId }]);
    uniqueIds.add(first.ticketId);
    uniqueIds.add(retry.ticketId);
  }
  assert.equal(uniqueIds.size, 10);
});

test('the keyed fixture passes all scenarios with one persisted ID per job', async () => {
  for (const scenario of scenarios) {
    const result = await runTrial(scenario, undefined, keyedWorker);
    const { verdict, evidence, findings } = result;
    assert.equal(verdict, 'PASS', scenario);
    if (scenario === 'lost-ack' || scenario === 'concurrent') assertObservedRetry(result);
    assert.deepEqual(findings, []);
    assert.equal(evidence.rows?.length, scenario === 'distinct' ? 2 : 1);
    if (scenario === 'lost-ack') {
      assert.equal(evidence.stoppedBy, 'SIGKILL');
      assert.deepEqual(evidence.beforeRetry, evidence.rows);
      assert.equal(evidence.commit?.ticketId, evidence.rows![0].ticketId);
      assert.equal(evidence.replies[0].ticketId, evidence.commit?.ticketId);
    }
    if (scenario === 'concurrent') {
      assert.deepEqual(evidence.overlap?.toSorted(), ['delivery-1', 'delivery-2']);
      assert.deepEqual(evidence.replies.map(reply => reply.ticketId), Array(2).fill(evidence.rows![0].ticketId));
    }
  }
});

// Check the sample's observed outcome independently of which writer revision
// is installed. Only the fixtures prescribe whether a retry creates a new ID.
function assertObservedRetry({ scenario, verdict, findings, evidence }: Result) {
  const { rows, replies, commit, beforeRetry } = evidence;
  assert.ok(rows?.length);
  assert.equal(new Set(rows.map(row => row.jobKey)).size, 1);
  if (scenario === 'lost-ack') {
    assert.equal(evidence.stoppedBy, 'SIGKILL');
    assert.deepEqual(beforeRetry, [rows[0]]);
    assert.equal(commit?.ticketId, rows[0].ticketId);
    assert.deepEqual(replies.map(reply => reply.deliveryId), ['delivery-2']);
  } else {
    assert.deepEqual(evidence.overlap?.toSorted(), ['delivery-1', 'delivery-2']);
    assert.deepEqual(replies.map(reply => reply.deliveryId), ['delivery-1', 'delivery-2']);
  }
  const ids = new Set(replies.map(reply => reply.ticketId));
  if (commit) ids.add(commit.ticketId);
  assert.equal(rows.length, ids.size);
  assert.deepEqual(new Set(rows.map(row => row.ticketId)), ids);
  assert.equal(verdict, ids.size === 1 ? 'PASS' : 'FAIL');
  assert.deepEqual(findings, ids.size === 1 ? [] : ['duplicate-ticket', 'retry-id-changed']);
}

test('sample reports match observed IDs in all five scenarios and five consecutive lost-ack trials', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'aftershock-report-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const results = await reproduce(directory);
  assert.deepEqual(results.map(result => result.scenario), [
    'normal', 'before-send', ...Array(5).fill('lost-ack'), 'concurrent', 'distinct',
  ]);
  const lost = results.filter(result => result.scenario === 'lost-ack');
  assert.equal(new Set(lost.map(result => result.evidence.commit?.ticketId)).size, 5);
  for (const result of results) {
    if (result.scenario === 'lost-ack' || result.scenario === 'concurrent') assertObservedRetry(result);
    else assert.equal(result.verdict, 'PASS', result.scenario);
  }
  for (const scenario of scenarios) {
    const json = readFileSync(join(directory, `${scenario}.json`), 'utf8');
    assert.doesNotMatch(json, /127\.0\.0\.1|\.sqlite|Unit tests failed|process\.env/);
    const report = JSON.parse(json);
    assert.equal(report.scenario, scenario);
    const observed = results.filter(result => result.scenario === scenario);
    assert.deepEqual(report.trials, observed.map(({ verdict, findings, evidence }, index) => ({
      trial: index + 1, verdict, findings, evidence,
    })));
  }
});

test('ordinary delivery and pre-send interruption create exactly one ticket', async () => {
  const normal = await runTrial('normal');
  assert.equal(normal.verdict, 'PASS');
  assert.equal(normal.evidence.rows?.[0].ticketId, normal.evidence.replies[0].ticketId);
  const interrupted = await runTrial('before-send');
  assert.equal(interrupted.verdict, 'PASS');
  assert.equal(interrupted.evidence.stoppedBy, 'SIGKILL');
  assert.deepEqual(interrupted.evidence.beforeRetry, []);
  assert.equal(interrupted.evidence.rows?.length, 1);
  assert.equal(interrupted.evidence.rows?.[0].deliveryId, 'delivery-2');
});

test('two overlapping deliveries expose the faulty fixture duplicate', async () => {
  const { verdict, findings, evidence } = await runTrial('concurrent', undefined, faultyWorker);
  assert.equal(verdict, 'FAIL');
  assert.deepEqual(findings, ['duplicate-ticket', 'retry-id-changed']);
  assert.deepEqual(evidence.overlap?.toSorted(), ['delivery-1', 'delivery-2']);
  assert.equal(evidence.rows?.length, 2);
  assert.equal(new Set(evidence.replies.map(item => item.ticketId)).size, 2);
});

test('equal messages on different builds get separate tickets', async () => {
  const [a, b] = deliveries('distinct');
  assert.equal(a.message, b.message);
  assert.notEqual(a.buildId, b.buildId);
  const { verdict, evidence } = await runTrial('distinct');
  assert.equal(verdict, 'PASS');
  assert.equal(new Set(evidence.rows?.map(row => row.jobKey)).size, 2);
  assert.equal(new Set(evidence.replies.map(item => item.ticketId)).size, 2);
});

test('the inbox reuses a keyed ID under contention and accepts unkeyed requests', async () => {
  let path = '';
  await withSandbox('normal', async ({ url, database }) => {
    path = database;
    const body = JSON.stringify(deliveries('normal')[0]);
    async function post(key?: string) {
      const headers = new Headers({ 'content-type': 'application/json' });
      if (key) headers.set('idempotency-key', key);
      const response = await fetch(url, { method: 'POST', headers, body });
      assert.ok(response.ok);
      return (await response.json()).ticketId;
    }
    const [one, two] = await Promise.all([post('stable'), post('stable')]);
    assert.equal(one, two);
    assert.equal(readTickets(database)[0].ticketId, one);
    assert.notEqual(await post(), await post());
    assert.equal(readTickets(database).length, 3);
  });
  assert.ok(!existsSync(path));
});

test('an expired trial is HOLD; cleanup also runs after observation errors', async () => {
  const result = await runTrial('normal', 0);
  assert.equal(result.verdict, 'HOLD');
  assert.deepEqual(result.findings, ['timeout']);
  let path = '';
  await assert.rejects(withSandbox('normal', async ({ database }) => {
    path = database;
    assert.ok(existsSync(path));
    throw new Error('observer unavailable');
  }), /observer unavailable/);
  assert.ok(!existsSync(path));
});
