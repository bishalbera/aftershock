import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep,
  InMemoryOmegaDurableTaskJournalStore, type AgentWorkflowStreamEvent, type JsonValue } from '@future-agi/omega-core';
import { hash, Hold } from '../../campaign/identity.ts';
import { privateDirectory } from '../../tirion/workspace.ts';
import { openArchive } from './archive.ts';
import { operations } from './execution.ts';
import { Rejected } from './judgment.ts';
import { checkTerminalMirror, Journal, withVerificationOwner, type Pause } from './journal.ts';
import { newVerification, policyVersion, readVerification, saveVerification, verificationStatus as receiptStatus,
  verifierVersion } from './receipt.ts';
import { clean, materialize } from './trees.ts';

type Options = { reviewedPatch?: string; signal?: AbortSignal; pause?: Pause };
const reviewNeeded = 'Review both patch files, then explicitly supply the matching --reviewed-patch SHA-256. No candidate code ran.';

export function verificationStatus(id: string, historical = false) {
  const report = receiptStatus(id, historical);
  if (!historical && report.completions) {
    checkTerminalMirror(id, report);
    const archive = openArchive(id);
    if (!report.candidate || archive.base !== report.candidate.base || archive.patchDigest !== report.candidate.patchDigest ||
        archive.manifestDigest !== report.candidate.manifestDigest) throw new Hold('Archived candidate no longer matches the verification receipt.');
  } else if (!historical && report.verdict === 'LOCAL_PASS') throw new Hold('Missing current-policy verification journal.');
  return report;
}

