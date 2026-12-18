import assert from 'node:assert/strict';
import test from 'node:test';
import { jobKey } from '../src/job-identity.ts';
import { deliveries } from '../src/scenarios.ts';
import { verify, type Evidence } from '../src/verifier/index.ts';

const [a, b] = deliveries('distinct');
const first = { deliveryId: a.deliveryId, ticketId: 'one' };
const retry = { deliveryId: b.deliveryId, ticketId: 'one' };
const stored = { ...first, jobKey: jobKey(a) };
const recovered: Evidence = {
  commit: first, beforeRetry: [stored], stoppedBy: 'SIGKILL', replies: [retry], rows: [stored],
};

test('independent verification accepts a single persisted ID on retries', () => {
  assert.equal(verify('lost-ack', recovered).verdict, 'PASS');
  assert.equal(verify('concurrent', {
    overlap: [a.deliveryId, b.deliveryId], rows: [stored], replies: [first, retry],
  }).verdict, 'PASS');
});

test('unavailable snapshots, interruption proof, commit receipts or replies mean HOLD', () => {
  for (const partial of [
    { rows: undefined }, { commit: undefined }, { beforeRetry: undefined },
    { stoppedBy: undefined }, { replies: [] }, { replies: [first] },
    { rows: [{ ...stored, ticketId: '' }] }, { replies: [{ ...retry, ticketId: '' }] },
  ]) {
    assert.equal(verify('lost-ack', { ...recovered, ...partial }).verdict, 'HOLD');
  }
  assert.equal(verify('concurrent', { rows: [stored], replies: [first, retry] }).verdict, 'HOLD');
  assert.equal(verify('distinct', { rows: [stored], replies: [first] }).verdict, 'HOLD');
});

test('an observed empty database differs from a missing observation', () => {
  const missing = verify('normal', { rows: [], replies: [first] });
  assert.equal(missing.verdict, 'FAIL');
  assert.ok(missing.findings.includes('missing-ticket'));
  const wrong = verify('normal', { rows: [stored], replies: [{ ...first, ticketId: 'other' }] });
  assert.deepEqual(wrong.findings, ['returned-id-mismatch']);
});

test('duplicate rows and a changed retry ID are independent failures', () => {
  const second = { ...stored, deliveryId: retry.deliveryId, ticketId: 'two' };
  const duplicate = verify('lost-ack', { ...recovered, rows: [stored, second] });
  assert.equal(duplicate.verdict, 'FAIL');
  assert.deepEqual(duplicate.findings, ['duplicate-ticket']);

  const replaced = verify('lost-ack', {
    ...recovered, rows: [second], replies: [{ ...retry, ticketId: second.ticketId }],
  });
  assert.equal(replaced.verdict, 'FAIL');
  assert.deepEqual(replaced.findings, ['retry-id-changed']);
});

test('a ticket returned for both distinct jobs is incorrect deduplication', () => {
  const merged = verify('distinct', { rows: [stored], replies: [first, retry] });
  assert.equal(merged.verdict, 'FAIL');
  assert.ok(merged.findings.includes('incorrect-deduplication'));
  assert.ok(merged.findings.includes('missing-ticket'));
});

test('the verifier compares pre-retry rows with the actual commit and job identity', () => {
  const wrong = verify('lost-ack', { ...recovered, commit: { ...first, ticketId: 'other' } });
  assert.deepEqual(wrong.findings, ['commit-mismatch']);
  const early = verify('before-send', { ...recovered, commit: undefined });
  assert.ok(early.findings.includes('write-before-send'));
  const unrelated = verify('normal', { rows: [{ ...stored, jobKey: jobKey(b) }], replies: [first] });
  assert.ok(unrelated.findings.includes('unexpected-job'));
});
