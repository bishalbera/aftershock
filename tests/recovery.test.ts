import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { coordinate } from '../src/campaign/coordinator.ts';
import { demonstrate, runChild } from '../src/campaign/demo.ts';
import { campaignDirectory, hash, Hold, sourceIdentity } from '../src/campaign/identity.ts';
import { Ledger } from '../src/campaign/ledger.ts';
import { restore } from '../src/campaign/restore.ts';
import { inspect, listCampaigns } from '../src/campaign/status.ts';
import { commit, openStore } from '../src/campaign/storage.ts';
import { fixturePlan } from '../src/omega/fixtures.ts';
import type { Report } from '../src/omega/workflow.ts';

const original = process.cwd();
const cli = fileURLToPath(new URL('../scripts/investigate.ts', import.meta.url));
const bounded = { timeout: 90_000 };
let temporary: string;
// Node isolates each test file in a separate process. Each case has its own
// campaign root, even when the suite runs alongside other investigation tests.
beforeEach(() => {
  temporary = mkdtempSync(join(tmpdir(), 'aftershock-recovery-'));
  process.chdir(temporary);
});
afterEach(() => {
  process.chdir(original);
  rmSync(temporary, { recursive: true, force: true });
});

test('revision and source digest are stable with an empty or untrusted parent PATH', t => {
  const expected = sourceIdentity();
  assert.match(expected.revision, /^[a-f0-9]{40}$/);
  const originalEnv = process.env;
  t.after(() => { process.env = originalEnv; });

  process.env = { ...originalEnv, PATH: '' };
  assert.deepEqual(sourceIdentity(), expected);

  // A PATH lookup would select a program that exits without reporting HEAD.
  symlinkSync('/usr/bin/true', join(temporary, 'git'));
  process.env = { ...originalEnv, PATH: temporary, GIT_DIR: join(temporary, 'missing') };
  assert.deepEqual(sourceIdentity(), expected);
});

function report(id: string): Report {
  return JSON.parse(readFileSync(join(campaignDirectory(id), 'report.json'), 'utf8'));
}

function agents(id: string) {
  const db = openStore(id, false, true);
  try {
    return db.prepare('SELECT * FROM agents ORDER BY rowid').all();
  } finally {
    db.close();
  }
}

test('real fourth-checkpoint kill resumes only the five remaining experiments and safely exports', bounded, async () => {
  const demo = await demonstrate(true);
  const id = demo.campaignId;
  assert.deepEqual(listCampaigns(), [id]);
  const status = await promisify(execFile)(process.execPath, [cli, 'status', id], { timeout: 15_000 });
  assert.equal(JSON.parse(status.stdout).recoveries, 1);
  assert.doesNotMatch(status.stdout, /\.sqlite|\.aftershock|PRIVATE_VALUE|traceId|receipt/);
  assert.equal(demo.terminationSignal, 'SIGKILL');
  assert.ok(Number.isSafeInteger(demo.interruptedPid) && demo.interruptedPid > 0);
  assert.equal(demo.completedBefore.length, 4);
  assert.deepEqual(demo.recoveredCases, demo.completedBefore);
  assert.equal(demo.newlyExecuted.length, 5);
  assert.deepEqual(demo.repeatedCompleted, []);
  assert.deepEqual(demo.repeatedAgents, []);
  assert.equal(demo.requestsBefore + demo.requestsAfter, 0);
  assert.deepEqual(report(id).workflowRunIds, [demo.originalRunId, ...demo.resumedRunIds]);
  assert.equal(new Set(report(id).workflowRunIds).size, 2);
  assert.equal(new Set(report(id).steps).size, 17);
  assert.notEqual(demo.decision, 'HOLD');
  const exported = readFileSync(join('runs', 'recoveries', `${id}.json`), 'utf8');
  assert.deepEqual(JSON.parse(exported), demo);
  assert.doesNotMatch(exported, /\.sqlite|\.env|\.aftershock|api_key|authorization|private-marker|traceId|token/i);
  const dbPath = join(campaignDirectory(id), 'campaign.sqlite');
  const before = readFileSync(dbPath);
  await assert.rejects(coordinate({ id }), /terminal and read-only/);
  assert.deepEqual(readFileSync(dbPath), before);
  assert.ok(!existsSync(join(campaignDirectory(id), 'scratch')));
});

