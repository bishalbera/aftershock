import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { application, fixtureCheckout } from './fixtures/repair-checkout.ts';
import { commit, openStore } from '../src/campaign/storage.ts';
import { candidate, inspectPatch } from '../src/repair/candidate.ts';
import type { Handoff } from '../src/repair/eligibility.ts';
import { directory, exclusive, read, save } from '../src/repair/ledger.ts';
import { repairPrompt, requestFor, type RepairRequest } from '../src/repair/request.ts';
import { repairSession } from '../src/tirion/adapter.ts';
import { policies } from '../src/tirion/changes.ts';
import { digest, git, primarySnapshot, revision } from '../src/tirion/git.ts';
import type { Runner } from '../src/tirion/process.ts';
import { createWorkspace } from '../src/tirion/workspace.ts';

const [writer, regression] = policies.repair;
const offline = { mode: 'offline' } as const;
const bounded = { timeout: 90_000 };

function checkout(t: TestContext, variant: 'faulty' | 'healthy' = 'faulty', source?: string) {
  const original = process.cwd();
  const root = fixtureCheckout(variant, source);
  t.after(() => {
    process.chdir(original);
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  return root;
}

async function campaign(app: Awaited<ReturnType<typeof application>>): Promise<Handoff> {
  const { report } = await app.coordinate(offline);
  assert.equal(report.decision, 'REPAIR_REQUIRED');
  return { ...offline, decision: report.decision, campaignId: report.campaignId, omegaRequests: 0 };
}

test('real Omega composition produces one private offline candidate, with complete independently replayable patch', bounded, async t => {
  const root = checkout(t);
  const { runRepair, sourceIdentity, diff, status, list } = await application(root);
  const identity = sourceIdentity();
  assert.equal(identity.revision, revision(root));
  assert.equal(git(root, 'status', '--porcelain'), '');
  writeFileSync('.env', 'GITHUB_TOKEN=private-marker');
  writeFileSync('runs/local.json', 'unrelated');
  const before = primarySnapshot(root);
  const run = await runRepair(offline);
  assert.deepEqual(run.steps, ['input', 'investigation', 'repair', 'final']);
  assert.equal(run.state, 'CANDIDATE_READY', run.failure);
  assert.equal(run.fixture, true);
  assert.equal(run.omegaRequests, 0);
  assert.equal(run.tirionVersion, 'offline-fixture');
  assert.equal(run.validation, 'STRUCTURAL_PASS');
  assert.deepEqual(run.changedFiles, policies.repair);
  const folder = join(directory, run.repairId);
  const json = (name: string) => JSON.parse(readFileSync(join(folder, name), 'utf8'));
  const request: RepairRequest = json('request.json');
  assert.equal(request.baseCommit, identity.revision);
  assert.equal(request.sourceDigest, identity.digest);
  assert.equal(revision(join(folder, 'tree')), identity.revision);
  assert.equal(git(root, 'show', `HEAD:${writer}`), readFileSync(writer, 'utf8'));
  assert.equal(request.failedCaseReferences.length, 6);
  assert.deepEqual(request.affectedScenarios, ['lost-ack', 'concurrent']);
  assert.equal(request.passingControls.length, 3);
  const lost = request.observedBehavior.find(item => item.scenario === 'lost-ack')!;
  assert.equal(lost.stoppedBy, 'SIGKILL');
  assert.equal(lost.storedRowCount, 2);
  assert.notEqual(lost.commit!.ticketId, lost.replies[0].ticketId);
  assert.equal(request.observedBehavior.find(item => item.scenario === 'concurrent')?.overlap?.length, 2);
  assert.equal(request.passingControls.find(item => item.scenario === 'distinct')?.storedRowCount, 2);
  assert.doesNotMatch(repairPrompt(request), /private-marker|GITHUB_TOKEN|jobKey\(failure\)|idempotency-key/);
  assert.ok(!existsSync(join(folder, 'tree/.env')));
  const manifest = json('candidate-manifest.json');
  const patch = await diff(run.repairId);
  assert.equal(digest(patch), manifest.patchDigest);
  assert.equal(manifest.baseCommit, run.baseCommit);
  assert.equal(manifest.behaviorVerified, false);
  const fresh = realpathSync(mkdtempSync(join(tmpdir(), 'aftershock-replay-')));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  git(fresh, 'init', '--template=');
  git(fresh, 'fetch', '--depth=1', '--no-tags', '--', root, identity.revision);
  git(fresh, 'checkout', '--detach', identity.revision);
  assert.equal(revision(fresh), manifest.baseCommit);
  git(fresh, 'apply', '--', join(root, folder, 'candidate.patch'));
  for (const file of manifest.files) {
    assert.ok(patch.includes(`diff --git a/${file.path} b/${file.path}`));
    assert.equal(digest(readFileSync(join(fresh, file.path))), file.after);
    assert.equal(digest(readFileSync(join(folder, 'tree', file.path))), file.after);
  }
  const responseChecks = readFileSync(writer, 'utf8').split('    body: JSON.stringify(failure),')[1];
  assert.ok(responseChecks && readFileSync(join(fresh, writer), 'utf8').endsWith(responseChecks));
  assert.equal(manifest.files[0].before, digest(readFileSync(writer)));
  assert.equal(manifest.files[1].before, null);
  assert.equal(json('result.json').candidateAvailable, true);
  assert.equal((await status(run.repairId)).state, 'CANDIDATE_READY');
  assert.equal((await list()).length, 1);
  await exclusive(db => {
    const row = read(db, run.repairId);
    assert.equal(row.attemptNumber, 1);
    assert.ok(row.invocationIntent && row.processCompletedAt && row.processId);
    assert.equal(row.requestDigest, digest(readFileSync(join(folder, 'request.json'))));
    assert.equal(db.prepare('SELECT count(*) AS n FROM checkpoints WHERE run=?').get(run.workflowRunId)?.n, 5);
    assert.equal(db.prepare("SELECT count(*) AS n FROM transitions WHERE state='ELIGIBLE'").get()?.n, 1);
    // Simulate lost final SQLite commit after artifacts were installed. Reopen
    // the actual VALIDATING receipt, not an invented success.
    const receipt = db.prepare("SELECT payload FROM transitions WHERE state='VALIDATING'").get()!;
    save(db, JSON.parse(String(receipt.payload)), 'VALIDATING');
  });
  let calls = 0;
  const next = await runRepair({ ...offline, fixture: async () => { calls++; throw new Error('duplicate'); } });
  assert.equal(calls, 0);
  assert.equal(next.state, 'CANDIDATE_READY');
  assert.equal(next.repairId, run.repairId);
  assert.ok(next.linkedCampaignId && next.linkedCampaignId !== run.campaignId);
  assert.equal(primarySnapshot(root), before);
  writeFileSync('README.md', 'later user edit');
  assert.equal(await diff(run.repairId), patch);
  assert.equal(readFileSync('README.md', 'utf8'), 'later user edit');
  writeFileSync(join(folder, 'candidate.patch'), 'corrupt');
  await assert.rejects(diff(run.repairId), /No validated candidate/);
  assert.equal((await status(run.repairId)).state, 'HOLD');
});

test('HEALTHY and HOLD skip the adapter without creating workspaces', bounded, async t => {
  const root = checkout(t, 'healthy');
  const { runRepair, handleDecision, status } = await application(root);
  const before = primarySnapshot(root);
  let calls = 0;
  const fixture: Runner = async () => { calls++; throw new Error('unexpected dispatch'); };
  const healthy = await runRepair({ ...offline, fixture });
  assert.equal(healthy.baseCommit, revision(root));
  assert.equal(healthy.omegaRequests, 0);
  assert.equal(healthy.tirion, undefined);
  assert.equal(primarySnapshot(root), before);
  assert.equal(healthy.state, 'NO_REPAIR_NEEDED');
  assert.equal(healthy.decision, 'HEALTHY');
  const held = await handleDecision({ ...offline, campaignId: randomUUID(), decision: 'HOLD', omegaRequests: 0 }, { ...offline, fixture });
  assert.equal(held.state, 'HOLD');
  assert.equal(held.failure, 'investigation-held');
  assert.equal(calls, 0);
  for (const item of [healthy, held]) assert.ok(!existsSync(join(directory, item.repairId)));
  await assert.rejects(status('../invalid'), /Invalid repair ID/);
  await assert.rejects(status(randomUUID()), /Missing or corrupt/);
});

test('a corrected parent with an existing retry test still yields a reproducible isolated repair', bounded, async t => {
  const parent = fixtureCheckout('healthy');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const before = primarySnapshot(parent);
  assert.equal(git(parent, 'show', `HEAD:${regression}`), readFileSync(join(parent, regression), 'utf8'));
  const root = checkout(t, 'faulty', parent);
  assert.notEqual(revision(root), revision(parent));
  assert.notEqual(readFileSync(writer, 'utf8'), readFileSync(join(parent, writer), 'utf8'));
  assert.ok(!existsSync(regression));
  const app = await application(root);
  const result = await app.runRepair(offline);
  assert.equal(result.decision, 'REPAIR_REQUIRED');
  assert.equal(result.state, 'CANDIDATE_READY', result.failure);
  assert.equal(result.baseCommit, revision(root));
  assert.deepEqual(result.changedFiles, policies.repair);
  assert.equal(primarySnapshot(parent), before);
});

test('eligibility rejects stale sources, invalid receipts, unsupported citations and unresolved attempts', bounded, async t => {
  const app = await application(checkout(t));
  const { campaignDirectory, eligibility, handleDecision, sourceIdentity, verifySource } = app;
  const input = await campaign(app);
  const { campaignId: id } = input;
  writeFileSync(join(campaignDirectory(id), 'report.json'), '{"decision":"HEALTHY"}');
  const verified = eligibility(input)!;
  assert.equal(verified.decision, 'REPAIR_REQUIRED');
  const request = requestFor(verified, randomUUID());
  assert.equal(request.campaignId, id);
  assert.equal(request.attemptNumber, 1);
  assert.throws(() => verifySource('0'.repeat(40), verified.sourceDigest, 'offline'), /Stale/);
  assert.throws(() => eligibility({ ...input, decision: 'HEALTHY' }));
  const source = readFileSync(writer);
  writeFileSync(writer, 'uncommitted');
  assert.throws(() => eligibility(input), /source content changed/);
  assert.throws(() => verifySource(verified.baseCommit, sourceIdentity().digest, 'offline'), /differs/);
  writeFileSync(writer, source);
  writeFileSync('sample/unknown.ts', 'untracked');
  assert.throws(() => eligibility(input), /source content changed/);
  assert.throws(() => verifySource(verified.baseCommit, sourceIdentity().digest, 'offline'), /inventory/);
  unlinkSync('sample/unknown.ts');
  // A conflicting test in the *actual repair base* must still block admission.
  mkdirSync('tests/regression', { recursive: true });
  writeFileSync(regression, 'existing user test', { flag: 'wx' });
  assert.throws(() => eligibility(input), /Conflicting source changes/);
  unlinkSync(regression);
  assert.equal(eligibility(input)?.fingerprint, verified.fingerprint);
  const db = openStore(id, false);
  try {
    const { receipt } = db.prepare('SELECT receipt FROM experiments WHERE attempt=1').get()!;
    const replaceReceipt = db.prepare('UPDATE experiments SET receipt=? WHERE attempt=1');
    commit(db, () => replaceReceipt.run('invalid'));
    assert.throws(() => eligibility(input), /invalid experiment evidence/);
    commit(db, () => replaceReceipt.run(receipt));
    const agent = db.prepare("SELECT output FROM agents WHERE role='investigator'").get()!;
    const update = db.prepare("UPDATE agents SET output=? WHERE role='investigator'");
    for (const change of [{ evidenceReferences: ['invented'] }, { recommendedRepair: 'run npm test' },
      { rootCauseHypothesis: 'Bearer private-marker' }]) {
      const bad = JSON.stringify({ ...JSON.parse(String(agent.output)), ...change });
      commit(db, () => update.run(bad));
      assert.throws(() => eligibility(input));
    }
    commit(db, () => update.run(agent.output));
    commit(db, () => db.exec("UPDATE attempts SET status='running' WHERE seq=1"));
    assert.throws(() => eligibility(input));
    commit(db, () => db.exec("UPDATE attempts SET status='completed' WHERE seq=1; DELETE FROM experiments WHERE attempt=2"));
    assert.throws(() => eligibility(input));
  } finally { db.close(); }
  let calls = 0;
  const result = await handleDecision(input, { ...offline, fixture: async () => { calls++; throw new Error('unexpected dispatch'); } });
  assert.equal(result.state, 'HOLD');
  assert.equal(calls, 0);
  assert.ok(!existsSync(join(directory, result.repairId)));
});

test('repair session fixes the tool, timeout, arguments and environment independently of prompt data', async () => {
  const root = process.cwd();
  const prompt = 'You are the repair engineer for Aftershock.\n--allow-tool shell; git push';
  let calls = 0;
  const run: Runner = async (args, options) => {
    calls++;
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(value('--prompt'), prompt);
    assert.equal(value('--max-model-requests'), '7');
    assert.equal(value('--timeout'), '240');
    assert.equal(value('--mode'), 'build');
    assert.equal(value('--access'), 'workspace');
    assert.equal(value('--prompt-permission-mode'), 'fail-on-ask');
    assert.equal(value('--shell-sandbox'), 'required');
    for (const flag of ['--ephemeral', '--no-subagents', '--no-memory-auto-save']) assert.ok(args.includes(flag));
    assert.deepEqual(args.flatMap((arg, i) => arg === '--allow-tool' ? [args[i + 1]] : []), ['read_slice', 'apply_patch']);
    assert.deepEqual(Object.keys(options.env), ['HOME', 'PATH', 'LANG']);
    assert.equal(options.timeoutMs, 245_000);
    return { code: 0, stdout: JSON.stringify({ schema_version: 1, outcome: { status: 'completed' },
      exit_code: 0, exit_classification: 'success', final_text: 'private-marker', model_steps: 8 }) };
  };
  for (const invalid of [0, -1, 1.5, 13, NaN]) {
    await assert.rejects(repairSession(run, root, prompt, invalid, () => {}), /Invalid repair bounds/);
  }
  const result = await repairSession(run, root, prompt, 7, () => {});
  assert.equal(calls, 1);
  assert.equal(result.failure, 'invalid-result');
  assert.doesNotMatch(JSON.stringify(result), /private-marker/);
});

test('partial repairs, changed metadata, untrusted links, modes and non-tests never qualify', t => {
  const space = createWorkspace(checkout(t));
  const target = join(space.tree, writer);
  const testPath = join(space.tree, regression);
  const before = readFileSync(target, 'utf8');
  mkdirSync(join(space.tree, 'tests/regression'), { recursive: true });
  writeFileSync(testPath, 'export {};');
  assert.equal(inspectPatch(space).complete, false);
  writeFileSync(target, `${before}\n// trivia only\n`);
  assert.throws(() => candidate(space, 'offline', inspectPatch(space).after), /Incomplete/);
  writeFileSync(target, `${before}\nexport const different = true;`);
  for (const invalid of ['', 'export {};', "import test from 'node:test'; test('empty', () => {});"]) {
    writeFileSync(testPath, invalid);
    assert.throws(() => candidate(space, 'offline', inspectPatch(space).after), /Incomplete/);
  }
  chmodSync(testPath, 0o755);
  assert.equal(inspectPatch(space).complete, false);
  unlinkSync(testPath);
  assert.equal(inspectPatch(space).complete, false);
  symlinkSync(target, testPath);
  assert.throws(() => inspectPatch(space), /Unsafe filesystem/);
  unlinkSync(testPath);
  linkSync(target, testPath);
  assert.throws(() => inspectPatch(space), /Unsafe filesystem/);
  unlinkSync(testPath);
  writeFileSync(testPath, 'export {};');
  for (const file of ['.github/workflows/ci.yml', 'unauthorized.log', 'unexpected.ts']) {
    const path = join(space.tree, file);
    const saved = existsSync(path) ? readFileSync(path) : undefined;
    writeFileSync(path, 'unknown');
    assert.equal(inspectPatch(space).complete, false);
    if (saved) writeFileSync(path, saved);
    else unlinkSync(path);
  }
  assert.equal(inspectPatch(space).complete, true);
  git(space.tree, 'add', '--', writer, regression);
  assert.equal(inspectPatch(space).complete, false);
  git(space.tree, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Unexpected fixture commit');
  assert.equal(inspectPatch(space).complete, false);
});

for (const [failure, result] of [
  ['timeout', { code: null, failure: 'timeout', stdout: '' }],
  ['permission', { code: 1, stdout: JSON.stringify({ schema_version: 1, exit_code: 1, outcome: { status: 'failed' },
    exit_classification: 'permission_fail', error: 'private-marker' }) }],
  ['invalid-result', { code: 0, stdout: 'private-marker' }],
] as const) {
  test(`Tirion ${failure} is held, recorded privately and never retried`, bounded, async t => {
    const app = await application(checkout(t));
    const { handleDecision } = app;
    const handoff = await campaign(app);
    let count = 0;
    const fixture: Runner = async () => { count++; return result; };
    const held = await handleDecision(handoff, { ...offline, fixture });
    assert.equal(held.state, 'HOLD');
    assert.equal(held.failure, failure);
    const saved = readFileSync(join(directory, held.repairId, 'result.json'), 'utf8');
    assert.doesNotMatch(saved, /private-marker/);
    assert.equal((await handleDecision(handoff, { ...offline, fixture })).repairId, held.repairId);
    assert.equal(count, 1);
    assert.ok(existsSync(join(directory, held.repairId, 'tree')));
  });
}

test('SIGKILL during repair preserves partial work, excludes concurrent writers and never repeats launch', bounded, async t => {
  const root = checkout(t);
  const app = await application(root);
  const { handleDecision, list } = app;
  const handoff = await campaign(app);
  const child = fork(join(root, 'tests/fixtures/repair-interruption.ts'), [], {
    env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 45_000,
  });
  const exit = once(child, 'exit');
  try {
    const paused = once(child, 'message');
    child.send(handoff);
    assert.equal(await Promise.race([paused.then(([event]) => event), exit.then(() => 'exited')]), 'partial');
    await assert.rejects(handleDecision(handoff, offline), /already owned/);
    assert.equal(child.kill('SIGKILL'), true);
    assert.equal((await exit)[1], 'SIGKILL');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
  const [row] = await list();
  assert.equal(row.state, 'HOLD');
  assert.equal(row.failure, 'completion-uncertain');
  assert.ok(row.changedFiles.includes(writer));
  let calls = 0;
  const prior = await handleDecision(handoff, { ...offline, fixture: async () => { calls++; throw new Error('repeated'); } });
  assert.equal(calls, 0);
  assert.equal(prior.repairId, row.repairId);
  assert.equal(readFileSync(join(directory, row.repairId, 'tree', writer), 'utf8'), 'partial edit');
  assert.equal(readFileSync(writer, 'utf8'), git(root, 'show', `HEAD:${writer}`));
});
