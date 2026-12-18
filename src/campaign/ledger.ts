import type { DatabaseSync } from 'node:sqlite';
import type { AgentWorkflowCheckpoint, AgentWorkflowStepResult } from '@future-agi/omega-core';
import type { AgentMetric, Role } from '../omega/models.ts';
import { parsePlan } from '../omega/contracts.ts';
import { validateDiagnosis, type Trial } from '../omega/evidence.ts';
import { hash, Hold, logicalId } from './identity.ts';
import { commit } from './storage.ts';

export type Barrier = (point: string, campaignId: string) => Promise<void>;
export type History = {
  runId: string; previousSteps: AgentWorkflowStepResult[];
  previousCheckpoints: AgentWorkflowCheckpoint[]; checkpoint: AgentWorkflowCheckpoint;
};
export type AgentRecord = { output: string; metric: AgentMetric };
export type Restored = { history?: History; trials: Trial[]; agents: AgentRecord[] };

export class Ledger {
  readonly db: DatabaseSync;
  readonly id: string;
  readonly digest: string;
  readonly prior: Restored;
  private readonly completed = new Map<string, Trial>();
  readonly pause?: Barrier;
  private runId = '';

  constructor(db: DatabaseSync, id: string, digest: string, prior: Restored, pause?: Barrier) {
    this.db = db;
    this.id = id;
    this.digest = digest;
    this.prior = prior;
    for (const trial of prior.trials) this.completed.set(logicalId(id, digest, trial), trial);
    this.pause = pause;
  }

  link(runId: string) {
    if (this.runId === runId) return;
    if (this.runId) throw new Hold('Unexpected Omega run change.');
    const history = this.prior.history;
    commit(this.db, () => {
      this.db.prepare('INSERT INTO runs VALUES(?,?,?,?)').run(runId, new Date().toISOString(),
        history?.runId ?? null, history?.previousCheckpoints.length ?? 0);
      this.db.prepare("UPDATE attempts SET status='interrupted', ended=? WHERE status='running'").run(new Date().toISOString());
    });
    this.runId = runId;
  }

  async checkpoint(cp: AgentWorkflowCheckpoint) {
    const steps = cp.state.steps as unknown as AgentWorkflowStepResult[];
    const payload = JSON.stringify(cp);
    commit(this.db, () => {
      this.db.prepare('INSERT INTO checkpoints(run_id,id,payload,checksum) VALUES(?,?,?,?)')
        .run(this.runId, cp.id, payload, hash(payload));
      const insert = this.db.prepare('INSERT OR IGNORE INTO steps VALUES(?,?)');
      for (const step of steps) {
        if (step.status === 'succeeded') insert.run(step.nodeId, JSON.stringify(step));
      }
    });
    if (cp.phase === 'after_superstep') await this.pause?.(`checkpoint:${steps.at(-1)?.nodeId}`, this.id);
  }

  async experiment(item: Pick<Trial, 'trial' | 'scenario' | 'caseId'>, execute: () => Promise<Trial>) {
    const key = logicalId(this.id, this.digest, item);
    const previous = this.completed.get(key);
    if (previous) return previous; // already authenticated and independently reverified on open
    commit(this.db, () => {
      this.db.prepare(`INSERT INTO attempts(logical_id,case_id,run_id,started,status) VALUES(?,?,?,?,'running')`)
        .run(key, item.caseId, this.runId, new Date().toISOString());
    });
    const result = await execute();
    const payload = JSON.stringify(result);
    commit(this.db, () => {
      const attempt = this.db.prepare(`UPDATE attempts SET status='completed', ended=?
        WHERE logical_id=? AND status='running' RETURNING seq`).get(new Date().toISOString(), key);
      if (!attempt) throw new Hold('Missing execution attempt.');
      this.db.prepare('INSERT INTO experiments VALUES(?,?,?,?,?)')
        .run(key, item.caseId, attempt.seq, payload, hash([key, attempt.seq, payload]));
    });
    this.completed.set(key, result);
    await this.pause?.(`receipt:${item.caseId}`, this.id);
    return result;
  }

  beginAgent(role: Role, billable: boolean) {
    // Reserve before entering the provider. A crash in this gap is ambiguous,
    // so a live reservation without a saved answer is never reclaimed.
    commit(this.db, () => {
      this.db.prepare('INSERT INTO agents(role,run_id,started,requests) VALUES(?,?,?,?)')
        .run(role, this.runId, new Date().toISOString(), billable ? 1 : 0);
    });
  }

  async finishAgent(metric: AgentMetric, output: string) {
    if (metric.role === 'planner') parsePlan(output);
    else validateDiagnosis(output, this.db.prepare('SELECT result FROM experiments ORDER BY attempt').all()
      .map(row => JSON.parse(String(row.result))));
    commit(this.db, () => {
      const updated = this.db.prepare('UPDATE agents SET output=?, metric=? WHERE role=? AND output IS NULL AND requests=?')
        .run(output, JSON.stringify(metric), metric.role, metric.requests);
      if (!updated.changes) throw new Hold('Invalid agent reservation.');
    });
    await this.pause?.(`agent:${metric.role}`, this.id);
  }
}