test('keyed worker: fresh processes restore both agent checkpoints and keep metrics across three Omega IDs', bounded, async () => {
  const first = await runChild({ worker: 'keyed', stop: 'checkpoint:planner' });
  const id = first.campaignId;
  await assert.rejects(coordinate({ id, worker: 'faulty' }), /model changed/);
  const planner = agents(id);
  assert.equal(planner.length, 1);
  assert.equal(inspect(id).completed, 0);
  await runChild({ id, worker: 'keyed', stop: 'checkpoint:investigator' });
  const both = agents(id);
  assert.deepEqual(both[0], planner[0]);
  assert.equal(both.length, 2);
  assert.equal(inspect(id).completed, 9);
  await runChild({ id, worker: 'keyed' });
  const final = inspect(id);
  assert.equal(final.decision, 'HEALTHY');
  assert.equal(final.attempts.length, 9);
  assert.equal(new Set(final.runs).size, 3);
  assert.equal(final.recoveries, 2);
  assert.deepEqual(agents(id), both);
  assert.deepEqual(report(id).agents, both.map(a => JSON.parse(String(a.metric))));
});

test('faulty worker: reconcile an answer and case receipt committed before their Omega checkpoints', bounded, async () => {
  const worker = 'faulty';
  const { campaignId: id } = await runChild({ worker, stop: 'agent:planner' });
  const planner = agents(id)[0];
  await runChild({ id, worker, stop: 'receipt:lost-ack-4' });
  const before = inspect(id);
  assert.equal(before.completed, 4);
  assert.equal(before.checkpoints, 6);
  await runChild({ id, worker, stop: 'agent:investigator' });
  const saved = agents(id);
  assert.deepEqual(saved[0], planner);
  await runChild({ id, worker });
  const after = inspect(id);
  assert.equal(after.decision, 'REPAIR_REQUIRED');
  assert.equal(after.attempts.length, 9);
  assert.deepEqual(after.receipts.slice(0, 4), before.receipts);
  assert.deepEqual(agents(id), saved);
  assert.equal(new Set(after.runs).size, 4);
  assert.equal(report(id).trials.length, 9);
});

test('a crash with a real inbox running retries only the unfinished attempt; concurrent resume is rejected', bounded, async () => {
  const paused = await runChild({ stop: 'running:lost-ack-2' }, async id => {
    const live = inspect(id);
    assert.equal(live.status, 'running');
    assert.equal(live.completed, 1);
    assert.equal(live.attempts.length, 2);
    await assert.rejects(runChild({ id }), /already owned/);
  });
  assert.equal(paused.type, 'paused');
  const id = paused.campaignId;
  assert.equal(inspect(id).status, 'interrupted');
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'resume', id], {
    env: { PRIVATE_VALUE: 'private-marker' }, timeout: 45_000,
  });
  assert.doesNotMatch(stdout, /private-marker|\.sqlite|\.aftershock/);
  const after = inspect(id);
  assert.deepEqual(after.interrupted, ['lost-ack-2']);
  assert.equal(after.attempts.length, 10);
  assert.equal(after.attempts.filter(name => name === 'lost-ack-2').length, 2);
  assert.equal(after.completed, 9);
  assert.equal(after.remaining, 0);
  assert.ok(!existsSync(join(campaignDirectory(id), 'scratch')));
});

