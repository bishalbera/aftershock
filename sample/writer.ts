import { jobKey } from '../src/job-identity.ts';
import type { Failure } from '../src/protocol.ts';

export async function writeTicket(url: string, failure: Failure): Promise<string> {
  // Keep the key stable across deliveries and safe for an HTTP header.
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': encodeURIComponent(jobKey(failure)),
    },
    body: JSON.stringify(failure),
  });
  if (!response.ok) throw new Error('Ticket write failed');
  const { ticketId } = await response.json();
  if (typeof ticketId !== 'string' || !ticketId) throw new Error('Missing ticket ID');
  return ticketId;
}
