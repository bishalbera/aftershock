import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, git, revision } from './git.ts';

export const probeFile = 'tests/aftershock-probe.test.ts';
export const policies = {
  read: [], edit: [probeFile], repair: ['sample/writer.ts', 'tests/regression/retry.test.ts'],
} as const;
export type Policy = keyof typeof policies;
export type Inventory = Record<string, string>;

// Walk ignored and empty directories too. Never follow links or open devices.
export function inventory(root: string, maxEntries = 5000) {
  const files: Inventory = Object.create(null);
  let count = 0;
  function visit(folder: string) {
    for (const name of readdirSync(join(root, folder))) {
      const path = join(folder, name);
      const absolute = join(root, path);
      const stat = lstatSync(absolute);
      if (++count > maxEntries || path.length > 512) throw new Error('Tree too large');
      if (stat.isDirectory()) {
        files[path] = `directory:${stat.mode}`;
        visit(path);
      } else if (stat.isFile() && stat.nlink === 1 && stat.size <= 16_000_000) {
        files[path] = `${stat.mode}:${digest(readFileSync(absolute))}`;
      } else {
        throw new Error('Unsafe filesystem entry');
      }
    }
  }
  visit('');
  return files;
}

export type Baseline = { base: string; files: Inventory; index: string; headLog: string };
export function baseline(tree: string, base: string): Baseline {
  if (revision(tree) !== base || git(tree, 'status', '--porcelain=v1', '--ignored', '-uall')) {
    throw new Error('Not a clean base');
  }
  const files = inventory(tree);
  if (files[probeFile]) throw new Error('Probe file already exists');
  return { base, files, index: digest(git(tree, 'ls-files', '-v', '--stage', '-z')),
    headLog: digest(git(tree, 'reflog', 'show', '--format=%H', 'HEAD')) };
}

function allowed(path: string, policy: Policy, files: Inventory) {
  if (policy === 'repair' && path === 'tests/regression' && files[path]?.startsWith('directory:')) {
    return !!files[policies.repair[1]] && (Number(files[path].split(':')[1]) & 0o7022) === 0;
  }
  if (!(policies[policy] as readonly string[]).includes(path)) return false;
  const mode = Number(files[path]?.split(':')[0]);
  return Number.isInteger(mode) && (mode & 0o6133) === 0;
}

export function validateChanges(tree: string, before: Baseline, policy: Policy) {
  const files = inventory(tree);
  const paths = new Set([...Object.keys(before.files), ...Object.keys(files)]);
  const changes = [...paths].filter(path => before.files[path] !== files[path]);
  if (changes.includes('.git')) throw new Error('Changed worktree identity');
  const staged = git(tree, 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', before.base)
    .split('\0').filter(Boolean);
  const changedFiles = [...new Set([...changes, ...staged])];
  const valid = revision(tree) === before.base && git(tree, 'rev-parse', '--abbrev-ref', 'HEAD').trim() === 'HEAD' &&
    digest(git(tree, 'reflog', 'show', '--format=%H', 'HEAD')) === before.headLog &&
    digest(git(tree, 'ls-files', '-v', '--stage', '-z')) === before.index &&
    !staged.length && changes.every(path => allowed(path, policy, files)) &&
    (policy !== 'edit' || changes.includes(probeFile));
  return { valid, changedFiles };
}
