import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';
import { investigate } from '../omega/workflow.ts';
import { probeConfig } from '../omega/probe.ts';
import { finishCampaign } from '../omega/reports.ts';
import { campaignDirectory, hash, Hold, input, sourceIdentity, workflowVersion } from './identity.ts';
import { Ledger, type Barrier } from './ledger.ts';
import { restore } from './restore.ts';
import { acquire, commit, openStore } from './storage.ts';
import { inspect, snapshot } from './status.ts';

export type CampaignOptions = {
  id?: string; mode?: 'offline' | 'live'; exportReport?: boolean;
  pause?: Barrier; worker?: 'keyed' | 'faulty';
};

function configuration(mode: string, fixture?: CampaignOptions['worker']) {
  if (mode === 'offline') {
    const worker = fixture && new URL(`../../tests/fixtures/${fixture}-worker.ts`, import.meta.url);
    return { mode, worker, model: fixture ?? 'offline' } as const;
  }
  if (mode !== 'live' || fixture) throw new Hold('Incompatible campaign mode.');
  try {
    loadEnvFile('.env');
  } catch {
    throw new Hold('Check the local provider configuration before running live.');
  }
  const config = probeConfig(process.env);
  if (!config.apiKey) throw new Hold('Check the configured provider and credential.');
  return { mode, env: process.env, model: hash(config.spec) } as const;
}

export async function coordinate(options: CampaignOptions) {
  const create = options.id === undefined;
  const id = options.id ?? randomUUID();
  const before = create ? undefined : inspect(id);
  if (before?.status === 'uncertain') throw new Hold('Unknown model request completion. Reconcile provider usage; no retry was made.');
  if (before && before.status !== 'interrupted') {
    throw new Hold(before.status === 'running' ? 'Campaign already owned by another coordinator.' : 'Campaign is terminal and read-only.');
  }
  const mode = options.mode ?? before?.mode;
  if (!mode || (before && before.mode !== mode)) throw new Hold('Incompatible campaign mode.');
  const config = configuration(mode, options.worker);
  const db = openStore(id, create);
  const directory = campaignDirectory(id);
  try {
    const owner = acquire(directory, create);
    try {
      const { revision, digest } = sourceIdentity();
      if (create) {
        const now = new Date().toISOString();
        commit(db, () => {
          db.prepare(`INSERT INTO campaign VALUES(?,?,?,?,?,?,?,'running',?,?,NULL,NULL)`)
            .run(id, workflowVersion, mode, revision, digest, JSON.stringify(input), config.model, now, now);
        });
      }
      const prior = create ? { trials: [], agents: [] } : restore(db, id, mode, config.model);
      if (!create && mode === 'offline') {
        commit(db, () => db.exec('DELETE FROM agents WHERE requests=0 AND output IS NULL'));
      }
      const scratch = join(directory, 'scratch');
      if (!create) rmSync(scratch, { force: true, recursive: true });
      mkdirSync(scratch, { mode: 0o700 });
      const ledger = new Ledger(db, id, digest, prior, options.pause);
      const report = await investigate({ ...config, campaignId: id, ledger });
      const state = snapshot(db, id);
      report.workflowRunIds = state.runs;
      report.startedAt = state.createdAt;
      report.durationMs = Date.parse(report.completedAt) - Date.parse(state.createdAt);
      const current = sourceIdentity();
      if (revision !== current.revision || digest !== current.digest) {
        report.errors.push('Source changed during investigation. Start a new campaign.');
        report.decision = 'HOLD';
      }
      commit(db, () => {
        db.prepare('UPDATE campaign SET status=?,decision=?,report=?')
          .run(report.decision === 'HOLD' ? 'held' : 'completed', report.decision, JSON.stringify(report));
      });
      rmSync(scratch, { force: true, recursive: true });
      const path = finishCampaign(directory, report, db, options.exportReport ?? false);
      return { report, path };
    } finally {
      owner.close();
    }
  } finally {
    db.close();
  }
}
