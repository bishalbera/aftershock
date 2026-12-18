import { DatabaseSync } from 'node:sqlite';
import { jobKey } from '../job-identity.ts';
import type { Receipt } from '../protocol.ts';

export type StoredTicket = Receipt & { jobKey: string };

// Reconstruct logical identity from the stored columns, not the writer's
// idempotency key or the inbox's control message. Never create a missing DB.
export function readTickets(path: string): StoredTicket[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT id, repository, build_id, job_id, delivery_id
      FROM tickets ORDER BY rowid`).all();
    return rows.map(({ id, repository, build_id, job_id, delivery_id }) => {
      if (typeof id !== 'string' || !id || typeof delivery_id !== 'string' || !delivery_id ||
          typeof repository !== 'string' || !repository || typeof build_id !== 'string' ||
          !build_id || typeof job_id !== 'string' || !job_id) {
        throw new Error('Incomplete SQLite record');
      }
      return { ticketId: id, deliveryId: delivery_id, jobKey: jobKey({ repository, buildId: build_id, jobId: job_id }) };
    });
  } finally {
    db.close();
  }
}
