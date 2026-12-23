import assert from 'node:assert/strict';
import test from 'node:test';
import { runTrial } from '../../src/harness/index.ts';

test('retry after a lost acknowledgement returns the committed ticket', async () => {
  const { verdict, evidence } = await runTrial('lost-ack');
  const { commit, beforeRetry, rows, replies } = evidence;
  assert.equal(evidence.stoppedBy, 'SIGKILL');
  assert.equal(beforeRetry?.length, 1);
  const original = beforeRetry[0].ticketId;
  assert.equal(commit?.ticketId, original);
  assert.deepEqual(rows, beforeRetry);
  assert.deepEqual(replies, [{ deliveryId: 'delivery-2', ticketId: original }]);
  assert.equal(verdict, 'PASS');
});

test('overlapping deliveries return the same persisted ticket', async () => {
  const { verdict, evidence } = await runTrial('concurrent');
  const { overlap, rows, replies } = evidence;
  assert.deepEqual(overlap?.toSorted(), ['delivery-1', 'delivery-2']);
  assert.equal(rows?.length, 1);
  const stored = rows[0].ticketId;
  assert.deepEqual(replies.map(reply => reply.ticketId), [stored, stored]);
  assert.equal(verdict, 'PASS');
});
