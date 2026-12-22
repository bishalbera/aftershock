import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog, invariant } from '../omega/contracts.ts';
import { deliveries } from '../scenarios.ts';
import type { Trial } from '../omega/evidence.ts';

export const workflowVersion = '3';
export const contractVersion = 'ticket-identity-1';
export const input = { invariant, catalog };
export const campaignPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const root = '.aftershock';
export class Hold extends Error {}

export function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function sourceIdentity() {
  const cwd = fileURLToPath(new URL('../../', import.meta.url));
  let revision = 'unversioned';
  try {
    revision = execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
      env: { PATH: '/usr/bin:/bin' },
    }).trim();
  } catch {
    if (lstatSync(join(cwd, '.git'), { throwIfNoEntry: false })) throw new Hold('Cannot resolve the tested Git revision.');
  }
  const files = ['package.json', 'package-lock.json'];
  for (const folder of ['src', 'sample', 'scripts', 'tests/fixtures']) {
    for (const path of readdirSync(join(cwd, folder), { recursive: true, encoding: 'utf8' })) {
      if (path.endsWith('.ts')) files.push(join(folder, path));
    }
  }
  files.sort((a, b) => a.localeCompare(b, 'en'));
  const digest = hash(files.map(file => [file, readFileSync(join(cwd, file), 'utf8')]));
  return { revision, digest };
}

export function logicalId(campaignId: string, digest: string, item: Pick<Trial, 'scenario' | 'trial'>) {
  return hash([campaignId, digest, item.scenario, item.trial, hash(deliveries(item.scenario)), contractVersion]);
}

export function checkDirectory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Hold('Missing or unsafe campaign directory.');
}

export function campaignDirectory(id: string, create = false) {
  if (!campaignPattern.test(id)) throw new Hold('Invalid campaign ID. Use a UUID from campaign:list.');
  if (create) mkdirSync(root, { mode: 0o700, recursive: true });
  checkDirectory(root);
  const directory = join(root, id);
  if (create) mkdirSync(directory, { mode: 0o700 }); // exclusive, never reuse a historical ID
  checkDirectory(directory);
  return directory;
}

export function databaseFile(directory: string, name: 'campaign.sqlite' | 'owner.sqlite' | 'repairs.sqlite' | 'verification.sqlite', create = false) {
  const path = join(directory, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && !create) throw new Hold('Missing campaign database. Historical B.2 reports are not resumable.');
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Hold('Unsafe campaign database.');
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1)) throw new Hold('Unsafe SQLite sidecar.');
  }
  return path;
}
