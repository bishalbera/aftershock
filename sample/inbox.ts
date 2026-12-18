import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import type { Failure, InboxMode } from '../src/protocol.ts';
import { notify } from './control.ts';

if (!process.connected || typeof process.send !== 'function') {
  throw new Error('Inbox requires an IPC connection');
}
const requestedMode = process.argv[2];
if (process.argv.length !== 3 ||
    (requestedMode !== 'normal' && requestedMode !== 'hold' && requestedMode !== 'pair')) {
  throw new Error('Expected exactly one inbox mode: normal, hold or pair');
}
let mode: InboxMode = requestedMode;
const db = new DatabaseSync('inbox.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  repository TEXT NOT NULL,
  build_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  message TEXT NOT NULL
)`);
const insert = db.prepare(`INSERT INTO tickets
  (id, idempotency_key, repository, build_id, job_id, delivery_id, message)
  VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING`);
const lookup = db.prepare('SELECT id FROM tickets WHERE idempotency_key = ?');

function commit(job: Failure, key: string | null): string {
  const id = randomUUID();
  // A completed run() commits this single SQLite statement in autocommit mode.
  // NULL keys never conflict; keyed inserts arbitrate atomically in SQLite.
  const result = insert.run(id, key, job.repository, job.buildId, job.jobId,
    job.deliveryId, job.message);
  return result.changes ? id : lookup.get(key)!.id as string;
}

type Request = { job: Failure; key: string | null; response: ServerResponse };
let waiting: Request | undefined;

function deliver({ job, key, response }: Request) {
  const ticketId = commit(job, key);
  if (mode === 'hold') {
    // Do not write even the HTTP headers. Release only after the harness has
    // observed the worker exit. The next delivery may then receive a reply.
    process.once('message', (command) => {
      if (command !== 'release') throw new Error('Expected release command');
      response.destroy();
      mode = 'normal';
      notify({ type: 'released' });
    });
    notify({ type: 'committed', receipt: { deliveryId: job.deliveryId, ticketId } });
    return;
  }
  response.writeHead(201, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ ticketId }));
}

function accept(request: Request) {
  if (mode === 'pair') {
    // Prove both POSTs are in flight before either is committed or answered.
    if (!waiting) {
      waiting = request;
      return;
    }
    notify({ type: 'overlap', deliveries: [waiting.job.deliveryId, request.job.deliveryId] });
    deliver(waiting);
    waiting = undefined;
    mode = 'normal';
  }
  deliver(request);
}

const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/tickets') {
    response.writeHead(404).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const job: Failure = JSON.parse(Buffer.concat(chunks).toString());
  const key = request.headers['idempotency-key'];
  accept({ job, key: typeof key === 'string' ? key : null, response });
});

process.once('disconnect', () => {
  server.close();
  server.closeAllConnections();
  db.close();
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No inbox address');
  notify({ type: 'listening', url: `http://127.0.0.1:${address.port}/tickets` });
});
