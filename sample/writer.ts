import type { Failure } from '../src/protocol.ts';

export async function writeTicket(url: string, failure: Failure): Promise<string> {
  // The queue redelivers unacknowledged jobs with a new delivery ID. This
  // baseline protects only repeated HTTP requests within a single delivery.
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': failure.deliveryId,
    },
    body: JSON.stringify(failure),
  });
  if (!response.ok) throw new Error('Ticket write failed');
  const { ticketId } = await response.json();
  if (typeof ticketId !== 'string' || !ticketId) throw new Error('Missing ticket ID');
  return ticketId;
}
