import { jobKey } from '../../src/job-identity.ts';
import type { Failure } from '../../src/protocol.ts';

// Handwritten positive control, independent of the offline patch generator.
export async function writeTicket(url: string, failure: Failure): Promise<string> {
  const headers = new Headers({ 'content-type': 'application/json' });
  headers.set('idempotency-key', jobKey(failure));
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(failure) });
  if (!response.ok) throw new Error('Healthy fixture write failed');
  const { ticketId } = await response.json();
  if (typeof ticketId !== 'string' || !ticketId) throw new Error('Missing ticket ID');
  return ticketId;
}