test('corruption, missing records, source changes and incompatible modes stop recovery before dispatch', bounded, async () => {
  const { campaignId: id } = await runChild({ stop: 'checkpoint:case_4' });
  await assert.rejects(coordinate({ id, mode: 'live' }), /Incompatible campaign mode/);
  const db = openStore(id, false);
  try {
    function checkChange(sql: string, expected: RegExp) {
      db.exec('BEGIN');
      try {
        db.exec(sql);
        assert.throws(() => restore(db, id, 'offline', 'offline'), expected);
      } finally {
        db.exec('ROLLBACK');
      }
    }
    checkChange("UPDATE checkpoints SET payload='corrupt' WHERE seq=7", /Corrupt Omega checkpoint/);
    checkChange("UPDATE campaign SET version='old'", /Incompatible workflow/);
    checkChange("UPDATE campaign SET digest='changed'", /source content changed/);
    checkChange("UPDATE campaign SET revision='other'", /revision/);
    checkChange("UPDATE campaign SET input='{}'", /input/);
    checkChange("UPDATE campaign SET mode='live'", /Execution mode/);
    checkChange('DELETE FROM steps WHERE node=\'planner\'', /Missing or altered/);
    checkChange('DELETE FROM checkpoints WHERE seq=7', /Missing or altered/);
    checkChange('DELETE FROM agents', /Missing or altered/);
    checkChange('DELETE FROM experiments WHERE attempt=4', /Missing or altered/);
    checkChange("UPDATE experiments SET result='{}'", /Missing or altered/);
    // Even a self-consistent manifest cannot replace required receipt evidence.
    commit(db, () => db.exec('DELETE FROM experiments WHERE attempt=4'));
  } finally {
    db.close();
  }
  await assert.rejects(coordinate({ id }), /Missing case receipts/);
  assert.equal(inspect(id).runs.length, 1);
});

test('durable billable reservations survive reopen and unknown completion blocks a retry', bounded, async () => {
  const { campaignId: id } = await runChild({ stop: 'checkpoint:input' });
  const before = inspect(id);
  const model = hash('anthropic:offline-budget-test');
  // Exercise only the SQLite reservation boundary. No provider is constructed.
  const db = openStore(id, false);
  try {
    commit(db, () => db.prepare("UPDATE campaign SET mode='live', model=?").run(model));
    const ledger = new Ledger(db, id, 'unused', restore(db, id, 'live', model));
    ledger.link('offline-budget-simulation');
    ledger.beginAgent('planner', true);
    assert.throws(() => ledger.beginAgent('planner', true), /UNIQUE/);
    await ledger.finishAgent({ role: 'planner', requests: 1, durationMs: 123, tokens: { inputTokens: 20 } }, JSON.stringify(fixturePlan));
  } finally {
    db.close();
  }
  const resumed = openStore(id, false);
  try {
    const prior = restore(resumed, id, 'live', model);
    assert.equal(prior.agents[0].metric.tokens?.inputTokens, 20);
    assert.equal(prior.agents[0].metric.durationMs, 123);
    const continued = new Ledger(resumed, id, 'unused', prior);
    continued.link('offline-second-simulation');
    assert.throws(() => continued.beginAgent('planner', true), /UNIQUE/);
    continued.beginAgent('investigator', true);
    assert.throws(() => continued.beginAgent('investigator', true), /UNIQUE/);
  } finally {
    resumed.close();
  }
  assert.equal(before.modelRequests, 0);
  assert.equal(inspect(id).modelRequests, 2);
  assert.equal(inspect(id).decision, 'HOLD');
  await assert.rejects(coordinate({ id }), /Unknown model request completion/);
  const final = openStore(id, false, true);
  try {
    assert.throws(() => restore(final, id, 'live', model), /Unknown model request completion/);
  } finally {
    final.close();
  }
});

test('invalid IDs, symlink escapes, missing and B.2 campaigns cannot start or overwrite state', bounded, async () => {
  for (const id of ['..', '../outside', '', randomUUID() + '/other', randomUUID()]) {
    await assert.rejects(coordinate({ id }), Hold);
  }
  assert.deepEqual(listCampaigns(), []);
  const legacy = randomUUID();
  const directory = campaignDirectory(legacy, true);
  assert.throws(() => campaignDirectory(legacy, true));
  await assert.rejects(coordinate({ id: legacy }), /Historical B.2/);
  assert.ok(!existsSync(join(directory, 'campaign.sqlite')));
  const escaped = randomUUID();
  mkdirSync('outside');
  symlinkSync(join(temporary, 'outside'), join('.aftershock', escaped), 'dir');
  await assert.rejects(coordinate({ id: escaped }), /unsafe campaign directory/);
  symlinkSync(join(temporary, 'outside'), join(directory, 'campaign.sqlite'));
  assert.throws(() => inspect(legacy), /Unsafe campaign database/);
});
