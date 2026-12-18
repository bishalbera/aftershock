import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const inbox = fileURLToPath(new URL('../sample/inbox.ts', import.meta.url));

async function assertRejected(cwd: string, args: string[], ipc: boolean) {
  const child = spawn(process.execPath, [inbox, ...args], {
    cwd,
    env: { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
    stdio: ['ignore', 'ignore', 'pipe', ipc ? 'ipc' : 'ignore'],
    timeout: 5_000,
  });
  let error = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { error += chunk; });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null, 'Inbox must reject startup without timing out');
  assert.equal(code, 1);
  assert.match(error, ipc ? /Expected exactly one inbox mode/ : /Inbox requires an IPC connection/);
  assert.deepEqual(readdirSync(cwd), [], 'Rejected startup must not create any database');
}

test('inbox rejects paths, extra arguments and invalid modes before opening SQLite', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'aftershock-args-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'chosen.sqlite');
  for (const args of [[path, 'normal'], ['normal', path], [path], ['relative.sqlite'], ['invalid'], []]) {
    await assertRejected(cwd, args, true);
  }
});

test('inbox rejects a valid mode without IPC before opening SQLite', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'aftershock-no-ipc-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await assertRejected(cwd, ['normal'], false);
});
