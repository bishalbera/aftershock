import { startWorker } from '../../sample/worker.ts';
import { jobKey } from '../../src/job-identity.ts';

// Positive control: retries of one job use the same key across processes.
startWorker(async (url, failure) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': jobKey(failure) },
    body: JSON.stringify(failure),
  });
  if (!response.ok) throw new Error('Keyed fixture request failed');
  return (await response.json()).ticketId;
});
