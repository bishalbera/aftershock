import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { openStore } from '../src/campaign/storage.ts';
import { openArchive } from '../src/repair/verification/archive.ts';
import { exportVerification } from '../src/repair/verification/export.ts';
import { runVerification, verificationStatus } from '../src/repair/verification/workflow.ts';
import { digest, git, primarySnapshot, revision } from '../src/tirion/git.ts';
import { runBounded } from '../src/tirion/process.ts';
import { application, fixtureCheckout } from './fixtures/repair-checkout.ts';

test('C.3 resumes a historical fixture through two owned SIGKILL boundaries without repeating completed work', { timeout: 300_000 }, async t => {
  const current = process.cwd();
  const fixture = fixtureCheckout('faulty');
  t.after(() => { process.chdir(current); rmSync(fixture, { recursive: true, force: true }); });
  process.chdir(fixture);
  // The synthetic historical base predates this integration exercise. All its
  // other committed tests run, including decision unit tests, with no recursive
  // end-to-end suite. No production exclusion or skip is needed.
  git(fixture, 'rm', '--', 'tests/verification.test.ts');
  const commit = (message: string) => git(fixture, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
  commit('Historical fixture before verification integration exercise');
  const base = revision(fixture);
  const { runRepair } = await application(fixture);
  const repair = await runRepair({ mode: 'offline' });
  assert.equal(repair.state, 'CANDIDATE_READY', repair.failure ?? 'No candidate');
  assert.equal(repair.baseCommit, base);
  const privateFolder = join('.aftershock', 'repairs', repair.repairId);
  const patchFile = join(privateFolder, 'candidate.patch');
  const patchBytes = readFileSync(patchFile);
  const originals = ['candidate-manifest.json', 'result.json', 'workspace.json'].map(file => {
    const path = join(privateFolder, file);
    return { path, bytes: readFileSync(path) };
  });
  writeFileSync('README.md', 'Later controller revision');
  git(fixture, 'add', '--', 'README.md');
  commit('Newer fixture controller');
  assert.notEqual(revision(fixture), base);
  writeFileSync('.env', 'PRIVATE_FIXTURE_MARKER=do-not-copy');
  const primary = primarySnapshot(fixture);
  const c2State = [join('.aftershock', repair.campaignId, 'campaign.sqlite'), join('.aftershock', 'repairs', 'repairs.sqlite')]
    .map(path => ({ path, digest: digest(readFileSync(path)) }));

  const unreviewed = await runVerification(repair.repairId, { reviewedPatch: '0'.repeat(64) });
  assert.equal(unreviewed.verdict, 'HOLD');
  assert.match(unreviewed.reason, /No candidate code ran/);
  assert.deepEqual(unreviewed.commands, []);

  const reviewedPatch = digest(patchBytes);
  const dbPath = join('.aftershock', 'verifications', 'v2', repair.repairId, 'verification.sqlite');
  function snapshot() {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const receipts = db.prepare('SELECT phase,id FROM work JOIN completions ON attempt=work.seq ORDER BY work.seq').all();
      const checkpoint = db.prepare('SELECT payload FROM checkpoints ORDER BY seq DESC LIMIT 1').get();
      const nodes: string[] = checkpoint ? JSON.parse(String(checkpoint.payload)).completedNodeIds : [];
      return { receipts, nodes, work: db.prepare('SELECT phase,status FROM work ORDER BY seq').all() };
    } finally { db.close(); }
  }
  async function interrupt(stop: string, inspect: () => Promise<void>) {
    const child = fork(new URL('./fixtures/verification-child.ts', import.meta.url), [], {
      cwd: fixture, execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const exited = once(child, 'exit');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 100_000);
    try {
      const message = once(child, 'message');
      child.send({ id: repair.repairId, digest: reviewedPatch, stop });
      const [reply] = await Promise.race([message, exited]);
      assert.deepEqual(reply, { type: 'paused', point: stop });
      await inspect();
      assert.equal(child.kill('SIGKILL'), true);
      assert.deepEqual(await exited, [null, 'SIGKILL']);
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
  }
  await interrupt('receipt:baseline_lost_ack_3', async () => {
    const before = snapshot();
    assert.equal(before.receipts.at(-1)?.phase, 'baseline_lost_ack_3');
    assert.ok(!before.nodes.includes('baseline_lost_ack_3'));
    await assert.rejects(runVerification(repair.repairId, { reviewedPatch }), /already owned/);
    assert.throws(() => verificationStatus(repair.repairId), /incomplete/);
  });
  const beforeRestart = snapshot();
  await interrupt('attempt:baseline_lost_ack_4', async () => {
    const resumed = snapshot();
    assert.deepEqual(resumed.receipts, beforeRestart.receipts);
    assert.ok(resumed.nodes.includes('baseline_lost_ack_3'));
    assert.equal(resumed.work.at(-1)?.status, 'running');
  });

  const verified = await runVerification(repair.repairId, { reviewedPatch });
  assert.equal(verified.verdict, 'LOCAL_PASS', JSON.stringify(verified));
  assert.equal(verified.steps?.at(-1), 'final');
  assert.equal(verified.completions?.length, 22);
  assert.equal(verified.candidate?.base, base);
  assert.equal(verified.candidate?.campaignId, repair.campaignId);
  assert.equal(verified.candidate?.patchDigest, digest(patchBytes));
  assert.equal(verified.counts.baseline?.failed, 6);
  assert.equal(verified.counts.candidate?.passed, 9);
  assert.equal(verified.tests.baselineRegression?.counts.failed, 2);
  assert.deepEqual(verified.tests.baselineRegression?.named.map(test => test.attributed?.assertion),
    ['persisted-rows', 'overlap-row-count']);
  assert.equal(verified.tests.candidateRegression?.counts.passed, 2);
  assert.equal(verified.commands.find(command => command.name === 'typecheck')?.code, 0);
  assert.ok(verified.tests.suite?.counts.passed);
  assert.equal(verified.remoteApproval, false);
  assert.deepEqual(verificationStatus(repair.repairId), JSON.parse(JSON.stringify(verified)));
  const completed = snapshot();
  assert.deepEqual(completed.receipts.slice(0, beforeRestart.receipts.length), beforeRestart.receipts);
  assert.deepEqual(completed.work.filter(item => item.phase === 'baseline_lost_ack_4').map(item => item.status), ['interrupted', 'completed']);
  assert.equal(verified.recovery?.length, 3);
  assert.deepEqual(verified.recovery?.at(-1)?.interrupted, ['baseline_lost_ack_4']);
  assert.deepEqual(await runVerification(repair.repairId, { reviewedPatch, pause: async () => assert.fail('cached work reran') }),
    JSON.parse(JSON.stringify(verified)));
  assert.deepEqual(snapshot(), completed);
  const exported = exportVerification(verified);
  assert.equal(exported.fixture, true);
  assert.equal(exported.baseline.replay?.failed, 6);
  assert.equal(exported.candidate.replay?.passed, 9);
  assert.equal(exported.candidate.typecheck, 'PASS');
  assert.equal(exported.evidence.length, completed.receipts.length);
  assert.doesNotMatch(JSON.stringify(exported), /PRIVATE_FIXTURE_MARKER|\.aftershock|\.(?:sqlite|patch|ts)"|observations|command|prompt|ticketId/);
  const contaminated = structuredClone(verified);
  contaminated.commands[0].argv.push('/private/raw-traces/provider-key-secret');
  contaminated.tests.baselineRegression!.named[0].name = 'private-prompt-secret';
  assert.deepEqual(exportVerification(contaminated), exported);
  const script = fileURLToPath(new URL('../scripts/repair-verify.ts', import.meta.url));
  const cli = (argument: string) => runBounded(process.execPath, [script, 'status', repair.repairId, argument], {
    cwd: fixture, env: {}, timeoutMs: 15_000,
  });
  const printed = await cli('--export');
  assert.equal(printed.code, 0);
  assert.deepEqual(JSON.parse(printed.stdout), JSON.parse(JSON.stringify(exported)));
  // A stand-in for the old schema, not a new run of the live or fixture repair.
  const old = structuredClone(verified);
  old.verifierVersion = 1;
  delete old.policyVersion;
  delete old.completions;
  delete old.recovery;
  old.evidence = [];
  old.receipt = join('.aftershock', 'verifications', 'v1', repair.repairId, '1700000000000-11111111-1111-4111-8111-111111111111', 'receipt.json');
  mkdirSync(dirname(old.receipt), { recursive: true });
  writeFileSync(old.receipt, JSON.stringify({ report: old, checksum: digest(JSON.stringify(old)) }));
  const historical = await cli('--historical');
  assert.equal(historical.code, 1);
  assert.match(historical.stdout, /Historical v1 \(not a current-policy verdict\): LOCAL_PASS/);
  assert.throws(() => exportVerification(verificationStatus(repair.repairId, true)), /No current-policy summary/);
  for (const state of c2State) assert.equal(digest(readFileSync(state.path)), state.digest);
  t.diagnostic(JSON.stringify({ fixture: true, c2LedgersUnchanged: true, stops: ['SIGKILL after case receipt, before checkpoint', 'SIGKILL after attempt intent'],
    checkpointsBefore: beforeRestart.nodes.length, before: beforeRestart.receipts,
    after: completed.receipts.slice(0, beforeRestart.receipts.length), recovery: exported.recovery, verdict: exported.verdict }));
  assert.equal(primarySnapshot(fixture), primary);
  assert.ok(!existsSync('tests/regression/retry.test.ts'));
  for (const { path, bytes } of originals) assert.deepEqual(readFileSync(path), bytes);
  assert.equal(JSON.parse(readFileSync(originals[0].path, 'utf8')).behaviorVerified, false);

  writeFileSync(patchFile, 'tampered');
  await assert.rejects(runVerification(repair.repairId, { reviewedPatch }), /manifest, patch or file binding/);
  assert.throws(() => verificationStatus(repair.repairId), /manifest, patch or file binding/);
  writeFileSync(patchFile, patchBytes);
  const workspace = originals.find(file => file.path.endsWith('workspace.json'))!;
  const wrong = JSON.parse(workspace.bytes.toString('utf8'));
  wrong.initial.base = '0'.repeat(40);
  writeFileSync(workspace.path, JSON.stringify(wrong));
  await assert.rejects(runVerification(repair.repairId, { reviewedPatch }), /Workspace record changed/);
  writeFileSync(workspace.path, workspace.bytes);
  const journal = new DatabaseSync(dbPath);
  try {
    journal.exec("UPDATE completions SET payload='{}' WHERE id=(SELECT id FROM completions LIMIT 1)");
    await assert.rejects(runVerification(repair.repairId, { reviewedPatch }), /journal is missing or corrupt/);
    assert.throws(() => verificationStatus(repair.repairId), /journal or terminal receipt changed/);
  } finally { journal.close(); }
  const db = openStore(repair.campaignId, false);
  try { db.exec('DELETE FROM experiments WHERE attempt=(SELECT min(attempt) FROM experiments)'); }
  finally { db.close(); }
  assert.throws(() => openArchive(repair.repairId), /Missing or altered campaign records/);
  for (const { path, bytes } of originals) assert.deepEqual(readFileSync(path), bytes);
});
