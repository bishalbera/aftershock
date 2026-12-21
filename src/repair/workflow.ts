import { randomUUID } from 'node:crypto';
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep,
  InMemoryOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { coordinate } from '../campaign/coordinator.ts';
import { Hold } from '../campaign/identity.ts';
import type { Handoff } from './eligibility.ts';
import { handleDecision, type RepairOptions } from './operation.ts';
import { checkpoint, type RepairStatus } from './ledger.ts';

// Compose the existing, independently resumable B.3 graph as the first step.
// This outer app has no model-facing tools or providers. Only the controller
// supplies execution policy; the binding carries no paths, prompts or commands.
export async function runRepair(options: RepairOptions) {
  const investigate = tool({
    name: 'investigate_writer', description: 'Run the durable nine-case Aftershock investigation.',
    async execute(): Promise<Handoff> {
      const { report } = await coordinate({ mode: options.mode, worker: options.mode === 'offline' ? options.worker : undefined });
      return { campaignId: report.campaignId, decision: report.decision, mode: report.mode,
        omegaRequests: report.agents.reduce((total, metric) => total + metric.requests, 0) };
    },
  });
  const repair = tool({
    name: 'tirion_repair', description: 'Validate durable evidence and admit at most one isolated repair.',
    inputSchema: { handoff: 'object' },
    async execute({ handoff }: { handoff: Handoff }, context) {
      return handleDecision(handoff, options, context.signal);
    },
  });
  const graph = defineWorkflow({
    name: 'Aftershock investigation and repair', version: '1', stepDefaults: { retry: { maxAttempts: 1 } },
    steps: [inputStep(),
      toolStep('investigation', investigate, { arguments: {}, config: { timeout: 195_000 } }),
      toolStep('repair', repair, { arguments: { handoff: '{{nodes.investigation.content}}' }, config: { timeout: 300_000 } }),
      outputStep('final', { inputFrom: 'nodes.repair.content' }),
    ],
  });
  const app = createOmega({ autoTracing: false, askAgents: false, modelRetry: false,
    journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: randomUUID() } });
  const run = await app.runWorkflow(graph, { mode: options.mode }, {
    signal: options.signal, maxConcurrency: 1, nodeCache: false,
    onEvent(event) {
      if (event.kind === 'workflow.checkpointed' && event.checkpoint) checkpoint(event.workflowRunId, event.checkpoint);
    },
  });
  if (run.status !== 'succeeded' || !run.output) throw new Hold('Repair workflow did not finish. Inspect repair:list and campaign:list before restarting.');
  return { ...run.output as RepairStatus, workflowRunId: run.id, steps: run.steps.map(step => step.nodeId) };
}
