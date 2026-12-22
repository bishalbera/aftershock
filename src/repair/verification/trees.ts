import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Hold } from '../../campaign/identity.ts';
import { inventory, policies } from '../../tirion/changes.ts';
import { safePath } from '../../tirion/executables.ts';
import { digest, git, verifyBase } from '../../tirion/git.ts';
import { runBounded } from '../../tirion/process.ts';
import type { Archive } from './archive.ts';
import { commandScratch, createCommandScratch } from './command-scratch.ts';

const [writer, regression] = policies.repair;
const controller = fileURLToPath(new URL('../../../', import.meta.url));
const runtime = ['@future-agi/omega-core', '@future-agi/omega-memory', '@future-agi/omega-sdk', '@future-agi/omega-studio-protocol'];
const compiler = ['typescript', '@types/node', 'undici-types'];
const toolLock = 'package-lock.json';
const drivers = ['test-reporter.ts', 'replay-child.ts', 'test-observer.ts', 'watchdog.ts', 'command-scratch.ts'];
const put = (path: string, bytes: string | Buffer) => writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });

function lockedPackages(tree: string) {
  const lock = JSON.parse(readFileSync(join(controller, toolLock), 'utf8')).packages;
  const historical = JSON.parse(readFileSync(join(tree, toolLock), 'utf8')).packages;
  const installed = JSON.parse(readFileSync(join(controller, 'node_modules/.package-lock.json'), 'utf8')).packages;
  return [...runtime, ...compiler].map(name => {
    const path = `node_modules/${name}`;
    const expected = lock[path];
    const current = installed[path];
    if (!expected?.integrity || !current || !['version', 'resolved', 'integrity'].every(field => current[field] === expected[field]) ||
        (runtime.includes(name) && !isDeepStrictEqual(expected, historical[path]))) {
      throw new Hold('Locked historical dependencies or verification tools are unavailable. Run npm ci in the controller.');
    }
    const source = join(controller, path);
    if (!lstatSync(source).isDirectory() || JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')).version !== expected.version) {
      throw new Hold('Installed verification dependency does not match the lock.');
    }
    const files = treeSnapshot(source);
    return { name, path, source, version: String(expected.version), integrity: String(expected.integrity),
      resolved: String(expected.resolved), files };
  });
}

function treeSnapshot(path: string, includeGit = true) {
  if (!lstatSync(path).isDirectory()) throw new Hold('Verification directory was replaced.');
  // Installed, lock-checked dependencies add thousands of files. Keep C.2's
  // smaller inventory limit for archives and increase it only for C.3 scratch.
  try {
    return digest(JSON.stringify(Object.entries(inventory(path, 12_000))
      .filter(([name]) => includeGit || (name !== '.git' && !name.startsWith('.git/'))).sort(([a], [b]) => a.localeCompare(b, 'en'))));
  } catch {
    throw new Hold('Verification inventory is too large or has unsafe entries.');
  }
}

function checkout(path: string, archive: Archive) {
  mkdirSync(path, { mode: 0o700 });
  git(path, 'init', '--template=');
  git(path, 'fetch', '--depth=1', '--no-tags', '--no-write-fetch-head', '--', archive.repository, archive.base);
  git(path, 'checkout', '--detach', archive.base);
  verifyBase(path, archive.base);
  if (git(path, 'status', '--porcelain=v1', '--ignored', '-uall') || digest(readFileSync(join(path, writer))) !== archive.files[0].before ||
      lstatSync(join(path, regression), { throwIfNoEntry: false })) throw new Hold('Reconstructed base does not match the archive.');
  return path;
}

function installTest(tree: string, test: string) {
  const destination = join(tree, regression);
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  put(destination, test);
}

function checkChanges(tree: string, initial: ReturnType<typeof inventory>, allowed: ReadonlySet<string>) {
  const after = inventory(tree);
  if ([...new Set([...Object.keys(initial), ...Object.keys(after)])].some(path =>
    initial[path] !== after[path] && !allowed.has(path))) throw new Hold('Patch changed a path outside its verification policy.');
}

