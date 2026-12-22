import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hold } from '../campaign/identity.ts';
import { digest } from '../tirion/git.ts';
import { privateDirectory, reconcileWorkspace } from '../tirion/workspace.ts';
import { candidate, inspectPatch, preserve, readArtifact } from './candidate.ts';
import { eligibility } from './eligibility.ts';
import { directory, exclusive, read, save, summary, type RecordRow } from './ledger.ts';

export function hold(db: DatabaseSync, row: RecordRow, failure: string) {
  row.failure = failure;
  row.validation = 'HOLD';
  row.candidateAvailable = false;
  row.remaining = 'Inspect private evidence before any further attempt.';
  save(db, row, 'HOLD');
  return row;
}

function reopen(row: RecordRow) {
  if (!row.workspaceDigest || row.workspaceId !== row.repairId) throw new Hold('Missing workspace binding.');
  const { workspace } = reconcileWorkspace(process.cwd(), row.repairId, row.workspaceDigest,
    row.state === 'CANDIDATE_READY' ? 'archived' : 'active');
  const intent = JSON.stringify({ id: row.repairId, base: row.baseCommit });
  if (row.baseCommit !== workspace.initial.base || readArtifact(workspace.directory, 'intent.json') !== intent ||
      digest(readArtifact(workspace.directory, 'request.json')) !== row.requestDigest) {
    throw new Hold('Workspace identity changed.');
  }
  return workspace;
}

export function checkCandidate(row: RecordRow) {
  const space = reopen(row);
  const patch = inspectPatch(space, row.state === 'CANDIDATE_READY' ? 'archived' : 'active');
  if (!patch.complete || !patch.after.every((value, i) => value === row.after?.[i])) throw new Hold('Candidate changed.');
  return space;
}

// Only resume deterministic validation from a durable success receipt AND
// the exact captured output bytes. A partial diff is never a completion.
export function finish(db: DatabaseSync, row: RecordRow) {
  try {
    if (row.state !== 'VALIDATING' || !row.invocationIntent || !row.processCompletedAt ||
        row.tirion?.outcome !== 'completed' || row.tirion.failure || row.tirion.exitStatus !== 0 ||
        eligibility(row)?.fingerprint !== row.fingerprint) return hold(db, row, 'stale-evidence');
    const space = checkCandidate(row);
    row.artifacts = candidate(space, row.mode, row.after!);
    checkCandidate(row);
    row.validation = 'STRUCTURAL_PASS';
    row.candidateAvailable = true;
    row.remaining = 'C.3: independent regression, replay and controls. Not behaviorally verified.';
    save(db, row, 'CANDIDATE_READY');
    return row;
  } catch {
    return hold(db, row, 'candidate-validation');
  }
}

function possiblyRunning(pid?: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0); // check only; never signal or terminate an unowned process
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function checkArtifacts(row: RecordRow) {
  const { directory } = checkCandidate(row);
  const patch = readArtifact(directory, 'candidate.patch');
  if (digest(patch) !== row.artifacts?.patchDigest ||
      digest(readArtifact(directory, 'candidate-manifest.json')) !== row.artifacts.manifestDigest) {
    throw new Hold('Candidate artifacts changed.');
  }
  return patch;
}

function reconcile(db: DatabaseSync, row: RecordRow) {
  if (row.state === 'VALIDATING') return finish(db, row);
  if (row.state === 'CANDIDATE_READY') {
    try { checkArtifacts(row); } catch { return hold(db, row, 'candidate-changed'); }
    return row;
  }
  if (row.state === 'NO_REPAIR_NEEDED' || row.state === 'HOLD') return row;
  const active = possiblyRunning(row.processId);
  try {
    row.changedFiles = inspectPatch(reopen(row)).changedFiles;
  } catch {
    row.changedFiles = ['[inspection unavailable]'];
  }
  save(db, row, 'INTERRUPTED');
  return hold(db, row, active ? 'process-unresolved' : 'completion-uncertain');
}

export function reconcileAndRecord(db: DatabaseSync, row: RecordRow) {
  const result = reconcile(db, row);
  if (result.workspaceDigest) {
    try {
      const folder = join(directory, result.repairId);
      privateDirectory(folder, false);
      preserve(folder, 'result.json', JSON.stringify(summary(result), null, 2) + '\n');
    } catch {
      if (result.state !== 'HOLD') return hold(db, result, 'result-conflict');
    }
  }
  return result;
}

export function status(id: string) {
  return exclusive(db => summary(reconcileAndRecord(db, read(db, id))));
}

export function list() {
  return exclusive(db => db.prepare('SELECT id FROM repairs ORDER BY rowid DESC').all()
    .map(r => summary(reconcileAndRecord(db, read(db, String(r.id))))));
}

export function diff(id: string) {
  return exclusive(db => {
    const row = reconcileAndRecord(db, read(db, id));
    if (!row.candidateAvailable || row.state !== 'CANDIDATE_READY') throw new Hold('No validated candidate.');
    return checkArtifacts(row);
  });
}
