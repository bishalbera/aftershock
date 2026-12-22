import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appendObservation, commandScratch, createCommandScratch, readObservations } from '../src/repair/verification/command-scratch.ts';

function privateRoot(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aftershock-command-binding-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const observations = 'regression-observations.jsonl';

test('reject absent, out-of-workspace, shared, linked or replaced command scratch', t => {
  const root = privateRoot(t);
  const workspace = join(root, 'workspace');
  const other = join(root, 'other');
  mkdirSync(workspace, { mode: 0o700 });
  mkdirSync(other, { mode: 0o700 });
  const { path, binding } = createCommandScratch(workspace);
  assert.equal(commandScratch(binding, workspace).path, path);
  assert.throws(() => commandScratch(undefined, workspace), /binding/);
  assert.throws(() => commandScratch(binding.replace(/^command-[^:]+/, '../other'), workspace), /binding/);
  assert.throws(() => commandScratch(binding, other), /binding/);
  const alias = join(root, 'alias');
  symlinkSync(workspace, alias);
  assert.throws(() => commandScratch(binding, alias), /directory/);
  chmodSync(workspace, 0o750);
  assert.throws(() => commandScratch(binding, workspace), /directory/);
  chmodSync(workspace, 0o700);
  chmodSync(path, 0o755);
  assert.throws(() => commandScratch(binding, workspace), /directory/);
  chmodSync(path, 0o700);
  const saved = join(root, 'moved');
  renameSync(path, saved);
  assert.throws(() => commandScratch(binding, workspace), /directory/);
  symlinkSync(saved, path);
  assert.throws(() => commandScratch(binding, workspace), /directory/);
  unlinkSync(path);
  mkdirSync(path, { mode: 0o700 });
  assert.throws(() => commandScratch(binding, workspace), /replaced/);
});

test('handoff uses only the exclusive private observation stream for the current command', t => {
  const workspace = privateRoot(t);
  const first = createCommandScratch(workspace);
  const second = createCommandScratch(workspace);
  const file = join(first.path, observations);
  const otherFile = join(second.path, observations);
  const entry = { name: 'fixture', result: { scenario: 'lost-ack' } };
  appendObservation(first.binding, entry, workspace);
  assert.deepEqual(readObservations(first.binding, workspace), [entry]);
  assert.deepEqual(readObservations(second.binding, workspace), []);

  const saved = join(first.path, 'saved');
  chmodSync(file, 0o640);
  assert.throws(() => readObservations(first.binding, workspace), /Unsafe observation stream/);
  chmodSync(file, 0o600);
  linkSync(file, saved);
  assert.throws(() => appendObservation(first.binding, entry, workspace), /Unsafe observation stream/);
  unlinkSync(saved);
  renameSync(file, saved);
  assert.throws(() => readObservations(first.binding, workspace), { code: 'ENOENT' });
  symlinkSync(otherFile, file);
  assert.throws(() => appendObservation(first.binding, entry, workspace), { code: 'ELOOP' });
  assert.throws(() => readObservations(first.binding, workspace), { code: 'ELOOP' });
  unlinkSync(file);
  writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  assert.throws(() => readObservations(first.binding, workspace), /Unsafe observation stream/);
  assert.deepEqual(readObservations(second.binding, workspace), []);
});
