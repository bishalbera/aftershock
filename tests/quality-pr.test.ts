import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { checkPrQuality } from '../src/quality/pr.ts';

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const repo = { full_name: 'bishalbera/aftershock' };
const pr = { number: 42, state: 'open', head: { sha, repo }, base: { ref: 'main', sha: other, repo } };
const link = 'https://sonarcloud.io/dashboard?id=bishalbera_aftershock&pullRequest=42';
const runs = ['SonarCloud Code Analysis', 'Tests and coverage', 'SonarQube'].map((name, i) => ({
  name, app: { slug: i === 0 ? 'sonarqubecloud' : 'github-actions' }, head_sha: sha,
  status: 'completed', conclusion: 'success', details_url: i === 0 ? link : undefined,
}));
const page = (check_runs: unknown[] = runs) => ({ total_count: check_runs.length, check_runs });

function read(...items: unknown[]) {
  const requests: Request[] = [];
  const result = checkPrQuality(42, sha, async (url, init) => {
    requests.push(new Request(url, init));
    const item = items[requests.length - 1];
    if (item instanceof Error) throw item;
    return item instanceof Response ? item : Response.json(item);
  });
  return { result, requests };
}

test('the Omega graph passes only the expected PR revision and reads fixed unauthenticated URLs', async () => {
  const { result, requests } = read(pr, page(), pr);
  const report = await result;
  assert.equal(report.verdict, 'PR_PASS');
  assert.equal(report.sonarQube, link);
  assert.deepEqual(report.checks, { 'SonarCloud Code Analysis': 'success', 'Tests and coverage': 'success', SonarQube: 'success' });
  assert.equal(report.baseSha, other);
  assert.deepEqual(report.steps, ['input', 'checks', 'decision', 'final']);
  const api = 'https://api.github.com/repos/bishalbera/aftershock';
  assert.deepEqual(requests.map(request => request.url), [
    `${api}/pulls/42`, `${api}/commits/${sha}/check-runs?filter=latest`, `${api}/pulls/42`,
  ]);
  for (const request of requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.get('authorization'), null);
  }
});

test('confirmed failure fails; the same check with a changed PR holds', async () => {
  const failed = page(runs.map(run => ({ ...run, conclusion: 'failure' })));
  const rejected = await read(pr, failed, pr).result;
  assert.equal(rejected.verdict, 'PR_FAIL');
  assert.equal(rejected.checks?.SonarQube, 'failure');
  assert.equal((await read(pr, page([{ ...runs[0], conclusion: 'failure' }, ...runs.slice(1)]), pr).result).verdict, 'PR_FAIL');
  for (const changed of [
    { ...pr, head: { ...pr.head, sha: other } }, { ...pr, base: { ...pr.base, sha } },
    { ...pr, state: 'closed' }, { ...pr, head: { ...pr.head, repo: { full_name: 'fork/aftershock' } } },
    { ...pr, base: { ...pr.base, ref: 'dev' } },
  ]) {
    const held = await read(pr, failed, changed).result;
    assert.equal(held.verdict, 'HOLD');
    assert.equal(held.checks, null);
  }
});

test('missing, duplicated, stale, unfinished, or incorrectly linked checks hold', async () => {
  for (const evidence of [
    page(runs.slice(1)), page([...runs, runs[1]]), { ...page(), total_count: 100 }, { check_runs: runs },
    ...[
      { status: 'in_progress' }, { conclusion: 'cancelled' }, { conclusion: null }, { head_sha: other },
      { app: { slug: 'github-actions' } }, { details_url: `${link}&pullRequest=17` },
      { details_url: link.replace('42', '17') }, { details_url: link.replace('bishalbera_aftershock', 'other') },
      { details_url: link.replace('sonarcloud.io', 'example.invalid') },
    ].map(change => page([{ ...runs[0], ...change }, ...runs.slice(1)])),
  ]) {
    const { result, requests } = read(pr, evidence, pr);
    assert.equal((await result).verdict, 'HOLD');
    assert.equal(requests.length, 3);
  }
});

test('invalid input and unavailable evidence hold without leaking text or retrying', async () => {
  const invalid = await checkPrQuality(42, 'private-marker', () => assert.fail('unexpected request'));
  assert.equal(invalid.verdict, 'HOLD');
  assert.equal(invalid.expectedSha, null);
  for (const error of [new DOMException('private-marker', 'TimeoutError'), new Response('private-marker', { status: 503 })]) {
    const { result, requests } = read(pr, error);
    const report = await result;
    assert.equal(report.verdict, 'HOLD');
    assert.doesNotMatch(JSON.stringify(report), /private-marker/);
    assert.equal(requests.length, 2);
  }
});

test('CLI rejects invalid arguments with safe JSON and nonzero status', () => {
  const run = spawnSync(process.execPath, ['scripts/quality-pr.ts', '42', 'private-marker'], { encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(JSON.parse(run.stdout).verdict, 'HOLD');
  assert.doesNotMatch(run.stdout + run.stderr, /private-marker/);
});
