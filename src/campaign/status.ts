import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { mandatory } from '../omega/evidence.ts';
import { campaignDirectory, campaignPattern, checkDirectory, databaseFile, root } from './identity.ts';
import { acquire, BusyCampaign, openStore, verifyManifest } from './storage.ts';
import { metadata } from './restore.ts';

export function snapshot(db: DatabaseSync, id: string) {
  const row = metadata(db, id);
  verifyManifest(db);
  const runs = db.prepare('SELECT run_id FROM runs ORDER BY rowid').all().map(r => String(r.run_id));
  const cases = db.prepare('SELECT case_id, receipt FROM experiments ORDER BY attempt').all();
  const attempts = db.prepare('SELECT case_id, status FROM attempts ORDER BY seq').all();
  const agents = db.prepare('SELECT role,requests,metric FROM agents ORDER BY rowid').all();
  const latest = db.prepare('SELECT id,seq FROM checkpoints ORDER BY seq DESC LIMIT 1').get();
  return {
    campaignId: id, mode: String(row.mode), status: String(row.status), decision: row.decision,
    createdAt: String(row.created), updatedAt: String(row.updated),
    completed: cases.length, remaining: mandatory.length - cases.length,
    latestCheckpoint: latest?.id ?? null, checkpoints: Number(latest?.seq ?? 0),
    runs, recoveries: Math.max(0, runs.length - 1),
    modelRequests: agents.reduce((n, a) => n + Number(a.requests), 0),
    agents: agents.map(a => String(a.role)),
    cases: cases.map(c => String(c.case_id)),
    receipts: cases.map(c => String(c.receipt)),
    attempts: attempts.map(a => String(a.case_id)),
    interrupted: attempts.filter(a => a.status === 'interrupted').map(a => String(a.case_id)),
  };
}
export type Snapshot = ReturnType<typeof snapshot>;

// A SIGKILL during SQLite commit may leave a hot rollback journal. Recover
// it under ownership before attempting an otherwise read-only inspection.
function recoverJournal(id: string) {
  const directory = campaignDirectory(id);
  const path = databaseFile(directory, 'campaign.sqlite');
  if (!existsSync(`${path}-journal`)) return;
  const owner = tryAcquire(directory);
  if (!owner) return;
  try {
    const db = openStore(id, false);
    try {
      db.prepare('SELECT id FROM campaign').get();
    } finally {
      db.close();
    }
  } finally {
    owner.close();
  }
}

function tryAcquire(directory: string) {
  try {
    return acquire(directory, false);
  } catch (error) {
    if (!(error instanceof BusyCampaign)) throw error;
    return undefined;
  }
}

export function inspect(id: string) {
  recoverJournal(id);
  const db = openStore(id, false, true);
  try {
    db.exec('BEGIN');
    const state = snapshot(db, id);
    if (state.status === 'running') {
      const owner = tryAcquire(campaignDirectory(id));
      if (owner) {
        owner.close();
        state.status = 'interrupted';
        if (db.prepare('SELECT 1 FROM agents WHERE requests=1 AND output IS NULL').get()) {
          state.status = 'uncertain';
          state.decision = 'HOLD';
        }
      }
    }
    return state;
  } finally {
    db.close();
  }
}

export function listCampaigns() {
  if (!existsSync(root)) return [];
  checkDirectory(root);
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() &&
    campaignPattern.test(entry.name) && existsSync(join(root, entry.name, 'campaign.sqlite'))).map(entry => entry.name);
}
