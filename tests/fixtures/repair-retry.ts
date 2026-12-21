import assert from 'node:assert/strict';
import test from 'node:test';
import { runTrial } from '../../src/harness/index.ts';

// Installed as tests/regression/retry.test.ts only in the healthy fixture.
test('healthy checkout returns the ticket persisted before the worker died', async () => {
  const { evidence, verdict } = await runTrial('lost-ack');
  assert.equal(verdict, 'PASS');
  assert.equal(evidence.stoppedBy, 'SIGKILL');
  assert.equal(evidence.beforeRetry?.length, 1);
  assert.deepEqual(evidence.rows, evidence.beforeRetry);
  assert.equal(evidence.replies[0].ticketId, evidence.beforeRetry![0].ticketId);
});
