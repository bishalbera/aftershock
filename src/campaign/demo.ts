import { fork } from 'node:child_process';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { saveReport } from '../omega/reports.ts';
import type { Report } from '../omega/workflow.ts';
import { Hold } from './identity.ts';
import { inspect, type Snapshot } from './status.ts';

type Launch = { id?: string; worker?: 'keyed' | 'faulty'; stop?: string };
type Reply = { type: 'paused'; point: string; campaignId: string } |
  { type: 'finished'; campaignId: string; decision: Report['decision']; summary: Report['summary'] } |
  { type: 'error'; message: string };

export async function runChild(options: Launch, whilePaused?: (id: string) => Promise<void>) {
  const child = fork(new URL('../../scripts/offline-coordinator.ts', import.meta.url), [], {
    execArgv: [], env: { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exit = once(child, 'exit');
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  try {
    const message = once(child, 'message');
    child.send(options);
    const reply: Reply | undefined = await Promise.race([message.then(([value]) => value), exit.then(() => undefined)]);
    if (!reply) throw new Hold('Coordinator exited before confirming its boundary.');
    if (reply.type === 'error') throw new Hold(reply.message);
    if (reply.type === 'paused') {
      if (reply.point !== options.stop || !child.pid) throw new Hold('Unexpected interruption boundary.');
      await whilePaused?.(reply.campaignId);
      if (!child.kill('SIGKILL')) throw new Hold('Unable to stop the owned coordinator.');
      const [, signal] = await exit;
      if (signal !== 'SIGKILL') throw new Hold('Coordinator interruption not confirmed.');
      return { ...reply, pid: child.pid, signal };
    }
    const [code] = await exit;
    if (options.stop || code !== 0) throw new Hold('Coordinator did not reach the required boundary.');
    return reply;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
}

function audit(before: Snapshot, after: Snapshot) {
  const recovered = before.cases.filter((id, i) => after.cases[i] === id && after.receipts[i] === before.receipts[i]);
  const executed = after.attempts.slice(before.attempts.length);
  const repeated = executed.filter(id => before.cases.includes(id));
  const repeatedAgents = after.agents.slice(before.agents.length).filter(role => before.agents.includes(role));
  if (before.completed !== 4 || before.status !== 'interrupted' || after.status !== 'completed' ||
      recovered.length !== 4 || executed.length !== 5 || repeated.length || after.completed !== 9 ||
      new Set(after.attempts).size !== 9 || !isDeepStrictEqual(after.agents, ['planner', 'investigator']) ||
      before.runs.length !== 1 || after.runs.length !== 2 || before.runs[0] !== after.runs[0] ||
      after.modelRequests || before.modelRequests || before.campaignId !== after.campaignId) {
    throw new Hold('Recovery audit failed. Review the private ledger.');
  }
  return { recovered, executed, repeated, repeatedAgents };
}

export async function demonstrate(exportReport: boolean) {
  const killed = await runChild({ stop: 'checkpoint:case_4' });
  if (killed.type !== 'paused') throw new Hold('No confirmed interruption.');
  const id = killed.campaignId;
  const before = inspect(id);
  const start = performance.now();
  const resumed = await runChild({ id });
  const recoveryMs = Math.round(performance.now() - start);
  if (resumed.type !== 'finished' || resumed.campaignId !== id) throw new Hold('Resume did not finish.');
  const after = inspect(id);
  const { recovered, executed, repeated, repeatedAgents } = audit(before, after);
  const report = {
    campaignId: id, mode: 'offline', reasoning: 'Deterministic fixtures. Real Omega, SQLite and process termination.',
    originalRunId: before.runs[0], resumedRunIds: after.runs.slice(1), interruptedPid: killed.pid,
    terminationSignal: killed.signal, completedBefore: before.cases, recoveredCases: recovered,
    newlyExecuted: executed, repeatedCompleted: repeated, interruptedAttempts: after.interrupted,
    agentsBefore: before.agents, agentsAfter: after.agents, repeatedAgents,
    requestsBefore: before.modelRequests, requestsAfter: after.modelRequests,
    checkpointsBefore: before.checkpoints, checkpointCount: after.checkpoints,
    recoveryMs, summary: resumed.summary, decision: resumed.decision,
  };
  saveReport(id, 'recovery', report, exportReport);
  return report;
}
