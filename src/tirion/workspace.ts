import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseline, inventory, probeFile, validateChanges, type Baseline, type Policy } from './changes.ts';
import { digest, git, primarySnapshot, revision, verifyBase } from './git.ts';

export type Workspace = {
  id: string; directory: string; tree: string; repository: string; root: string;
  initial: Baseline; primary: string; metadata: string;
};

export function privateDirectory(path: string, create: boolean) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) mkdirSync(path, { mode: 0o700 });
  else if (!stat?.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o022)) throw new Error('Unsafe directory');
}

function location(checkout: string, id: string, create: boolean) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new Error('Invalid operation ID');
  const root = realpathSync(checkout);
  const state = join(root, '.aftershock');
  const parent = join(state, 'repairs');
  privateDirectory(state, create);
  privateDirectory(parent, create);
  const directory = join(parent, id);
  if (create) mkdirSync(directory, { mode: 0o700 }); // exclusive, including after an interrupted attempt
  privateDirectory(directory, false);
  return { id, root, directory, tree: join(directory, 'tree'), repository: join(directory, 'repository.git') };
}

// Use a separate shallow object store, not a worktree linked to the user's
// refs, hooks, remotes or index. Only the verified local commit is fetched.
export function createWorkspace(checkout: string, id: string = randomUUID()) {
  const root = realpathSync(checkout);
  const base = revision(root);
  verifyBase(root, base);
  if (git(root, 'check-ignore', '--', '.aftershock/repairs/').trim() !== '.aftershock/repairs/') {
    throw new Error('Private storage must be ignored');
  }
  const primary = primarySnapshot(root);
  const paths = location(root, id, true);
  const { directory, repository, tree } = paths;
  writeFileSync(join(directory, 'intent.json'), JSON.stringify({ id, base }), { flag: 'wx', mode: 0o600 });
  git(directory, 'init', '--bare', '--template=', repository);
  git(repository, 'fetch', '--depth=1', '--no-tags', '--no-write-fetch-head', '--', root, base);
  git(repository, 'worktree', 'add', '--detach', '--', tree, base);
  const initial = baseline(tree, base);
  const metadata = digest(JSON.stringify(inventory(repository)));
  writeFileSync(join(directory, 'workspace.json'), JSON.stringify({ initial, primary, metadata }), { flag: 'wx', mode: 0o600 });
  return { ...paths, initial, primary, metadata };
}

// Reopen for inspection only. Missing or partial manifests never trigger a new edit.
export function reconcileWorkspace(root: string, id: string, expectedDigest?: string, phase: 'active' | 'archived' = 'active') {
  const paths = location(root, id, false);
  const manifest = join(paths.directory, 'workspace.json');
  const stat = lstatSync(manifest);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4_000_000) throw new Error('Unsafe workspace record');
  const contents = readFileSync(manifest, 'utf8');
  if (expectedDigest && digest(contents) !== expectedDigest) throw new Error('Workspace record changed');
  const { initial, primary, metadata } = JSON.parse(contents);
  const workspace: Workspace = { ...paths, initial, primary, metadata };
  const inspection = inspectWorkspace(workspace, 'read', phase);
  return { workspace, inspection };
}

export function inspectWorkspace(workspace: Workspace, policy: Policy, phase: 'active' | 'archived' = 'active') {
  const { tree, repository, initial, primary, root, directory, id } = workspace;
  const owned = location(root, id, false);
  if (owned.directory !== directory || owned.repository !== repository || owned.tree !== tree) throw new Error('Wrong workspace');
  if (![tree, repository].every(path => lstatSync(path).isDirectory())) throw new Error('Workspace replaced');
  const primaryUnchanged = phase === 'active' && primarySnapshot(root) === primary;
  // Do not run Git against a repository whose private configuration, refs,
  // index or object store changed while the agent was active.
  if (digest(JSON.stringify(inventory(repository))) !== workspace.metadata) {
    return { primaryUnchanged, changedFiles: ['.git'], treeValid: false, valid: false };
  }
  const result = validateChanges(tree, initial, policy);
  return { ...result, primaryUnchanged, treeValid: result.valid, valid: result.valid && primaryUnchanged };
}

// Block ordinary writes and atomic replacements while the probe has tools.
// Restore by descriptor, never through a path the child could have replaced.
async function readOnlyDuring<T>(path: string, directory: boolean, run: () => Promise<T>) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
  try {
    const stat = fstatSync(fd);
    if (!directory && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe writer');
    const original = stat.mode & 0o7777;
    const locked = original & ~0o222;
    fchmodSync(fd, locked);
    let result: T;
    let changed: boolean;
    try {
      result = await run();
    } finally {
      changed = (fstatSync(fd).mode & 0o7777) !== locked;
      if (!changed) fchmodSync(fd, original);
    }
    if (changed) throw new Error('Protection changed');
    return result;
  } finally {
    closeSync(fd);
  }
}

export function protectWriter<T>(workspace: Workspace, run: () => Promise<T>) {
  const sample = join(workspace.tree, 'sample');
  return readOnlyDuring(sample, true, () => readOnlyDuring(join(sample, 'writer.ts'), false, run));
}

// Only a clean worktree or the exact validated probe bytes may be discarded.
// A failed check leaves both the checkout and its private Git data for review.
export function cleanupWorkspace(workspace: Workspace, verifiedTest?: string) {
  const { tree, repository } = workspace;
  const inspection = inspectWorkspace(workspace, verifiedTest === undefined ? 'read' : 'edit');
  if (!inspection.valid) {
    throw new Error('Unreviewed changes');
  }
  if (verifiedTest !== undefined) {
    const path = join(tree, probeFile);
    if (readFileSync(path, 'utf8') !== verifiedTest) throw new Error('Probe file changed');
    unlinkSync(path);
  }
  if (!inspectWorkspace(workspace, 'read').valid) throw new Error('Unexpected changes');
  git(repository, 'worktree', 'remove', '--', tree);
  rmSync(repository, { recursive: true });
}
