import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { campaignPattern, databaseFile, hash, Hold, root } from '../campaign/identity.ts';
import { acquire } from '../campaign/storage.ts';
import type { AgentResult } from '../tirion/adapter.ts';
import { git } from '../tirion/git.ts';
import { privateDirectory } from '../tirion/workspace.ts';
import type { candidate } from './candidate.ts';
import type { Handoff } from './eligibility.ts';

type State = 'ELIGIBLE' | 'WORKSPACE_READY' | 'TIRION_RUNNING' | 'VALIDATING' | 'CANDIDATE_READY' |
  'NO_REPAIR_NEEDED' | 'INTERRUPTED' | 'HOLD';
export type RepairStatus = Handoff & {
  linkedCampaignId?: string; repairId: string; baseCommit?: string; state: State; changedFiles: string[]; failure?: string;
  validation: 'PENDING' | 'HOLD' | 'NOT_REQUIRED' | 'STRUCTURAL_PASS'; candidateAvailable: boolean;
  tirion?: AgentResult; tirionVersion?: string; fixture: boolean; remaining: string;
};
export type RecordRow = RepairStatus & {
  fingerprint?: string; sourceDigest?: string; requestDigest?: string; workspaceDigest?: string;
  attemptNumber: number; workspaceId?: string; startedAt: string; completedAt?: string;
  invocationIntent?: string; processId?: number; processCompletedAt?: string; exitClassification?: string;
  before?: (string | null)[]; after?: string[]; artifacts?: ReturnType<typeof candidate>;
};
export const directory = join(root, 'repairs');
const schema = `CREATE TABLE IF NOT EXISTS repairs (
  id TEXT PRIMARY KEY, mode TEXT NOT NULL, fingerprint TEXT, state TEXT NOT NULL,
  payload TEXT NOT NULL, checksum TEXT NOT NULL, UNIQUE(mode, fingerprint));
CREATE TABLE IF NOT EXISTS campaigns (campaign TEXT PRIMARY KEY, repair TEXT NOT NULL REFERENCES repairs);
CREATE TABLE IF NOT EXISTS transitions (seq INTEGER PRIMARY KEY, repair TEXT NOT NULL REFERENCES repairs,
  state TEXT NOT NULL, recorded TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checkpoints (run TEXT NOT NULL, id TEXT PRIMARY KEY, payload TEXT NOT NULL, checksum TEXT NOT NULL);`;

function open() {
  privateDirectory(root, true);
  if (git(realpathSync('.'), 'check-ignore', '--', '.aftershock/repairs/').trim() !== '.aftershock/repairs/') {
    throw new Hold('Repair storage must be ignored.');
  }
  privateDirectory(directory, true);
  const db = new DatabaseSync(databaseFile(directory, 'repairs.sqlite', true));
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
    db.exec(schema);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function checkpoint(runId: string, cp: AgentWorkflowCheckpoint) {
  const db = open();
  try {
    const payload = JSON.stringify(cp);
    db.prepare('INSERT INTO checkpoints VALUES(?,?,?,?)').run(runId, cp.id, payload, hash(payload));
  } finally {
    db.close();
  }
}

export function newRecord(input: Handoff): RecordRow {
  return { ...input, repairId: randomUUID(), state: 'ELIGIBLE', attemptNumber: 0, changedFiles: [],
    startedAt: new Date().toISOString(), validation: 'PENDING', candidateAvailable: false,
    fixture: input.mode === 'offline', remaining: 'Not verified. Do not execute or publish.' };
}

export function summary(row: RecordRow, linkedCampaignId?: string): RepairStatus {
  const { campaignId, mode, decision, omegaRequests, repairId, baseCommit, state, changedFiles, failure,
    validation, candidateAvailable, tirion, tirionVersion, fixture, remaining } = row;
  return { campaignId, linkedCampaignId: linkedCampaignId === campaignId ? undefined : linkedCampaignId,
    mode, decision, omegaRequests, repairId, baseCommit, state, changedFiles, failure,
    validation, candidateAvailable, tirion, tirionVersion, fixture, remaining };
}

export function read(db: DatabaseSync, id: string): RecordRow {
  if (!campaignPattern.test(id)) throw new Hold('Invalid repair ID.');
  const entry = db.prepare('SELECT * FROM repairs WHERE id=?').get(id);
  if (!entry || hash(entry.payload) !== entry.checksum) throw new Hold('Missing or corrupt repair.');
  const record: RecordRow = JSON.parse(String(entry.payload));
  if (record.repairId !== id || record.mode !== entry.mode || record.state !== entry.state ||
      (record.fingerprint ?? null) !== entry.fingerprint) throw new Hold('Inconsistent repair record.');
  return record;
}

// Only the SQLite owner may transition or reconcile an operation. The journal
// and current state commit together; no transaction spans a provider call.
export function save(db: DatabaseSync, row: RecordRow, state: State, campaign = row.campaignId) {
  row.state = state;
  if (state === 'HOLD' || state === 'CANDIDATE_READY' || state === 'NO_REPAIR_NEEDED') row.completedAt = new Date().toISOString();
  const payload = JSON.stringify(row);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO repairs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      state=excluded.state,payload=excluded.payload,checksum=excluded.checksum`)
      .run(row.repairId, row.mode, row.fingerprint ?? null, state, payload, hash(payload));
    link(db, campaign, row.repairId);
    db.prepare('INSERT INTO transitions(repair,state,recorded,payload) VALUES(?,?,?,?)')
      .run(row.repairId, state, new Date().toISOString(), payload);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function link(db: DatabaseSync, campaign: string, id: string) {
  db.prepare('INSERT INTO campaigns VALUES(?,?) ON CONFLICT(campaign) DO NOTHING').run(campaign, id);
  if (db.prepare('SELECT repair FROM campaigns WHERE campaign=?').get(campaign)?.repair !== id) throw new Hold('Conflicting repair.');
}

export async function exclusive<T>(work: (db: DatabaseSync) => T | Promise<T>) {
  const db = open();
  try {
    const owner = acquire(directory, true);
    try { return await work(db); } finally { owner.close(); }
  } finally { db.close(); }
}