export type Tree = { path: string; identity: string; snapshot: string };
export type Trees = ReturnType<typeof materialize>;

export function materialize(archive: Archive, workspace = tmpdir()) {
  const scratch = realpathSync(mkdtempSync(join(workspace, 'aftershock-verification-')));
  try {
    const before = checkout(join(scratch, 'before'), archive);
    const after = checkout(join(scratch, 'after'), archive);
    const patch = join(scratch, 'candidate.patch');
    put(patch, archive.patch);
    const historicalPackage = JSON.parse(readFileSync(join(after, 'package.json'), 'utf8'));
    if (historicalPackage.scripts?.test !== 'node --test "tests/**/*.test.ts"') {
      throw new Hold('Historical offline test command is not compatible with this verifier.');
    }
    const original = inventory(after);
    const beforeOriginal = inventory(before);
    installTest(before, archive.test);
    git(after, 'apply', '--check', '--', patch);
    git(after, 'apply', '--', patch);
    checkChanges(after, original, new Set([...policies.repair, 'tests/regression']));
    checkChanges(before, beforeOriginal, new Set([regression, 'tests/regression']));
    if (!archive.files.every(({ path, after: hash }) => digest(readFileSync(join(after, path))) === hash) ||
        digest(readFileSync(join(before, regression))) !== archive.files[1].after) throw new Hold('Patch replay bytes do not match.');
    const dependencies = lockedPackages(after);
    for (const tree of [before, after]) {
      for (const { path, source, files } of dependencies) {
        const dest = join(tree, path);
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(source, dest, { recursive: true, errorOnExist: true, force: false });
        if (treeSnapshot(dest) !== files) throw new Hold('Dependency copy changed.');
      }
      // Nested fixture verification, if present in this base, resolves its own
      // local install metadata. Do not copy anything beyond the checked packages.
      put(join(tree, 'node_modules/.package-lock.json'), JSON.stringify({ packages: Object.fromEntries(dependencies.map(
        ({ path, version, integrity, resolved }) => [path, { version, integrity, resolved }])) }));
    }
    for (const name of drivers) put(join(scratch, name), readFileSync(new URL(name, import.meta.url)));
    const bind = (path: string): Tree => ({ path, identity: treeSnapshot(path, false), snapshot: treeSnapshot(path) });
    return { scratch, before: bind(before), after: bind(after), driverDigests: drivers.map(name => digest(readFileSync(join(scratch, name)))),
      tools: dependencies.map(({ name, version, integrity, files }) => ({ name, version, integrity, files })) };
  } catch (error) {
    clean(scratch);
    throw error;
  }
}

export function clean(scratch: string) {
  rmSync(scratch, { recursive: true, force: true });
}

export async function runIn(trees: Trees, tree: Tree, args: string[], timeoutMs: number, signal?: AbortSignal, scope?: 'regression' | 'suite') {
  const assertIntact = () => {
    if ([trees.before, trees.after].some(({ path, snapshot }) => treeSnapshot(path) !== snapshot) || drivers.some((name, i) =>
      digest(readFileSync(join(trees.scratch, name))) !== trees.driverDigests[i])) throw new Hold('Verification tree or driver changed during execution.');
  };
  assertIntact();
  const command = createCommandScratch(trees.scratch);
  try {
    const home = mkdtempSync(join(command.path, 'home-'));
    const temp = mkdtempSync(join(command.path, 'temp-'));
    const started = performance.now();
    const result = await runBounded(process.execPath, args, { cwd: tree.path, timeoutMs, signal, cleanGroup: true,
      env: { HOME: home, TMPDIR: temp, PATH: safePath, LANG: 'C', AFTERSHOCK_TEST_SCOPE: scope,
        AFTERSHOCK_COMMAND_SCRATCH: command.binding, AFTERSHOCK_VERIFY_OWNER: String(process.pid) } });
    return { ...result, durationMs: Math.round(performance.now() - started) };
  } finally {
    // Never clean through a path that no longer denotes the owned workspace.
    commandScratch(command.binding, trees.scratch);
    clean(command.path);
    assertIntact();
  }
}
