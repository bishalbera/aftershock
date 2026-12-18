import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep,
  InMemoryOmegaDurableTaskJournalStore, type AgentWorkflowCheckpoint, type AgentWorkflowStreamEvent,
} from '@future-agi/omega-core';
import { investigatorInstructions, parsePlan, plannerInstructions, type Diagnosis, type Plan } from './contracts.ts';
import { input, workflowVersion } from '../campaign/identity.ts';
import type { Ledger } from '../campaign/ledger.ts';
import { aggregate, casesFor, decide, executeCase, mandatory, validateDiagnosis, type Handoff, type Trial } from './evidence.ts';
import { createModels, type AgentMetric, type Mode } from './models.ts';

export type Report = {
  campaignId: string; workflowRunId?: string; workflowRunIds?: string[]; mode: Mode['mode']; startedAt: string; completedAt: string;
  durationMs: number; agents: AgentMetric[]; steps: string[]; plan?: Plan; trials: Trial[];
  summary: ReturnType<typeof aggregate>; diagnosis?: Diagnosis; decision: ReturnType<typeof decide>;
  errors: string[]; limitations: string[];
};
export type Recorder = {
  checkpoint: (runId: string, checkpoint: AgentWorkflowCheckpoint) => void;
  completed: (trial: Trial) => void;
};

type Options = Mode & { worker?: URL; recorder?: Recorder; campaignId?: string; deadlineMs?: number; ledger?: Ledger };
const planBinding = '{{nodes.validate_plan.content}}';
const trialsBinding = mandatory.map((_, index) => `{{nodes.case_${index + 1}.content}}`);

function investigationGraph(model: string, report: Report, end: number, options: Options) {
  const role = (id: string, name: string, instructions: string) => agent({
    id, name, instructions, model, tools: [], skills: [], memory: false,
  });
  const validatePlan = tool({
    name: 'validate_plan', description: 'Require a complete risk-ordered catalog.', inputSchema: { text: 'string' },
    execute({ text }: { text: string }) {
      report.plan = parsePlan(text);
      return report.plan;
    },
  });
  const trial = tool({
    name: 'verify_case', description: 'Run and independently verify one fixed trial slot.',
    inputSchema: { plan: 'object', slot: 'number' },
    async execute({ plan, slot }: { plan: Plan; slot: number }) {
      const item = casesFor(plan.orderedScenarios.map(entry => entry.scenario))[slot];
      const remaining = Math.floor(end - performance.now());
      if (!item || remaining <= 0) throw new Error('Case unavailable');
      const { ledger } = options;
      const ready = ledger?.pause ? () => ledger.pause!(`running:${item.caseId}`, ledger.id) : undefined;
      const context = ledger && { scratch: resolve('.aftershock', ledger.id, 'scratch'), ready };
      const execute = () => executeCase(item, Math.min(remaining, 10_000), options.worker, context);
      const result = ledger ? await ledger.experiment(item, execute) : await execute();
      options.recorder?.completed(result);
      report.trials[slot] = result;
      return result;
    },
  });
  const summarize = tool({
    name: 'aggregate_evidence', description: 'Summarize observed tickets and verifier findings.',
    inputSchema: { plan: 'object', trials: ['object'] },
    execute({ plan, trials }: { plan: Plan; trials: Trial[] }): Handoff {
      return { plan, trials, summary: aggregate(trials) };
    },
  });
  const validateReview = tool({
    name: 'validate_investigation', description: 'Check diagnosis and citations against actual observations.',
    inputSchema: { text: 'string', trials: ['object'] },
    execute({ text, trials }: { text: string; trials: Trial[] }) {
      report.diagnosis = validateDiagnosis(text, trials);
      return report.diagnosis;
    },
  });
  const decideCase = tool({
    name: 'decide', description: 'Apply mandatory evidence and reproduction requirements.',
    inputSchema: { plan: 'object', trials: ['object'], diagnosis: 'object' },
    execute({ plan, trials, diagnosis }: { plan: Plan; trials: Trial[]; diagnosis: Diagnosis }) {
      return decide(plan, trials, diagnosis);
    },
  });
  return defineWorkflow({
    name: 'Aftershock investigation', version: workflowVersion, stepDefaults: { retry: { maxAttempts: 1 } },
    steps: [
      inputStep(),
      agentStep('planner', role('planner', 'Aftershock Planner', plannerInstructions)),
      toolStep('validate_plan', validatePlan, { arguments: { text: '{{nodes.planner.content}}' } }),
      ...mandatory.map((_, slot) => toolStep(`case_${slot + 1}`, trial, { arguments: { plan: planBinding, slot } })),
      toolStep('aggregate', summarize, { arguments: { plan: planBinding, trials: trialsBinding } }),
      agentStep('investigator', role('investigator', 'Aftershock Investigator', investigatorInstructions),
        { inputFrom: 'nodes.aggregate.content' }),
      toolStep('validate_investigation', validateReview, { arguments: { text: '{{nodes.investigator.content}}', trials: trialsBinding } }),
      toolStep('decision', decideCase, { arguments: { plan: planBinding, trials: trialsBinding, diagnosis: '{{nodes.validate_investigation.content}}' } }),
      outputStep('final', { inputFrom: 'nodes.decision.content' }),
    ],
  });
}

