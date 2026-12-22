import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { Hold } from '../campaign/identity.ts';
import { policies } from '../tirion/changes.ts';
import { digest, git } from '../tirion/git.ts';
import { inspectWorkspace, type Workspace } from '../tirion/workspace.ts';

const [writer, regression] = policies.repair;
const privateFile = { flag: 'wx', mode: 0o600 };

export function readArtifact(directory: string, name: string, limit = 512_000) {
  const path = join(directory, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Hold('Unsafe artifact.');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}

// Reconciliation can finish a partially published set, never overwrite it.
export function preserve(directory: string, name: string, content: string) {
  const path = join(directory, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) writeFileSync(path, content, privateFile);
  if (readArtifact(directory, name) !== content) throw new Hold('Artifact conflict.');
  return digest(content);
}

export function inspectPatch(space: Workspace, phase: 'active' | 'archived' = 'active') {
  const { valid, treeValid, changedFiles } = inspectWorkspace(space, 'repair', phase);
  const paths = changedFiles.filter(path => path !== 'tests/regression');
  // A completed candidate is pinned to its own base. Later user edits are
  // not edits by the terminated agent. Active/recovered validation checks both.
  const intact = phase === 'archived' ? treeValid : valid;
  const complete = intact && paths.length === 2 && policies.repair.every(path => paths.includes(path));
  return {
    complete, changedFiles: paths.map(path => policies.repair.some(file => file === path) ? path : '[unexpected]'),
    after: complete ? policies.repair.map(path => digest(readArtifact(space.tree, path, 64_000))) : [],
  };
}

// Syntax/trivia screen only. Never import, evaluate, or test agent code.
function significant(source: string) {
  if (/[\p{Cf}\p{Cc}]/u.test(source.replaceAll(/[\t\r\n]/g, ''))) throw new Hold('Control characters in candidate.');
  const stripped = stripTypeScriptTypes(source);
  return stripped.replaceAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').replaceAll(/\s/g, '');
}

function checkContents(original: string, modified: string, test: string) {
  const implementation = significant(modified);
  const body = significant(test);
  if (!implementation.includes('functionwriteTicket(') || implementation === significant(original) ||
      !body.includes('node:test') || !/\b(?:it|test)\(/.test(body) || !/assert(?:\.\w+)*\(/.test(body) ||
      /\.(?:skip|todo|only)\(/.test(body)) throw new Hold('Incomplete repair source.');
}

// Use a disposable, independent Git index so a new untracked test is included
// without ever staging anything in either the primary or candidate checkout.
function generate(space: Workspace, sources: string[], after: string[]) {
  const scratch = mkdtempSync(join(space.directory, 'patch-'));
  const base = space.initial.base;
  try {
    git(scratch, 'init', '--template=');
    git(scratch, 'fetch', '--depth=1', '--no-tags', '--no-write-fetch-head', '--', space.repository, base);
    git(scratch, 'read-tree', base);
    mkdirSync(join(scratch, 'sample'));
    mkdirSync(join(scratch, 'tests/regression'), { recursive: true });
    policies.repair.forEach((path, index) => writeFileSync(join(scratch, path), sources[index], privateFile));
    git(scratch, 'add', '--', writer, regression);
    const patch = git(scratch, 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', '--full-index', base, '--', writer, regression);
    const headers = patch.split('\n').filter(line => line.startsWith('diff --git '));
    if (headers.length !== 2 || !policies.repair.every(path => headers.includes(`diff --git a/${path} b/${path}`))) {
      throw new Hold('Incomplete candidate patch.');
    }
    // Reconstitute a clean copy from the original commit, then actually apply
    // the patch. Check both resulting byte digests, not just Git's exit status.
    for (const path of policies.repair) unlinkSync(join(scratch, path));
    git(scratch, 'read-tree', base);
    git(scratch, 'checkout-index', '-a');
    const path = join(scratch, '.git', 'candidate.patch');
    writeFileSync(path, patch, privateFile);
    git(scratch, 'apply', '--check', '--', path);
    git(scratch, 'apply', '--', path);
    if (!policies.repair.every((name, i) => digest(readFileSync(join(scratch, name))) === after[i])) {
      throw new Hold('Patch replay mismatch.');
    }
    return patch;
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

export function candidate(space: Workspace, mode: 'offline' | 'live', after: string[]) {
  const sources = policies.repair.map(path => readArtifact(space.tree, path, 64_000));
  if (!sources.every((source, index) => digest(source) === after[index])) throw new Hold('Candidate changed.');
  checkContents(git(space.tree, 'show', `${space.initial.base}:${writer}`), sources[0], sources[1]);
  const patch = generate(space, sources, after);
  const patchDigest = preserve(space.directory, 'candidate.patch', patch);
  const files = policies.repair.map((path, index) => ({ path, before: space.initial.files[path]?.split(':')[1] ?? null, after: after[index] }));
  const manifest = { repairId: space.id, mode, baseCommit: space.initial.base, files, patchDigest,
    patchAppliedToCleanBase: true, behaviorVerified: false };
  const manifestDigest = preserve(space.directory, 'candidate-manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  return { files, patchDigest, manifestDigest, patch: 'candidate.patch', manifest: 'candidate-manifest.json' };
}
