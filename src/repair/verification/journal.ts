import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { AgentWorkflowCheckpoint, AgentWorkflowStepResult } from '@future-agi/omega-core';
import { databaseFile, hash, Hold } from '../../campaign/identity.ts';
import { acquire } from '../../campaign/storage.ts';
import { newVerification, verificationDirectory, type Verification } from './receipt.ts';

export type Slot = { phase: string; key: string };
export type Pause = (point: string) => Promise<void>;
const schema = `CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, initial TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, prior TEXT, recovery TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS work (seq INTEGER PRIMARY KEY, key TEXT NOT NULL, phase TEXT NOT NULL, run TEXT NOT NULL REFERENCES runs(id),
  status TEXT NOT NULL CHECK(status IN ('running','completed','interrupted')));
CREATE UNIQUE INDEX IF NOT EXISTS complete_once ON work(key) WHERE status='completed';
CREATE TABLE IF NOT EXISTS completions (key TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, attempt INTEGER UNIQUE NOT NULL REFERENCES work,
  payload TEXT NOT NULL, checksum TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checkpoints (seq INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id),
  id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, checksum TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS finished (id INTEGER PRIMARY KEY CHECK(id=1), report TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS integrity (id INTEGER PRIMARY KEY CHECK(id=1), seal TEXT NOT NULL);`;
const tables = ['binding', 'runs', 'work', 'completions', 'checkpoints', 'finished'];
const json = JSON.stringify;

export function withVerificationOwner<T>(id: string, work: (db: DatabaseSync) => Promise<T>) {
  const path = verificationDirectory(id, true);
  return (async () => {
    const owner = acquire(path, true);
    try {
      const db = new DatabaseSync(databaseFile(path, 'verification.sqlite', true));
      try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;');
        db.exec(schema);
        return await work(db);
      } finally { db.close(); }
    } finally { owner.close(); }
  })();
}

export class Journal {
  readonly initial: ReturnType<typeof newVerification>;
  private run = '';
  private readonly slots: Map<string, Slot>;
  private readonly db: DatabaseSync;
  private readonly pause?: Pause;
  constructor(db: DatabaseSync, id: string, identity: string, slots: Slot[], pause?: Pause) {
    this.db = db;
    this.pause = pause;
    this.slots = new Map(slots.map(slot => [slot.phase, slot]));
    const manifest = db.prepare('SELECT seal FROM integrity WHERE id=1').get()?.seal;
    const existing = db.prepare('SELECT * FROM binding WHERE id=1').get();
    if (existing || manifest) {
      if (manifest !== this.seal()) throw new Hold('Verification journal is missing or corrupt.');
      if (existing?.identity !== identity) throw new Hold('Verification identity changed; archived work cannot authorize these bytes.');
      this.initial = JSON.parse(String(existing.initial));
    } else {
      if (tables.some(table => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())) throw new Hold('Missing verification binding.');
      this.initial = newVerification(id);
      this.atomic(() => db.prepare('INSERT INTO binding VALUES(1,?,?)').run(identity, json(this.initial)));
    }
    const invalid = db.prepare(`SELECT 1 FROM work w LEFT JOIN completions c ON c.attempt=w.seq
      WHERE (w.status='completed' AND (c.id IS NULL OR c.key<>w.key)) OR (w.status<>'completed' AND c.id IS NOT NULL)`).get();
    if (invalid || this.workRows().some(row => this.slots.get(String(row.phase))?.key !== row.key)) {
      throw new Hold('Inconsistent verification attempts or phase identities.');
    }
  }

