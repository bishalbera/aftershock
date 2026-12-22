import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { campaignPattern, Hold, root } from '../../campaign/identity.ts';
import { digest, git } from '../../tirion/git.ts';
import { privateDirectory } from '../../tirion/workspace.ts';
import { preserve, readArtifact } from '../candidate.ts';
import type { Archive } from './archive.ts';
import type { TestReport } from './test-reporter.ts';
import type { Trees } from './trees.ts';

export const verifierVersion = 2;
export const policyVersion = 2;
export type Verdict = 'LOCAL_PASS' | 'REJECTED' | 'HOLD';
export type Command = { name: string; argv: string[]; timeoutMs: number; code: number | null; durationMs: number;
  failure?: string; diagnostics?: string[] };
export type Verification = {
  schemaVersion: number; verifierVersion: number; policyVersion?: number; repairId: string; receipt: string; startedAt: string; completedAt?: string;
  durationMs?: number; nodeVersion: string; verdict: Verdict; reason: string; workflowRunId?: string; steps?: string[];
  candidate?: Pick<Archive, 'campaignId' | 'base' | 'patchDigest' | 'manifestDigest' | 'files'>;
  trees?: { baseline: string; candidate: string; drivers: string[] }; tools?: Trees['tools']; commands: Command[];
  tests: Partial<Record<'baselineRegression' | 'candidateRegression' | 'suite', TestReport>>;
  evidence: { name: string; digest: string }[];
  counts: Partial<Record<'baseline' | 'candidate', { total: number; passed: number; failed: number; held: number;
    findings: Record<string, number> }>>;
  completions?: { phase: string; id: string; digest: string }[];
  recovery?: { run: string; resumedFrom?: string; recovered: string[]; interrupted: string[] }[];
  mode?: 'offline' | 'live';
  remoteApproval: false;
};
const verifications = join(root, 'verifications');
const attemptName = /^\d{13}-[0-9a-f-]{36}$/;
const receiptFile = 'receipt.json';

export function verificationDirectory(id: string, create: boolean, version = verifierVersion) {
  if (!campaignPattern.test(id)) throw new Hold('Invalid repair ID.');
  if (git(process.cwd(), 'check-ignore', '--', '.aftershock/verifications/').trim() !== '.aftershock/verifications/') {
    throw new Hold('Verification state must be ignored.');
  }
  const versioned = join(verifications, `v${version}`);
  const folder = join(versioned, id);
  for (const path of [root, verifications, versioned, folder]) privateDirectory(path, create);
  return folder;
}

export function newVerification(id: string) {
  const start = Date.now();
  const folder = join(verificationDirectory(id, true), `${start}-${randomUUID()}`);
  mkdirSync(folder, { mode: 0o700 });
  const report: Verification = { schemaVersion: 1, verifierVersion, policyVersion, repairId: id, receipt: join(folder, receiptFile),
    startedAt: new Date(start).toISOString(), nodeVersion: process.version, verdict: 'HOLD', reason: 'Verification incomplete.',
    commands: [], tests: {}, counts: {}, evidence: [], remoteApproval: false };
  return { report, folder };
}

export function saveVerification(folder: string, report: Verification) {
  preserve(folder, receiptFile, JSON.stringify({ report, checksum: digest(JSON.stringify(report)) }, null, 2) + '\n');
}

export function verificationStatus(id: string, historical = false) {
  const version = historical ? 1 : verifierVersion;
  const parent = verificationDirectory(id, false, version);
  const last = readdirSync(parent).filter(name => attemptName.test(name)).sort().at(-1);
  if (!last) throw new Hold('No verification attempt found.');
  return readVerification(id, join(parent, last), version);
}

export function readVerification(id: string, folder: string, version = verifierVersion) {
  const historical = version === 1;
  privateDirectory(folder, false);
  if (!lstatSync(join(folder, receiptFile), { throwIfNoEntry: false })) throw new Hold('Latest verification attempt is incomplete.');
  const { report, checksum } = JSON.parse(readArtifact(folder, receiptFile)) as { report: Verification; checksum: string };
  if (digest(JSON.stringify(report)) !== checksum || report.schemaVersion !== 1 || report.verifierVersion !== version || (!historical && report.policyVersion !== policyVersion) ||
      report.repairId !== id || report.receipt !== join(folder, receiptFile) || !report.completedAt || report.remoteApproval !== false ||
      !['HOLD', 'REJECTED', 'LOCAL_PASS'].includes(report.verdict) || report.evidence.some(({ name, digest: hash }) =>
        !/^(?:historical|baseline|candidate)-trials\.json$/.test(name) || digest(readArtifact(folder, name)) !== hash)) {
    throw new Hold('Verification receipt or trial evidence changed.');
  }
  return report;
}