export async function investigate(options: Options): Promise<Report> {
  const start = performance.now();
  const limit = options.deadlineMs ?? 180_000;
  const signal = AbortSignal.timeout(limit);
  const report: Report = {
    campaignId: options.campaignId ?? randomUUID(), mode: options.mode, startedAt: new Date().toISOString(),
    completedAt: '', durationMs: 0, agents: [], steps: [], trials: [], summary: aggregate([]),
    decision: 'HOLD', errors: [], limitations: ['No repair attempted.'],
  };
  if (options.mode === 'offline') report.limitations.push('Deterministic model fixtures, not live reasoning.');
  let stage = 'provider configuration';
  try {
    const { ledger } = options;
    const history = ledger?.prior.history;
    if (history && ledger) {
      report.steps = history.previousSteps.map(step => step.nodeId);
      report.trials = [...ledger.prior.trials];
      if (ledger.prior.agents[0]) report.plan = parsePlan(ledger.prior.agents[0].output);
      if (ledger.prior.agents[1]) report.diagnosis = validateDiagnosis(ledger.prior.agents[1].output, report.trials);
    }
    const models = createModels(options, signal, ledger);
    report.agents = models.metrics;
    stage = 'workflow setup';
    const app = createOmega({
      providers: [models.provider], autoTracing: false, askAgents: false, maxModelCalls: 1, modelRetry: false,
      journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: report.campaignId },
    });
    const graph = investigationGraph(models.provider.id, report, start + limit, options);
    const execution = {
      signal, maxConcurrency: 1, nodeCache: false as const,
      async onEvent(event: AgentWorkflowStreamEvent) {
        ledger?.link(event.workflowRunId);
        report.workflowRunId = event.workflowRunId;
        if (event.kind === 'workflow.step.started' && event.nodeId) stage = event.nodeId;
        if (event.kind === 'workflow.step.finished' && event.nodeId) report.steps.push(event.nodeId);
        if (event.kind === 'workflow.checkpointed' && event.checkpoint) {
          await ledger?.checkpoint(event.checkpoint);
          options.recorder?.checkpoint(event.workflowRunId, event.checkpoint);
        }
      },
    };
    const run = history
      ? await app.resumeWorkflow(graph, history.checkpoint.state.input, { ...execution, ...history })
      : await app.runWorkflow(graph, input, execution);
    if (run.status !== 'succeeded' || signal.aborted || report.agents.length !== 2) {
      report.errors.push(models.failure ?? `Workflow failed at ${stage}.`);
    } else if (run.output === 'HEALTHY' || run.output === 'REPAIR_REQUIRED') {
      report.decision = run.output;
    } else {
      report.errors.push('Incomplete evidence or insufficient support for a repair.');
    }
  } catch {
    report.errors.push(`Investigation stopped at ${stage}.`);
  }
  if (signal.aborted) report.errors.push('Overall deadline exceeded.');
  report.summary = aggregate(report.trials);
  report.completedAt = new Date().toISOString();
  report.durationMs = Math.round(performance.now() - start);
  return report;
}
