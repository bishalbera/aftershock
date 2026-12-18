import { createProviderFromModel, type ModelProvider, type ModelRequest, type ModelResponse } from '@future-agi/omega-core';
import { failureReason, probeConfig, responseText, singleRequest } from './probe.ts';
import { fixtureDiagnosis, fixturePlan } from './fixtures.ts';
import { diagnosisSchema, parseOutput, planSchema } from './contracts.ts';
import type { Handoff } from './evidence.ts';

export type Role = 'planner' | 'investigator';
export type Fixture = (role: Role, input: string) => string;
export type Mode = { mode: 'offline'; fixture?: Fixture } | { mode: 'live'; env: NodeJS.ProcessEnv };
export type AgentMetric = {
  role: Role; durationMs: number; requests: number; tokens?: Record<string, number>;
};
const requestMs = 30_000;

function offline(role: Role, input: string) {
  return JSON.stringify(role === 'planner' ? fixturePlan : fixtureDiagnosis(JSON.parse(input) as Handoff));
}

// Injectable transport for offline tests of the real SDK adapter. Only the CLI
// live branch binds it to fetch. No environment, gateway or fallback is inherited.
export function directProvider(env: NodeJS.ProcessEnv, deadline: AbortSignal, transport: typeof fetch) {
  const config = probeConfig(env);
  if (!config.apiKey) throw new Error('Invalid configuration');
  const { spec, apiKey } = config;
  let failure: string | undefined;
  async function generate(request: ModelRequest, metric: AgentMetric): Promise<ModelResponse> {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(requestMs)]);
    const http = singleRequest((input, init) => {
      metric.requests++;
      return transport(input, init);
    }, signal);
    const provider = createProviderFromModel(spec, {
      apiKey, env: {}, fetch: http.request, providerDefaults: false,
      retry: false, nativeStructuredOutput: false, timeoutMs: requestMs, totalTimeoutMs: requestMs,
    });
    try {
      const result = await provider.generate({ ...request, signal });
      if (!http.status || http.status < 200 || http.status >= 300) throw new Error('No confirmed response');
      return { ...result, content: responseText(result.content, apiKey) };
    } catch {
      failure = failureReason(http.status, signal.aborted);
      throw new Error('Model request failed');
    }
  }

  return { id: spec, generate, get failure() { return failure; } };
}

export function createModels(options: Mode, deadline: AbortSignal) {
  const direct = options.mode === 'live' ? directProvider(options.env, deadline, fetch) : undefined;
  const metrics: AgentMetric[] = [];
  let failure: string | undefined;
  const provider: ModelProvider = {
    id: direct?.id ?? 'aftershock-offline-fixture', supports: ['text'],
    async generate(request) {
      deadline.throwIfAborted();
      const role = request.agent.id;
      if (metrics.length >= 2 || role !== (metrics.length === 0 ? 'planner' : 'investigator') || request.tools.length) {
        throw new Error('Unexpected agent dispatch');
      }
      const metric: AgentMetric = { role, durationMs: 0, requests: 0 };
      metrics.push(metric);
      const start = performance.now();
      try {
        const input = request.messages.at(-1)?.content;
        if (typeof input !== 'string' || input.length > 32_000) throw new Error('Invalid input');
        const result: ModelResponse = options.mode === 'offline'
          ? { content: (options.fixture ?? offline)(role, input) }
          : await direct!.generate(request, metric);
        if (result.usage) {
          const tokens = Object.entries(result.usage).filter(([key, count]) =>
            ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'].includes(key) && Number.isSafeInteger(count));
          if (tokens.length) metric.tokens = Object.fromEntries(tokens);
        }
        if (result.decline || result.truncation || result.toolCalls?.length || result.handoff) throw new Error('Incomplete response');
        const text = result.content;
        // Omega checkpoints the agent step before the validation tool runs. Keep
        // rejected payloads out of that checkpoint as well as the public report.
        if (typeof text !== 'string' || text.includes('[redacted]')) throw new Error('Unsafe response');
        const payload = parseOutput(text, role === 'planner' ? planSchema : diagnosisSchema);
        return { content: JSON.stringify(payload), usage: metric.tokens };
      } catch {
        failure ??= 'Agent response unavailable or unsafe.';
        throw new Error('Agent failed');
      } finally {
        metric.durationMs = Math.round(performance.now() - start);
      }
    },
  };
  return { provider, metrics, get failure() { return direct?.failure ?? failure; } };
}
