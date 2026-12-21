import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Hold, sourceIdentity } from '../campaign/identity.ts';
import { liveRunner, repairSession, version } from '../tirion/adapter.ts';
import { policies } from '../tirion/changes.ts';
import { digest } from '../tirion/git.ts';
import { runBounded, type Runner } from '../tirion/process.ts';
import { createWorkspace, inspectWorkspace } from '../tirion/workspace.ts';
import { inspectPatch, preserve, readArtifact } from './candidate.ts';
import { eligibility, type Eligible, type Handoff } from './eligibility.ts';
import { exclusive, link, newRecord, read, save, summary, type RecordRow } from './ledger.ts';
import { hold, reconcileAndRecord } from './recovery.ts';
import { repairPrompt, requestFor } from './request.ts';

export type RepairOptions = { signal?: AbortSignal; requests?: number } & (
  { mode: 'offline'; fixture?: Runner; worker?: 'keyed' | 'faulty' } | { mode: 'live' }
);

function runner(options: RepairOptions): Runner {
  if (options.mode === 'live') return liveRunner();
  const fixture = fileURLToPath(new URL('../../tests/fixtures/repair.ts', import.meta.url));
  return options.fixture ?? ((args, invocation) => runBounded(process.execPath, [fixture, ...args], invocation));
}

async function attempt(db: DatabaseSync, row: RecordRow, data: Eligible, options: RepairOptions, signal?: AbortSignal) {
  const request = requestFor(data, row.repairId);
  const payload = JSON.stringify(request, null, 2) + '\n';
  const prompt = repairPrompt(request);
  const requests = options.requests ?? 12;
  if (!Number.isSafeInteger(requests) || requests < 1 || requests > 12) return hold(db, row, 'invalid-limit');
  row.fingerprint = data.fingerprint;
  row.sourceDigest = data.sourceDigest;
  row.attemptNumber = request.attemptNumber;
  row.workspaceId = row.repairId;
  row.requestDigest = digest(payload);
  save(db, row, 'ELIGIBLE');
  const space = createWorkspace(process.cwd(), row.repairId);
  if (space.initial.base !== data.baseCommit || space.initial.files[policies.repair[1]]) return hold(db, row, 'wrong-base');
  row.workspaceDigest = digest(readArtifact(space.directory, 'workspace.json', 4_000_000));
  row.before = policies.repair.map(path => space.initial.files[path]?.split(':')[1] ?? null);
  preserve(space.directory, 'request.json', payload);
  save(db, row, 'WORKSPACE_READY');
  const run = runner(options);
  signal?.throwIfAborted();
  row.tirionVersion = options.mode === 'offline' ? 'offline-fixture' : await version(run, space.tree, signal);
  if (!row.tirionVersion) return hold(db, row, 'version');
  if (!inspectWorkspace(space, 'read').valid || eligibility(row)?.fingerprint !== data.fingerprint) {
    return hold(db, row, 'preflight-changed');
  }
  if (!space.initial.files['tests/regression']) mkdirSync(join(space.tree, 'tests/regression'), { mode: 0o700 });
  signal?.throwIfAborted();
  row.invocationIntent = new Date().toISOString();
  save(db, row, 'TIRION_RUNNING');
  row.tirion = await repairSession(run, space.tree, prompt, requests, pid => {
    row.processId = pid;
    save(db, row, 'TIRION_RUNNING');
  }, signal);
  row.processCompletedAt = new Date().toISOString();
  row.exitClassification = row.tirion.failure ?? 'success';
  const patch = inspectPatch(space);
  row.changedFiles = patch.changedFiles;
  row.after = patch.after;
  if (row.tirion.failure || signal?.aborted || !patch.complete) {
    return hold(db, row, row.tirion.failure ?? (signal?.aborted ? 'cancelled' : 'unexpected-changes'));
  }
  save(db, row, 'VALIDATING');
  return row;
}

function existing(db: DatabaseSync, data: Eligible) {
  const found = db.prepare('SELECT id FROM repairs WHERE mode=? AND fingerprint=?').get(data.mode, data.fingerprint);
  if (!found) return undefined;
  const prior = reconcileAndRecord(db, read(db, String(found.id)));
  link(db, data.campaignId, prior.repairId);
  return prior;
}

export async function handleDecision(input: Handoff, options: RepairOptions, signal?: AbortSignal) {
  return exclusive(async db => {
    if (options.mode !== input.mode) throw new Hold('Mode mismatch.');
    const linked = db.prepare('SELECT repair FROM campaigns WHERE campaign=?').get(input.campaignId);
    if (linked) return summary(reconcileAndRecord(db, read(db, String(linked.repair))), input.campaignId);
    const row = newRecord(input);
    row.baseCommit = sourceIdentity().revision;
    if (input.decision === 'HOLD') return summary(hold(db, row, 'investigation-held'));
    let data: Eligible | undefined;
    try { data = eligibility(input); } catch { return summary(hold(db, row, 'ineligible-campaign-or-source')); }
    if (!data) {
      row.validation = 'NOT_REQUIRED';
      row.remaining = 'None. No repair requested.';
      save(db, row, 'NO_REPAIR_NEEDED');
      return summary(row);
    }
    const prior = existing(db, data);
    if (prior) return summary(prior, input.campaignId);
    // A new campaign or changed failure grouping cannot supersede uncertain work.
    for (const item of db.prepare(`SELECT id FROM repairs WHERE fingerprint IS NOT NULL AND state NOT IN ('NO_REPAIR_NEEDED','CANDIDATE_READY')`).all()) {
      const other = reconcileAndRecord(db, read(db, String(item.id)));
      if (other.baseCommit === row.baseCommit && other.state !== 'CANDIDATE_READY') {
        return summary(hold(db, row, 'unresolved-repair'));
      }
    }
    try {
      await attempt(db, row, data, options, signal);
    } catch {
      hold(db, row, signal?.aborted ? 'cancelled' : 'workspace-or-execution');
    }
    return summary(reconcileAndRecord(db, row));
  });
}
