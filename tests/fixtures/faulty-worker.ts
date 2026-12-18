import { startWorker } from '../../sample/worker.ts';

// Negative control: every delivery is an unkeyed create, even on retry.
startWorker(async (url, failure) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(failure),
  });
  if (!response.ok) throw new Error('Unkeyed fixture request failed');
  return (await response.json()).ticketId;
});
