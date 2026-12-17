import assert from 'node:assert/strict';
import test from 'node:test';
import { jobKey } from '../src/job-identity.ts';

test('retries share a key, but distinct jobs with the same error do not', () => {
  const job = {
    repository: 'demo/widgets',
    buildId: '812',
    jobId: 'linux-unit',
    deliveryId: 'attempt-1',
    message: 'Unit tests failed',
  };
  const key = jobKey(job);
  const retry = { ...job, deliveryId: 'attempt-2' };
  const revisedMessage = { ...job, message: 'Unit tests failed: timeout' };

  assert.equal(jobKey(retry), key);
  assert.equal(jobKey(revisedMessage), key);
  assert.notEqual(jobKey({ ...job, repository: 'demo/tools' }), key);
  assert.notEqual(jobKey({ ...job, buildId: '813' }), key);
  assert.notEqual(jobKey({ ...job, jobId: 'mac-unit' }), key);
});
