import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { campaignPattern, databaseFile, Hold, root } from '../../campaign/identity.ts';
import { policies } from '../../tirion/changes.ts';
import { digest, git } from '../../tirion/git.ts';
import { privateDirectory } from '../../tirion/workspace.ts';
import { readArtifact } from '../candidate.ts';
import { historicalEligibility } from '../eligibility.ts';
import { directory, read, summary, type RecordRow } from '../ledger.ts';
import { checkCandidate } from '../recovery.ts';
import { requestFor } from '../request.ts';

export const sha256 = /^[0-9a-f]{64}$/;
const date = (value: string | undefined) => value ? Date.parse(value) : Number.NaN;

function receipt(row: RecordRow) {
  const { invocationIntent, processCompletedAt, completedAt, tirion } = row;
  if (row.state !== 'CANDIDATE_READY' || row.validation !== 'STRUCTURAL_PASS' || !row.candidateAvailable ||
      row.failure || row.attemptNumber !== 1 || !row.tirionVersion || !Number.isSafeInteger(row.processId) || row.processId! <= 0 ||
      !(date(row.startedAt) <= date(invocationIntent) && date(invocationIntent) <= date(processCompletedAt) &&
        date(processCompletedAt) <= date(completedAt)) || row.exitClassification !== 'success' ||
      tirion?.exitStatus !== 0 || tirion.outcome !== 'completed' || tirion.failure ||
      !Number.isSafeInteger(tirion.modelSteps) || tirion.modelSteps! < 1 ||
      !['offline', 'live'].includes(row.mode) || row.fixture !== (row.mode === 'offline') || !campaignPattern.test(row.campaignId) ||
      !/^[a-f0-9]{40}$/.test(row.baseCommit ?? '') || !isDeepStrictEqual(new Set(row.changedFiles), new Set(policies.repair)) ||
      row.changedFiles.length !== policies.repair.length ||
      ![row.workspaceDigest, row.requestDigest, row.sourceDigest, row.fingerprint].every(value => sha256.test(value ?? ''))) {
    throw new Hold('No successful archived C.2 repair receipt.');
  }
}

function archivedRow(id: string) {
  privateDirectory(root, false);
  privateDirectory(directory, false);
  const db = new DatabaseSync(databaseFile(directory, 'repairs.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=2000; BEGIN');
    const row = read(db, id);
    receipt(row);
    const terminal = db.prepare('SELECT state,payload FROM transitions WHERE repair=? ORDER BY seq DESC LIMIT 1').get(id);
    const completion = db.prepare("SELECT payload FROM transitions WHERE repair=? AND state='VALIDATING' ORDER BY seq DESC LIMIT 1").get(id);
    const captured = JSON.parse(String(completion?.payload ?? 'null')) as RecordRow | null;
    if (db.prepare('SELECT repair FROM campaigns WHERE campaign=?').get(row.campaignId)?.repair !== id ||
        terminal?.state !== row.state || !isDeepStrictEqual(JSON.parse(String(terminal.payload)), row) ||
        !captured || !isDeepStrictEqual({ ...captured, state: row.state, artifacts: row.artifacts,
          validation: row.validation, candidateAvailable: row.candidateAvailable, remaining: row.remaining,
          completedAt: row.completedAt }, row)) throw new Hold('Inconsistent C.2 ledger history.');
    return row;
  } finally { db.close(); }
}

export function openArchive(id: string) {
  const row = archivedRow(id);
  const space = checkCandidate(row);
  const base = space.initial.base;
  const evidence = historicalEligibility(row, space.tree, base);
  if (!evidence || evidence.fingerprint !== row.fingerprint || evidence.sourceDigest !== row.sourceDigest ||
      readArtifact(space.directory, 'request.json') !== JSON.stringify(requestFor(evidence, id), null, 2) + '\n' ||
      readArtifact(space.directory, 'result.json') !== JSON.stringify(summary(row), null, 2) + '\n') {
    throw new Hold('Repair result, request or campaign binding changed.');
  }
  const [writer, regression] = policies.repair;
  const patch = readArtifact(space.directory, 'candidate.patch');
  const patchDigest = digest(patch);
  const headers = patch.split('\n').filter(line => line.startsWith('diff --git '));
  const before = [digest(git(space.tree, 'show', `${base}:${writer}`)), null];
  const sources = policies.repair.map(path => readArtifact(space.tree, path, 64_000));
  const after = sources.map(digest);
  const files = policies.repair.map((path, i) => ({ path, before: before[i], after: after[i] }));
  const manifest = readArtifact(space.directory, 'candidate-manifest.json');
  const manifestDigest = digest(manifest);
  if (!isDeepStrictEqual(row.before, before) || !isDeepStrictEqual(row.after, after) ||
      git(space.tree, 'ls-tree', base, '--', regression) || headers.length !== files.length ||
      !files.every(({ path }) => headers.includes(`diff --git a/${path} b/${path}`)) ||
      !isDeepStrictEqual(JSON.parse(manifest), { repairId: id, mode: row.mode, baseCommit: base, files, patchDigest,
        patchAppliedToCleanBase: true, behaviorVerified: false }) ||
      !isDeepStrictEqual(row.artifacts, { files, patchDigest, manifestDigest, patch: 'candidate.patch', manifest: 'candidate-manifest.json' })) {
    throw new Hold('Candidate manifest, patch or file binding changed.');
  }
  return { campaignId: row.campaignId, mode: row.mode, base, repository: space.repository, patch, patchDigest, manifestDigest,
    files, test: sources[1], historical: evidence.trials };
}

export type Archive = ReturnType<typeof openArchive>;
