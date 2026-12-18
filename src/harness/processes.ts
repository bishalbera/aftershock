import { fork, type ChildProcess } from 'node:child_process';
import { on } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ControlEvent, InboxMode, Work } from '../protocol.ts';

class Peer {
  private child: ChildProcess;
  private messages: AsyncIterableIterator<ControlEvent[]>;
  private closed: Promise<void>;
  private role: 'inbox' | 'worker';

  constructor(role: 'inbox' | 'worker', entry: URL, args: string[], signal: AbortSignal, directory: string) {
    this.role = role;
    this.child = fork(entry, args, {
      cwd: role === 'inbox' ? directory : undefined,
      execArgv: [],
      env: { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    this.closed = new Promise(resolve => {
      this.child.once('exit', () => resolve());
      this.child.once('close', () => resolve()); // spawn failures can omit exit
    });
    // Subscribe at launch so even a receipt arriving before expect() is queued.
    this.messages = on(this.child, 'message', { close: ['exit', 'close'], signal });
  }

  send(command: Work | 'send' | 'release') {
    this.child.send(command);
  }

  async expect<T extends ControlEvent['type']>(type: T) {
    const next = await this.messages.next();
    if (next.done || next.value[0]?.type !== type) throw new Error('Missing child event');
    return next.value[0] as Extract<ControlEvent, { type: T }>;
  }

  async interrupt(): Promise<NodeJS.Signals> {
    if (this.role !== 'worker' || !this.child.kill('SIGKILL')) throw new Error('Cannot interrupt worker');
    const next = await this.messages.next();
    if (!next.done || this.child.signalCode !== 'SIGKILL') throw new Error('Unconfirmed interruption');
    return this.child.signalCode;
  }

  async dispose() {
    if (this.child.connected) this.child.disconnect();
    // Escalate only if an owned child fails to shut down on IPC disconnect.
    const fallback = setTimeout(() => this.child.kill('SIGKILL'), 1_000);
    try {
      await this.closed;
    } finally {
      clearTimeout(fallback);
      await this.messages.return?.();
    }
  }
}

export type Sandbox = {
  database: string;
  inbox: Peer;
  url: string;
  worker: (work: Work) => Promise<Peer>;
};

export async function withSandbox<T>(
  mode: InboxMode,
  run: (sandbox: Sandbox) => Promise<T>,
  timeoutMs = 10_000,
  workerEntry = new URL('../../sample/worker.ts', import.meta.url),
  scratch = tmpdir(),
) {
  const directory = mkdtempSync(join(scratch, 'aftershock-'));
  const database = join(directory, 'inbox.sqlite');
  const signal = AbortSignal.timeout(timeoutMs);
  const children: Peer[] = [];
  function launch(role: 'inbox' | 'worker', args: string[]) {
    signal.throwIfAborted();
    const entry = role === 'worker' ? workerEntry : new URL('../../sample/inbox.ts', import.meta.url);
    const peer = new Peer(role, entry, args, signal, directory);
    children.push(peer);
    return peer;
  }
  async function worker(work: Work) {
    const peer = launch('worker', []);
    peer.send(work);
    await peer.expect('ready');
    return peer;
  }
  try {
    const inbox = launch('inbox', [mode]);
    const { url } = await inbox.expect('listening');
    return await run({ database, inbox, url, worker });
  } finally {
    try {
      await Promise.all(children.map(child => child.dispose()));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}
