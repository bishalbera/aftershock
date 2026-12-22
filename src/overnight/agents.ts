import { randomUUID } from 'node:crypto';
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, InMemoryOmegaDurableTaskJournalStore,
  type AgentWorkflowCheckpoint, type ModelProvider, type ModelResponse } from '@future-agi/omega-core';
import { Hold, input } from '../campaign/identity.ts';
import { investigatorInstructions, parsePlan, plannerInstructions } from '../omega/contracts.ts';
import { validateDiagnosis, type Handoff } from '../omega/evidence.ts';
import { fixtureDiagnosis, fixturePlan } from '../omega/fixtures.ts';
import { directProvider, type AgentMetric, type Role } from '../omega/models.ts';
import type { Counts } from './measure.ts';

export type HandoffPhase = 'plan' | 'interim' | 'final';
export type Mode = { mode: 'smoke' } | { mode: 'live'; env: NodeJS.ProcessEnv; maxRequests: number };
export type Review = Handoff & { batch: number; shiftTotals: Counts; byCondition: (Counts & { condition: string })[] };

export function requestBudget(ceiling: number, record: (phase: HandoffPhase, used: number) => void) {
  let used = 0;
  return { reserve(phase: HandoffPhase) {
    if (used >= ceiling - Number(phase !== 'final')) throw new Hold('Overnight model budget exhausted.');
    record(phase, used + 1);
    used++;
  }, get used() { return used; }, get canReview() { return used < ceiling - 1; } };
}

export function shiftAgents(mode: Mode, write: (record: { run: string; checkpoint: AgentWorkflowCheckpoint }) => void,
  reserve: (phase: HandoffPhase, used: number) => void) {
  const budget = requestBudget(mode.mode === 'live' ? mode.maxRequests : 0, reserve);
  async function handoff(phase: HandoffPhase, signal: AbortSignal, evidence?: Review) {
    const role: Role = phase === 'plan' ? 'planner' : 'investigator';
    const metric: AgentMetric = { role, durationMs: 0, requests: 0 };
    const started = performance.now();
    let runId: string | null = null;
    let status = 'HOLD';
    let output: string | undefined;
    try {
      if (role === 'investigator' && !evidence?.trials.length) throw new Hold('No measured cohort available.');
      const direct = mode.mode === 'live' ? directProvider(mode.env, signal, fetch) : undefined;
      let dispatched = false;
      const provider: ModelProvider = { id: direct?.id ?? 'aftershock-smoke-fixture', supports: ['text'], async generate(request) {
        signal.throwIfAborted();
        if (dispatched || request.agent.id !== role || request.tools.length) throw new Hold('Unexpected overnight agent dispatch.');
        dispatched = true;
        if (direct) budget.reserve(phase);
        const result: ModelResponse = direct ? await direct.generate(request, metric) :
          { content: JSON.stringify(role === 'planner' ? fixturePlan : fixtureDiagnosis(evidence!)) };
        if (result.usage) {
          const permitted = ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'];
          metric.tokens = Object.fromEntries(Object.entries(result.usage)
            .filter(([key, value]) => permitted.includes(key) && Number.isSafeInteger(value) && value >= 0));
        }
        if (typeof result.content !== 'string' || result.content.includes('[redacted]') || result.decline ||
            result.truncation || result.toolCalls?.length || result.handoff) throw new Hold('Invalid overnight agent answer.');
        const data = role === 'planner' ? parsePlan(result.content) : validateDiagnosis(result.content, evidence!.trials);
        output = JSON.stringify(data);
        return { content: output, usage: metric.tokens };
      } };
      const instructions = role === 'planner' ? plannerInstructions : `${investigatorInstructions}
The supplied trials are one measured nine-case cohort. Cite cases from that cohort only. Batch and shift counts and condition metrics are additional measured context. Do not extrapolate these measurements to an untested candidate.`;
      const member = agent({ id: role, name: role === 'planner' ? 'Aftershock Planner' : 'Aftershock Investigator',
        instructions, model: provider.id, tools: [], skills: [], memory: false });
      const graph = defineWorkflow({ name: `Aftershock overnight ${phase}`, version: '1', stepDefaults: { retry: { maxAttempts: 1 } },
        steps: [inputStep(), agentStep(role, member), outputStep('final', { inputFrom: `nodes.${role}.content` })] });
      const app = createOmega({ providers: [provider], autoTracing: false, askAgents: false, modelRetry: false, maxModelCalls: 1,
        journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: randomUUID() } });
      const data = evidence ?? input;
      if (Buffer.byteLength(JSON.stringify(data)) > 32_000) throw new Hold('Overnight agent input exceeds its bound.');
      const run = await app.runWorkflow(graph, data, { signal, maxConcurrency: 1, nodeCache: false,
        onEvent(event) {
          runId = event.workflowRunId;
          if (event.kind === 'workflow.checkpointed' && event.checkpoint) write({ run: runId, checkpoint: event.checkpoint });
        } });
      if (run.status === 'succeeded' && output) status = 'completed';
    } catch { /* no unsafe provider details in the public shift log */ }
    metric.durationMs = Math.round(performance.now() - started);
    return { phase, metric, status, runId, output: status === 'completed' ? output : undefined };
  }
  return { handoff, get used() { return budget.used; }, get canReview() { return budget.canReview; } };
}