  private seal() { return hash(tables.map(table => this.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())); }
  private atomic<T>(write: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.prepare('INSERT OR REPLACE INTO integrity VALUES(1,?)').run(this.seal());
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private workRows() { return this.db.prepare('SELECT * FROM work ORDER BY seq').all(); }

  read<T>(slot: Slot) {
    const row = this.db.prepare('SELECT * FROM completions WHERE key=?').get(slot.key);
    if (!row) return undefined;
    if (row.checksum !== hash([row.key, row.id, row.attempt, row.payload])) throw new Hold('Corrupt verification completion.');
    return { id: String(row.id), digest: String(row.checksum), data: JSON.parse(String(row.payload)) as T };
  }

  references() {
    return [...this.slots.values()].flatMap(slot => {
      const done = this.read<unknown>(slot);
      return done ? [{ phase: slot.phase, id: done.id, digest: done.digest }] : [];
    });
  }

  recovery() {
    return this.db.prepare('SELECT recovery FROM runs ORDER BY seq').all()
      .map(row => JSON.parse(String(row.recovery)) as NonNullable<Verification['recovery']>[number]);
  }

  link(run: string) {
    if (this.run === run) return;
    if (this.run) throw new Hold('Unexpected verification run change.');
    const last = this.db.prepare('SELECT id FROM runs ORDER BY seq DESC LIMIT 1').get()?.id;
    const recovery = { run, resumedFrom: last, recovered: this.references().map(ref => ref.id),
      interrupted: this.workRows().filter(row => row.status === 'running').map(row => String(row.phase)) };
    this.atomic(() => {
      this.db.prepare('INSERT INTO runs(id,prior,recovery) VALUES(?,?,?)').run(run, last ?? null, json(recovery));
      this.db.exec("UPDATE work SET status='interrupted' WHERE status='running'");
    });
    this.run = run;
  }

  async execute<T>(slot: Slot, operation: () => Promise<T>) {
    const cached = this.read<T>(slot);
    if (cached) return cached;
    if (!this.run) throw new Hold('Missing verification run link.');
    const seq = this.atomic(() => this.db.prepare("INSERT INTO work(key,phase,run,status) VALUES(?,?,?,'running')")
      .run(slot.key, slot.phase, this.run).lastInsertRowid);
    await this.pause?.(`attempt:${slot.phase}`);
    const data = await operation();
    const payload = json(data);
    const id = randomUUID();
    const digest = hash([slot.key, id, Number(seq), payload]);
    this.atomic(() => {
      this.db.prepare("UPDATE work SET status='completed' WHERE seq=? AND status='running'").run(seq);
      this.db.prepare('INSERT INTO completions VALUES(?,?,?,?,?)').run(slot.key, id, seq, payload, digest);
    });
    await this.pause?.(`receipt:${slot.phase}`);
    return { data, id, digest };
  }

  checkpoint(cp: AgentWorkflowCheckpoint) {
    if (!['after_superstep', 'finished'].includes(cp.phase)) return;
    const payload = json(cp);
    this.atomic(() => this.db.prepare('INSERT INTO checkpoints(run,id,payload,checksum) VALUES(?,?,?,?)')
      .run(this.run, cp.id, payload, hash(payload)));
  }

  history(input: { repairId: string; identity: string }, nodes: string[]) {
    const rows = this.db.prepare('SELECT * FROM checkpoints ORDER BY seq').all();
    if (!rows.length) return undefined;
    const previousCheckpoints = rows.map(row => {
      const cp = JSON.parse(String(row.payload)) as AgentWorkflowCheckpoint;
      if (hash(row.payload) !== row.checksum || cp.id !== row.id || !cp.graphFingerprint || !isDeepStrictEqual(cp.state.input, input)) {
        throw new Hold('Verification checkpoint identity changed.');
      }
      const steps = cp.state.steps as unknown as AgentWorkflowStepResult[];
      if (!steps.every((step, i) => step.nodeId === nodes[i] && step.status === 'succeeded' &&
          (!this.slots.has(step.nodeId) || (step.output as { content?: { receiptId?: string } }).content?.receiptId ===
            this.read(this.slots.get(step.nodeId)!)?.id)) || !isDeepStrictEqual(steps.map(step => step.nodeId), cp.completedNodeIds)) {
        throw new Hold('Incomplete verification checkpoint or missing completion.');
      }
      return cp;
    });
    const checkpoint = previousCheckpoints.at(-1)!;
    return { checkpoint, previousCheckpoints, previousSteps: checkpoint.state.steps as unknown as AgentWorkflowStepResult[],
      runId: String(rows.at(-1)!.run) };
  }

  terminal() {
    const stored = this.db.prepare('SELECT report FROM finished WHERE id=1').get();
    return stored && JSON.parse(String(stored.report)) as Verification;
  }

  finish(report: Verification) {
    this.atomic(() => this.db.prepare('INSERT INTO finished VALUES(1,?)').run(json(report)));
  }
}

// A v2 mirror is a pointer to a sealed terminal journal, not authority on its own.
export function checkTerminalMirror(id: string, report: Verification) {
  const path = verificationDirectory(id, false);
  const db = new DatabaseSync(databaseFile(path, 'verification.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000; BEGIN');
    const seal = hash(tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
    const finished = db.prepare('SELECT report FROM finished WHERE id=1').get()?.report;
    if (seal !== db.prepare('SELECT seal FROM integrity WHERE id=1').get()?.seal ||
        !finished || !isDeepStrictEqual(JSON.parse(String(finished)), report)) throw new Hold('Verification journal or terminal receipt changed.');
  } finally { db.close(); }
}
