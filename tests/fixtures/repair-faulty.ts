import type { Failure } from '../../src/protocol.ts';

// Deliberate defect for repair integration only: a retry changes deliveryId.
export async function writeTicket(url: string, failure: Failure): Promise<string> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': failure.deliveryId },
    body: JSON.stringify(failure),
  });
  if (!response.ok) throw new Error('Faulty fixture write failed');
  const { ticketId } = await response.json();
  if (typeof ticketId !== 'string' || !ticketId) throw new Error('Missing ticket ID');
  return ticketId;
}
