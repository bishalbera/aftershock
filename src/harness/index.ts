import { deliveries, type Scenario } from '../scenarios.ts';
import type { Failure, InboxMode } from '../protocol.ts';
import { verify, type Evidence, type Result } from '../verifier/index.ts';
import { readTickets } from '../verifier/observe.ts';
import { withSandbox, type Sandbox } from './processes.ts';

async function deliver(box: Sandbox, failure: Failure, evidence: Evidence) {
  const worker = await box.worker({ url: box.url, failure });
  worker.send('send');
  evidence.replies.push((await worker.expect('reply')).receipt);
}

async function interrupt(box: Sandbox, failure: Failure, afterCommit: boolean, evidence: Evidence) {
  const worker = await box.worker({ url: box.url, failure });
  if (afterCommit) {
    worker.send('send');
    evidence.commit = (await box.inbox.expect('committed')).receipt;
  }
  evidence.stoppedBy = await worker.interrupt();
  evidence.beforeRetry = readTickets(box.database);
  if (afterCommit) {
    box.inbox.send('release');
    await box.inbox.expect('released');
  }
}

async function concurrent(box: Sandbox, jobs: Failure[], evidence: Evidence) {
  const workers = await Promise.all(jobs.map(failure => box.worker({ url: box.url, failure })));
  for (const worker of workers) worker.send('send');
  evidence.overlap = (await box.inbox.expect('overlap')).deliveries;
  for (const worker of workers) evidence.replies.push((await worker.expect('reply')).receipt);
}

function inboxMode(scenario: Scenario): InboxMode {
  if (scenario === 'lost-ack') return 'hold';
  if (scenario === 'concurrent') return 'pair';
  return 'normal';
}

export type TrialContext = { scratch: string; ready?: () => Promise<void> };

export async function runTrial(scenario: Scenario, timeoutMs?: number, workerEntry?: URL, context?: TrialContext): Promise<Result> {
  const evidence: Evidence = { replies: [] };
  const jobs = deliveries(scenario);
  try {
    await withSandbox(inboxMode(scenario), async box => {
      await context?.ready?.();
      if (scenario === 'concurrent') {
        await concurrent(box, jobs, evidence);
      } else if (scenario === 'before-send' || scenario === 'lost-ack') {
        await interrupt(box, jobs[0], scenario === 'lost-ack', evidence);
        await deliver(box, jobs[1], evidence);
      } else {
        for (const job of jobs) await deliver(box, job, evidence);
      }
      evidence.rows = readTickets(box.database);
    }, timeoutMs, workerEntry, context?.scratch);
  } catch (error) {
    // Do not publish exception messages, temporary paths or child output.
    const timeout = error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name);
    return { scenario, verdict: 'HOLD', findings: [timeout ? 'timeout' : 'observation-failed'], evidence };
  }
  return verify(scenario, evidence);
}
