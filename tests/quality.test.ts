import assert from 'node:assert/strict';
import test from 'node:test';
import { checkQuality } from '../src/quality/workflow.ts';
import { revision } from '../src/tirion/git.ts';

const sha = revision(process.cwd());
const stale = sha.replace(/^./, first => first === '0' ? '1' : '0');
const key = 'fixture+analysis/one=';
const date = '2026-02-20T12:13:14+0000';
const analysis = { key, date, revision: sha };
const latest = { analyses: [analysis] };
const security = { metricKey: 'new_security_rating', comparator: 'GT', errorThreshold: '1', status: 'OK', actualValue: '1' };
const coverage = { metricKey: 'coverage', comparator: 'LT', errorThreshold: '80', status: 'OK', actualValue: '95.2' };
const gate = { projectStatus: { status: 'OK', conditions: [security, coverage] } };

function responses(...items: (Response | Error)[]) {
  const requests: Request[] = [];
  const result = checkQuality(async (input, init) => {
    requests.push(new Request(input, init));
    const item = items[requests.length - 1];
    if (item instanceof Response) return item;
    throw item ?? new Error('unexpected request');
  });
  return { result, requests };
}

test('Omega reads and decides an exact main pass without approving an unpublished patch', async () => {
  const { result, requests } = responses(Response.json(latest), Response.json(gate));
  const report = await result;
  assert.equal(report.expectedSha, sha);
  assert.equal(report.analyzedSha, sha);
  assert.equal(report.analysisId, key);
  assert.equal(report.analysisDate, '2026-02-20T12:13:14.000Z');
  assert.ok(Number.isFinite(Date.parse(report.observedAt)));
  assert.equal(report.scope, 'main');
  assert.equal(report.verdict, 'MAIN_PASS');
  assert.equal(report.candidateGate, 'UNSCANNED');
  assert.deepEqual(report.steps, ['input', 'analysis', 'decision', 'final']);
  assert.deepEqual(report.conditions.map(({ scope }) => scope), ['new-code', 'overall']);
  assert.deepEqual(requests.map(request => request.url), [
    'https://sonarcloud.io/api/project_analyses/search?project=bishalbera_aftershock&ps=1',
    'https://sonarcloud.io/api/qualitygates/project_status?analysisId=fixture%2Banalysis%2Fone%3D',
  ]);
  for (const request of requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.get('authorization'), null);
    assert.equal(request.headers.get('cookie'), null);
  }
});

test('a confirmed failing new-code condition retains its metric, measured value and threshold without an issue list', async () => {
  const { result, requests } = responses(Response.json(latest), Response.json({ projectStatus: { status: 'ERROR',
    conditions: [{ ...security, status: 'ERROR', actualValue: '3', message: 'private-marker' }, coverage] } }));
  const report = await result;
  assert.equal(report.verdict, 'MAIN_FAIL');
  assert.deepEqual(report.conditions.filter(condition => condition.status === 'ERROR'), [{ scope: 'new-code',
    metric: 'new_security_rating', status: 'ERROR', comparator: 'GT', actualValue: '3', threshold: '1' }]);
  assert.equal(requests.length, 2);
  assert.match(report.nextAction, /independent reliability trials/);
  assert.equal(report.candidateGate, 'UNSCANNED');
  assert.doesNotMatch(JSON.stringify(report), /private-marker/);
});

test('stale main analysis cannot borrow its green gate; missing and ambiguous analyses also hold', async () => {
  for (const [data, problem, analyzedSha = null] of [
    [{ analyses: [{ ...analysis, revision: stale }] }, /different commit/, stale],
    [{ analyses: [] }, /No default-branch analysis/],
    [{ analyses: [analysis, analysis] }, /malformed/],
    [{ analyses: [{ ...analysis, date: undefined }] }, /malformed/],
    [{ analyses: [{ ...analysis, key: undefined }] }, /malformed/],
  ] as const) {
    const { requests, result } = responses(Response.json(data), Response.json(gate));
    const report = await result;
    assert.equal(report.verdict, 'HOLD');
    assert.match(report.problem!, problem);
    assert.equal(report.analyzedSha, analyzedSha);
    assert.deepEqual(report.conditions, []);
    assert.equal(requests.length, 1);
  }
});

test('unavailable, timed-out, oversized or malformed HTTP evidence holds without retries or raw diagnostics', async () => {
  for (const [response, problem] of [
    [new DOMException('private-marker', 'TimeoutError'), /timed out/],
    [new Response('private-marker', { status: 503 }), /HTTP 503/],
    [new Response(null, { status: 302, headers: { location: 'https://example.invalid' } }), /HTTP 302/],
    [new Response('{"private-marker"'), /malformed/],
    [new Response('x'.repeat(65_537)), /size limit/],
  ] as const) {
    const { requests, result } = responses(response);
    const report = await result;
    assert.equal(report.verdict, 'HOLD');
    assert.match(report.problem!, problem);
    assert.doesNotMatch(JSON.stringify(report), /private-marker|example\.invalid/);
    assert.equal(requests.length, 1);
  }
  for (const projectStatus of [
    { status: 'OK', conditions: [{ ...security, status: 'ERROR', actualValue: '3' }] },
    { status: 'ERROR', conditions: [security] },
    { status: 'OK', conditions: [{ ...security, actualValue: '\u001b[0m' }] },
    { status: 'OK', conditions: [security, security] },
    { status: 'NONE', conditions: [] },
  ]) {
    const { requests, result } = responses(Response.json(latest), Response.json({ projectStatus }));
    const report = await result;
    assert.equal(report.verdict, 'HOLD');
    assert.match(report.problem!, /malformed/);
    assert.equal(report.analyzedSha, sha);
    assert.equal(report.analysisId, key);
    assert.deepEqual(report.conditions, []);
    assert.equal(requests.length, 2);
  }
});
