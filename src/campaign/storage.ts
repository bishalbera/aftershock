import { DatabaseSync } from 'node:sqlite';
import { campaignDirectory, databaseFile, hash, Hold } from './identity.ts';

const schema = `
  CREATE TABLE campaign (
    id TEXT PRIMARY KEY, version TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('offline','live')),
    revision TEXT NOT NULL, digest TEXT NOT NULL, input TEXT NOT NULL, model TEXT NOT NULL,
    status TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, decision TEXT, report TEXT
  );
  CREATE TABLE runs (
    run_id TEXT PRIMARY KEY, started TEXT NOT NULL, resumed_from TEXT, boundary INTEGER NOT NULL
  );
  CREATE TABLE checkpoints (
    seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs, id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL, checksum TEXT NOT NULL
  );
  CREATE TABLE steps (node TEXT PRIMARY KEY, result TEXT NOT NULL);
  CREATE TABLE attempts (
    seq INTEGER PRIMARY KEY, logical_id TEXT NOT NULL, case_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs,
    started TEXT NOT NULL, status TEXT NOT NULL, ended TEXT
  );
  CREATE UNIQUE INDEX completed_once ON attempts(logical_id) WHERE status='completed';
  CREATE TABLE experiments (
    logical_id TEXT PRIMARY KEY, case_id TEXT NOT NULL UNIQUE, attempt INTEGER NOT NULL UNIQUE REFERENCES attempts,
    result TEXT NOT NULL, receipt TEXT NOT NULL
  );
  CREATE TABLE agents (
    role TEXT PRIMARY KEY CHECK(role IN ('planner','investigator')), run_id TEXT NOT NULL REFERENCES runs,
    started TEXT NOT NULL, requests INTEGER NOT NULL CHECK(requests IN (0,1)), output TEXT, metric TEXT
  );
  CREATE TABLE integrity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), digest TEXT NOT NULL);
`;

// The owner connection never writes campaign data. Its SQLite writer lock is
// released by the OS on SIGKILL, without PID guessing or time-based leases.
export class BusyCampaign extends Hold {}

export function acquire(directory: string, create: boolean) {
  const owner = new DatabaseSync(databaseFile(directory, 'owner.sqlite', create));
  try {
    owner.exec('BEGIN IMMEDIATE');
    return owner;
  } catch {
    owner.close();
    throw new BusyCampaign('Campaign already owned by another coordinator. Wait for it to exit.');
  }
}

export function openStore(id: string, create: boolean, readOnly = false) {
  const directory = campaignDirectory(id, create);
  const path = databaseFile(directory, 'campaign.sqlite', create);
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=2000');
    if (!readOnly) db.exec('PRAGMA synchronous=FULL');
    if (create) db.exec(schema);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// A bounded serial graph permits a small manifest of every durable row. Hash
// large checkpoints separately so a missing tail cannot silently roll us back.
function manifest(db: DatabaseSync) {
  return hash([
    db.prepare('SELECT * FROM campaign').all(),
    db.prepare('SELECT * FROM runs ORDER BY rowid').all(),
    db.prepare('SELECT seq,run_id,id,checksum FROM checkpoints ORDER BY seq').all(),
    db.prepare('SELECT * FROM steps ORDER BY rowid').all(),
    db.prepare('SELECT * FROM attempts ORDER BY seq').all(),
    db.prepare('SELECT * FROM experiments ORDER BY attempt').all(),
    db.prepare('SELECT * FROM agents ORDER BY rowid').all(),
  ]);
}

export function verifyManifest(db: DatabaseSync) {
  if (db.prepare('SELECT digest FROM integrity').get()?.digest !== manifest(db)) {
    throw new Hold('Missing or altered campaign records. Restore the intact campaign before resuming.');
  }
}

export function commit(db: DatabaseSync, write: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try {
    write();
    db.prepare('UPDATE campaign SET updated=?').run(new Date().toISOString());
    db.prepare('INSERT OR REPLACE INTO integrity VALUES(1, ?)').run(manifest(db));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
