import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { gitPath, safePath, validateExecutable } from './executables.ts';

export function git(cwd: string, ...args: string[]) {
  validateExecutable(gitPath, [gitPath]);
  return execFileSync(gitPath, ['--no-optional-locks', '--no-replace-objects',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000,
    maxBuffer: 2_000_000, env: { PATH: safePath, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' },
  });
}

export function revision(cwd: string) {
  const sha = git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}').trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Invalid base');
  return sha;
}

export function digest(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex');
}

export function primarySnapshot(cwd: string) {
  const index = git(cwd, 'ls-files', '-v', '--stage', '-z');
  const paths = git(cwd, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  const contents = paths.map(path => {
    const file = join(cwd, path);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [path, 'deleted'];
    if (stat.isSymbolicLink()) return [path, 'link', readlinkSync(file)];
    if (!stat.isFile()) throw new Error('Unexpected checkout entry');
    return [path, stat.mode, digest(readFileSync(file))];
  });
  return digest(JSON.stringify([revision(cwd), git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), index, contents]));
}

export function verifyBase(root: string, base: string) {
  if (revision(root) !== base || git(root, 'rev-parse', '--show-toplevel').trim() !== root) throw new Error('Wrong repository');
  const records = git(root, 'ls-tree', '-rz', base).split('\0').filter(Boolean);
  if (records.some(record => record.endsWith('\t.env.example'))) {
    const template = git(root, 'show', `${base}:.env.example`);
    if (!template.split('\n').every(line => /^(?:\s*|#.*|[A-Z_]+=)$/.test(line))) throw new Error('Nonempty environment template');
  }
  for (const record of records) {
    const entry = /^100(?:644|755) blob [a-f0-9]{40}\t([\w./-]+)$/.exec(record);
    if (!entry || privatePath(entry[1])) throw new Error('Unsafe tracked file');
  }
}

function privatePath(path: string) {
  const privateNames = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|credentials(?:\..*)?|secrets?|\.aftershock|\.omega|\.tirion|traces|raw-traces|tirion-settings\.toml|id_rsa|id_ed25519)$/i;
  if (path === '.env.example') return false; // repository's empty template
  return path.split('/').some(part => privateNames.test(part)) || path.startsWith('runs/raw/') ||
    /\.(?:sqlite3?|db)(?:-.*)?$|\.(?:key|pem|p12|log|trace)(?:\..*)?$/i.test(path);
}
