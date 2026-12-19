import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { headless, parseResult } from '../src/tirion/adapter.ts';
import { probeFile } from '../src/tirion/changes.ts';
import { probeTest } from '../src/tirion/contract.ts';
import { gitPath, tirionPath, validateExecutable } from '../src/tirion/executables.ts';
import { git, primarySnapshot, revision } from '../src/tirion/git.ts';
import { probe } from '../src/tirion/probe.ts';
import { runBounded, type Runner } from '../src/tirion/process.ts';
import { cleanupWorkspace, createWorkspace, inspectWorkspace, protectWriter, reconcileWorkspace } from '../src/tirion/workspace.ts';

const fixture = fileURLToPath(new URL('./fixtures/tirion.ts', import.meta.url));
function runner(scenario: string, timeoutMs = 5000): Runner {
  return (args, options) => runBounded(process.execPath, [fixture, scenario, ...args], { ...options, timeoutMs });
}

function checkout(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aftershock-tirion-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '--template=', '--initial-branch=main');
  git(root, 'config', 'user.name', 'Offline fixture');
  git(root, 'config', 'user.email', 'fixture@example.invalid');
  mkdirSync(join(root, 'tests'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'sample'));
  writeFileSync(join(root, 'src/job-identity.ts'), readFileSync(new URL('../src/job-identity.ts', import.meta.url)));
  writeFileSync(join(root, 'tests/.gitkeep'), '');
  writeFileSync(join(root, 'sample/writer.ts'), 'unchanged');
  writeFileSync(join(root, 'README.md'), 'base');
  writeFileSync(join(root, '.gitignore'), '.aftershock/\n.env\n*.log\n');
  git(root, 'add', '--all');
  git(root, 'commit', '-qm', 'Synthetic fixture');
  writeFileSync(join(root, '.env'), 'private-marker');
  writeFileSync(join(root, 'README.md'), 'user changes');
  writeFileSync(join(root, 'local.ts'), 'untracked');
  return root;
}

test('executables require an absolute approved location; missing installations fail closed', () => {
  assert.equal(validateExecutable(gitPath, [gitPath]), '/usr/bin/git');
  for (const bad of ['tirion', './tirion', '/tmp/tirion', '/usr/bin/git', '/usr/bin/../bin/tirion', '']) {
    assert.throws(() => tirionPath(bad), /unsafe/);
  }
  const absent = `/usr/bin/aftershock-missing-${randomUUID()}`;
  assert.throws(() => validateExecutable(absent, [absent]), /missing/);
  assert.throws(() => validateExecutable('/usr/bin', ['/usr/bin']), /unsafe/);
});

test('headless subprocess rejects malformed output, nonzero exit, denial and both output limits', async () => {
  for (const [scenario, expected] of Object.entries({
    malformed: 'invalid-result', failed: 'connection', denied: 'permission', overflow: 'output-limit', stderr: 'output-limit',
  })) {
    const result = await headless(runner(scenario), process.cwd(), 'read');
    assert.equal(result.failure, expected);
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  }
  const result = { schema_version: 1, outcome: { status: 'completed' }, model_steps: 1, final_text: 'ok', exit_classification: 'success', exit_code: 0 };
  assert.equal(parseResult('edit', { stdout: JSON.stringify(result), code: 1 }).failure, 'invalid-result');
  assert.equal(parseResult('read', { stdout: JSON.stringify(result), code: 0 }).failure, 'invalid-answer');
  assert.equal(parseResult('read', { stdout: '', code: 143 }).failure, 'timeout');
  assert.equal(parseResult('read', { stdout: '', code: 130 }).failure, 'cancelled');
});

