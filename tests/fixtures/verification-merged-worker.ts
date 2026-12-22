import type { Failure } from '../../src/protocol.ts';
import { startWorker } from '../../sample/worker.ts';

// Deliberately merges distinct logical jobs. The real inbox and SQLite
// observer, not a fabricated result, expose the false merge.
startWorker(async (url: string, failure: Failure) => {
  const response = await fetch(url, { method: 'POST', body: JSON.stringify(failure),
    headers: { 'content-type': 'application/json', 'idempotency-key': 'fixture-constant' } });
  if (!response.ok) throw new Error('Fixture write failed');
  return (await response.json()).ticketId;
});
