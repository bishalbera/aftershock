import assert from 'node:assert/strict';
import test from 'node:test';
import { investigate } from '../scripts/omega-probe.ts';
import { failureReason, probeConfig, responseText, singleRequest } from '../src/omega/probe.ts';

const config = { OMEGA_MODEL: 'anthropic:claude-test', ANTHROPIC_API_KEY: 'offline-test-value' };

test('probe maps the selected model to its own credential', () => {
  assert.equal(probeConfig(config).apiKey, config.ANTHROPIC_API_KEY);
  assert.equal(probeConfig({ ...config, OMEGA_MODEL: 'openai:test', OPENAI_API_KEY: 'second' }).apiKey, 'second');
  assert.equal(probeConfig({ OMEGA_MODEL: 'gemini:test', GOOGLE_API_KEY: 'third' }).apiKey, 'third');
  assert.equal(probeConfig({ OMEGA_MODEL: 'google:test', GEMINI_API_KEY: 'fourth' }).apiKey, 'fourth');
});

test('missing, unsupported, malformed or secret-like configuration fails before dispatch', async () => {
  let calls = 0;
  for (const env of [
    {}, { OMEGA_MODEL: 'anthropic:claude-test' }, { ...config, OMEGA_MODEL: 'openai:test' },
    { ...config, OMEGA_MODEL: 'echo' }, { ...config, OMEGA_MODEL: 'mock:scripted' },
    { ...config, OMEGA_MODEL: 'anthropic:' }, { ...config, OMEGA_MODEL: 'anthropic:bad\nmodel' },
    { ...config, OMEGA_MODEL: `anthropic:${config.ANTHROPIC_API_KEY}` },
    { ...config, ANTHROPIC_API_KEY: '  ' }, { ...config, ANTHROPIC_API_KEY: 'bad key' },
  ]) {
    const result = await investigate(env, async () => {
      calls++;
      throw new Error('Unexpected dispatch');
    });
    assert.equal(result.authentication, 'not attempted');
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify(result), /offline-test-value|bad key|scripted/);
  }
  assert.equal(calls, 0);
});

test('the SDK sends only synthetic input, offers no tools, and reports denied access safely', async () => {
  const requests: Request[] = [];
  const result = await investigate({ ...config, PRIVATE_VALUE: 'private-marker' }, async (input, init) => {
    requests.push(new Request(input, init));
    return new Response('sensitive-error-body', { status: 401 });
  });
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.redirect, 'error');
  const body = await request.text();
  assert.match(body, /T-101/);
  assert.match(body, /T-102/);
  assert.match(body, /You are a reliability engineer/);
  assert.doesNotMatch(body, /offline-test-value|private-marker|AGENTS\.md|\/Users\//);
  assert.deepEqual(JSON.parse(body).tools ?? [], []);
  assert.equal(result.authentication, 'denied');
  assert.match(result.error!, /API key/);
  assert.doesNotMatch(JSON.stringify(result), /offline-test-value|sensitive-error-body|private-marker/);
});

test('transient failure is not retried and raw transport errors are never echoed', async () => {
  let calls = 0;
  const result = await investigate(config, async () => {
    calls++;
    throw new Error('private-marker');
  });
  assert.equal(calls, 1);
  assert.equal(result.authentication, 'unconfirmed');
  assert.ok(result.error);
  assert.doesNotMatch(JSON.stringify(result), /private-marker/);
});

test('transport blocks second requests and expired deadlines; errors expose no raw details', async () => {
  let calls = 0;
  const offline = async () => {
    calls++;
    return new Response(null, { status: 429 });
  };
  const http = singleRequest(offline, new AbortController().signal);
  await http.request('offline');
  await assert.rejects(http.request('offline'), /limit/);
  await assert.rejects(singleRequest(offline, AbortSignal.abort()).request('offline'), /abort/i);
  assert.equal(calls, 1);
  assert.match(failureReason(http.status, false), /quota/);
  assert.match(failureReason(403, false), /denied/);
  assert.match(failureReason(500, false), /HTTP 500/);
  assert.match(failureReason(undefined, true), /timed out/);
});

test('render only answer text, stripping terminal escapes and the API key', () => {
  assert.equal(responseText('  \u001b[31mhello\u001b[0m  ', 'private-marker'), 'hello');
  assert.equal(responseText([{ type: 'text', text: 'private-marker' }], 'private-marker'), '[redacted]');
  assert.equal(responseText([], 'private-marker'), '');
});