for (const operation of ['read', 'edit'] as const) {
  test(`${operation} requires a positive safe-integer model_steps on success`, () => {
    const completed = {
      schema_version: 1, outcome: { status: 'completed' }, exit_classification: 'success', exit_code: 0,
      final_text: 'The repository, build and job identify a ticket.',
    };
    const parse = (steps: unknown) => parseResult(operation, {
      code: 0, stdout: JSON.stringify({ ...completed, model_steps: steps }),
    });
    for (const steps of [undefined, -1, 0, 1.5, null, '1', true, [], {}, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(parse(steps).failure, 'invalid-answer', `model_steps: ${JSON.stringify(steps)}`);
    }
    for (const steps of [1, Number.MAX_SAFE_INTEGER]) {
      const result = parse(steps);
      assert.equal(result.failure, undefined);
      assert.equal(result.modelSteps, steps);
    }
  });

  test(`${operation} preserves CLI failures without valid model_steps`, () => {
    for (const [code, classification, expected] of [
      [1, 'permission_fail', 'permission'], [1, 'incomplete', 'incomplete'], [1, 'error', 'cli-error'],
      [75, 'connection_lost', 'connection'], [130, 'cancelled', 'cancelled'], [143, 'terminated', 'timeout'],
    ] as const) {
      const stdout = JSON.stringify({
        schema_version: 1, outcome: { status: 'failed' }, exit_code: code, exit_classification: classification,
      });
      assert.equal(parseResult(operation, { code, stdout }).failure, expected);
    }
  });
}

test('watchdog and cancellation terminate owned subprocesses without retry', { timeout: 10_000 }, async () => {
  assert.equal((await headless(runner('wait', 100), process.cwd(), 'read')).failure, 'timeout');
  const signal = AbortSignal.timeout(150);
  assert.equal((await headless(runner('wait'), process.cwd(), 'edit', signal)).failure, 'cancelled');
  assert.equal((await headless(runner('wait'), process.cwd(), 'edit', AbortSignal.abort())).failure, 'cancelled');
  const missing = await runBounded('/usr/bin/aftershock-missing', [], { cwd: process.cwd(), env: {}, timeoutMs: 1000 });
  assert.equal(missing.failure, 'launch');
});

test('worktree is detached, independent, private, collision safe and inspectable', t => {
  const root = checkout(t);
  const primary = primarySnapshot(root);
  const space = createWorkspace(root);
  assert.equal(space.initial.base, revision(root));
  assert.equal(readFileSync(join(space.tree, 'README.md'), 'utf8'), 'base');
  for (const path of ['.env', '.aftershock', 'local.ts']) assert.ok(!existsSync(join(space.tree, path)));
  assert.equal(git(space.tree, 'remote'), '');
  assert.throws(() => createWorkspace(root, space.id), /EEXIST/);
  assert.throws(() => createWorkspace(root, '../outside'));
  assert.ok(reconcileWorkspace(root, space.id).inspection.valid);
  const unknown = join(space.tree, 'ignored.log');
  writeFileSync(unknown, 'preserve');
  assert.equal(reconcileWorkspace(root, space.id).inspection.valid, false);
  assert.throws(() => cleanupWorkspace(space));
  assert.equal(readFileSync(unknown, 'utf8'), 'preserve');
  assert.equal(primarySnapshot(root), primary);
});

test('probe guard restores permissions on failure and holds unauthorized permission changes', async t => {
  const space = createWorkspace(checkout(t));
  await assert.rejects(protectWriter(space, async () => { throw new Error('interrupted'); }), /interrupted/);
  assert.ok(inspectWorkspace(space, 'read').valid);
  await assert.rejects(protectWriter(space, async () => {
    chmodSync(join(space.tree, 'sample/writer.ts'), 0o755);
  }), /Protection changed/);
  assert.equal(inspectWorkspace(space, 'read').valid, false);
  assert.throws(() => cleanupWorkspace(space));
});

test('reject tracked edits, deletes, renames, unsafe links and modes, staged files and unexpected commits', t => {
  const root = checkout(t);
  const space = createWorkspace(root);
  const { tree } = space;
  const path = join(tree, probeFile);
  const writer = join(tree, 'sample/writer.ts');
  const moved = join(tree, 'renamed.ts');
  writeFileSync(path, probeTest);
  assert.equal(inspectWorkspace(space, 'edit').valid, true);
  assert.equal(inspectWorkspace(space, 'read').valid, false);
  writeFileSync(writer, 'unauthorized');
  assert.equal(inspectWorkspace(space, 'edit').valid, false);
  renameSync(writer, moved);
  assert.equal(inspectWorkspace(space, 'edit').valid, false);
  unlinkSync(moved);
  assert.equal(inspectWorkspace(space, 'edit').valid, false);
  writeFileSync(writer, 'unchanged');
  chmodSync(path, 0o755);
  assert.equal(inspectWorkspace(space, 'edit').valid, false);
  unlinkSync(path);
  symlinkSync(writer, path);
  assert.throws(() => inspectWorkspace(space, 'edit'), /Unsafe filesystem/);
  unlinkSync(path);
  writeFileSync(path, probeTest);
  git(tree, 'add', '--', probeFile);
  assert.equal(inspectWorkspace(space, 'edit').valid, false);
  git(tree, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Unexpected fixture commit');
  assert.notEqual(revision(tree), revision(root));
  assert.equal(inspectWorkspace(space, 'edit').valid, false);
  assert.throws(() => cleanupWorkspace(space, probeTest));
  assert.equal(primarySnapshot(root), space.primary);
});

test('successful read and edit fixtures verify and clean up without changing the dirty primary checkout', async t => {
  const root = checkout(t);
  git(root, 'add', '--', 'README.md');
  writeFileSync(join(root, 'README.md'), 'another unstaged edit');
  const before = primarySnapshot(root);
  for (const operation of ['read', 'edit'] as const) {
    const record = await probe(root, operation, undefined, runner('success'));
    assert.equal(record.validation, 'PASS', record.failure);
    assert.equal(record.cleaned, true);
    assert.equal(record.primaryUnchanged, true);
    assert.equal(record.outcome, 'completed');
    assert.deepEqual(record.usage, { input_tokens: 26, output_tokens: 14 });
    assert.deepEqual(record.changedFiles, operation === 'edit' ? [probeFile] : []);
    if (operation === 'edit') assert.equal(record.testPassed, true);
    else assert.equal(record.identityConfirmed, true);
    const directory = join(root, '.aftershock/repairs', record.operationId);
    assert.ok(!existsSync(join(directory, 'tree')));
    assert.ok(!existsSync(join(directory, 'repository.git')));
    const saved = readFileSync(join(directory, 'result.json'), 'utf8');
    assert.doesNotMatch(saved, /private-marker|session_id|final_text|HOME/);
    assert.deepEqual(JSON.parse(saved), JSON.parse(JSON.stringify(record)));
    assert.equal(primarySnapshot(root), before);
  }
});

test('untrusted tracked credential files block workspace creation and a changed primary blocks cleanup', t => {
  const root = checkout(t);
  const workspace = createWorkspace(root);
  writeFileSync(join(root, 'README.md'), 'later edit');
  assert.equal(inspectWorkspace(workspace, 'read').primaryUnchanged, false);
  assert.throws(() => cleanupWorkspace(workspace));
  writeFileSync(join(root, 'credentials.json'), 'synthetic');
  git(root, 'add', '--', 'credentials.json');
  git(root, 'commit', '-qm', 'Synthetic forbidden path');
  assert.throws(() => createWorkspace(root), /Unsafe tracked file/);
});

test('unauthorized changes and unreviewed generated source are held, not executed or discarded', async t => {
  const root = checkout(t);
  for (const [scenario, failure] of [['unsafe', 'verification'], ['unexpected', 'unexpected-change'], ['denied', 'permission']]) {
    const record = await probe(root, 'edit', undefined, runner(scenario));
    assert.equal(record.validation, 'HOLD');
    assert.equal(record.failure, failure);
    assert.equal(record.cleaned, false);
    const directory = join(root, '.aftershock/repairs', record.operationId);
    assert.ok(existsSync(join(directory, 'tree')));
    assert.doesNotMatch(readFileSync(join(directory, 'result.json'), 'utf8'), /private-marker/);
  }
});