export async function runVerification(id: string, options: Options = {}) {
  return withVerificationOwner(id, async db => {
    const started = performance.now();
    const archive = openArchive(id);
    const { campaignId, base, patchDigest, manifestDigest, files } = archive;
    const candidate = { campaignId, base, patchDigest, manifestDigest, files };
    if (options.reviewedPatch !== patchDigest) {
      const { folder, report } = newVerification(id);
      Object.assign(report, { candidate, mode: archive.mode, reason: reviewNeeded, completedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started) });
      saveVerification(folder, report);
      return report;
    }
    if (typeof (await import('node:test')).getTestContext !== 'function') throw new Hold('Verification policy 2 requires Node.js 26.1 or newer.');
    const scratchParent = join(realpathSync(tmpdir()), `aftershock-verified-${hash([realpathSync('.'), id]).slice(0, 40)}`);
    privateDirectory(scratchParent, true);
    clean(scratchParent); // owned namespace; remove only abandoned disposable work for this repair
    privateDirectory(scratchParent, true);
    try {
      const trees = materialize(archive, scratchParent);
      const implementation = ['workflow.ts', 'archive.ts', 'execution.ts', 'journal.ts', 'judgment.ts', 'receipt.ts',
        'trees.ts', 'regression-source.ts'].map(path => hash(readFileSync(new URL(path, import.meta.url), 'utf8')));
      const identities = { baseline: trees.before.identity, candidate: trees.after.identity, drivers: trees.driverDigests };
      const identity = hash([id, candidate, identities, trees.tools, process.version, verifierVersion, policyVersion, implementation]);
      const ops = operations(archive, identity, trees);
      const journal = new Journal(db, id, identity, ops.slots, options.pause);
      const { folder, report } = journal.initial;
      const prior = journal.terminal();
      if (prior) {
        if (prior.verdict === 'LOCAL_PASS') {
          ops.checkRegression(journal, ops.checkReplay(journal));
          ops.checkTypecheck(journal);
          ops.checkSuite(journal);
        }
        // A crash may leave the terminal SQLite result ahead of the file mirror.
        saveVerification(folder, prior);
        return readVerification(id, dirname(prior.receipt));
      }
      Object.assign(report, { candidate, mode: archive.mode, trees: identities, tools: trees.tools });
      let stopped: unknown;
      const nodes = ['input'];
      function stage(name: string, timeout: number, runStage: (signal?: AbortSignal) => JsonValue | Promise<JsonValue>) {
        nodes.push(name);
        const step = tool({ name: `verify_${name}`, description: `Execute deterministic verification step ${name}.`, async execute(_input, context) {
          const signal = context.signal ?? options.signal;
          try {
            signal?.throwIfAborted();
            const output = await runStage(signal);
            signal?.throwIfAborted();
            return output;
          } catch (error) { stopped = error; throw error; }
        } });
        return toolStep(name, step, { arguments: {}, config: { timeout } });
      }
      const execute = (item: (typeof ops.replay)[number], timeout: number) => stage(item.slot.phase, timeout, async signal => {
        const receipt = await journal.execute(item.slot, () => item.run(signal));
        return { receiptId: receipt.id };
      });
      const steps = [inputStep(), stage('integrity', 10_000, () => ({ bound: identity })),
        ...ops.replay.map(item => execute(item, 25_000)),
        stage('replay', 10_000, () => ({ cases: ops.checkReplay(journal).length })),
        ...ops.regressionSteps.map(item => execute(item, 40_000)),
        stage('regression', 10_000, () => { ops.checkRegression(journal, ops.checkReplay(journal)); return { accepted: true }; }),
        execute(ops.checks[0], 45_000),
        stage('typecheck_gate', 10_000, () => { ops.checkTypecheck(journal); return { accepted: true }; }),
        execute(ops.checks[1], 195_000),
        stage('checks', 35_000, () => {
          ops.checkSuite(journal);
          if (openArchive(id).patchDigest !== patchDigest) throw new Hold('Archived evidence changed during verification.');
          return { accepted: true };
        }), outputStep('final', { inputFrom: 'nodes.checks.content' })];
      nodes.push('final');
      const graph = defineWorkflow({ name: 'Aftershock local candidate verification', version: String(verifierVersion),
        stepDefaults: { retry: { maxAttempts: 1 } }, steps });
      const input = { repairId: id, identity };
      const history = journal.history(input, nodes);
      const app = createOmega({ autoTracing: false, askAgents: false, modelRetry: false,
        journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: id } });
      const execution = { signal: options.signal, maxConcurrency: 1, nodeCache: false as const,
        onEvent(event: AgentWorkflowStreamEvent) {
          journal.link(event.workflowRunId);
          if (event.kind === 'workflow.checkpointed' && event.checkpoint) journal.checkpoint(event.checkpoint);
        } };
      let result: 'LOCAL_PASS' | 'REJECTED' | 'HOLD' = 'HOLD';
      try {
        if (history?.checkpoint.phase === 'finished') {
          // Omega finished before the controller committed the terminal receipt.
          // Re-audit the completed phases below without rerunning the graph.
          report.workflowRunId = history.runId;
          report.steps = history.previousSteps.map(step => step.nodeId);
          if (report.steps.join('\0') !== nodes.join('\0')) throw new Hold('Incomplete terminal verification checkpoint.');
        } else {
          const run = history ? await app.resumeWorkflow(graph, input, { ...execution, ...history }) : await app.runWorkflow(graph, input, execution);
          report.workflowRunId = run.id;
          report.steps = run.steps.map(step => step.nodeId);
          if (run.status !== 'succeeded') throw stopped ?? new Hold('Verification workflow did not finish.');
        }
        result = 'LOCAL_PASS';
      } catch (error) {
        result = error instanceof Rejected ? 'REJECTED' : 'HOLD';
        report.reason = error instanceof Hold || error instanceof Rejected ? error.message : 'Could not finish local verification.';
      }
      if (options.signal?.aborted) throw new Hold('Verification interrupted; repeat the command to resume.');
      ops.populate(journal, report, folder);
      if (result === 'LOCAL_PASS') {
        ops.checkRegression(journal, ops.checkReplay(journal), report);
        ops.checkTypecheck(journal);
        ops.checkSuite(journal);
        report.reason = 'All local criteria passed. No remote approval is implied.';
      }
      Object.assign(report, { verdict: result, completedAt: new Date().toISOString(), durationMs: Math.round(performance.now() - started) });
      clean(scratchParent);
      journal.finish(report);
      saveVerification(folder, report);
      return report;
    } finally { clean(scratchParent); }
  });
}
