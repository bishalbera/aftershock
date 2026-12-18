import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { loadEnvFile } from 'node:process';
import { createProviderFromModel, runAgent } from '@future-agi/omega-core';
import { failureReason, probeConfig, responseText, singleRequest } from '../src/omega/probe.ts';

const evidence = `A CI job failed once.
The ticket inbox committed ticket T-101.
The worker crashed before receiving acknowledgement.
A replacement worker retried the same logical job.
The inbox committed ticket T-102.
Both tickets refer to the same repository, build and job.
The two deliveries have different delivery IDs.

Identify (1) the likely root cause, (2) the violated reliability invariant, and (3) the recommended repair strategy.`;

export async function investigate(env: NodeJS.ProcessEnv, transport: typeof fetch) {
  const config = probeConfig(env);
  if (!config.apiKey) {
    return { provider: config.provider, model: config.model, authentication: 'not attempted', error: config.error };
  }
  const { provider, model, spec, apiKey } = config;
  const timeoutMs = 30_000;
  const signal = AbortSignal.timeout(timeoutMs);
  const http = singleRequest(transport, signal);
  try {
    const route = createProviderFromModel(spec, {
      apiKey, env: {}, fetch: http.request, providerDefaults: false,
      retry: false, nativeStructuredOutput: false, timeoutMs, totalTimeoutMs: timeoutMs,
    });
    const result = await runAgent({
      name: 'Aftershock Investigator',
      instructions: 'You are a reliability engineer investigating duplicate CI tickets. Analyze the supplied evidence and identify the most likely cause. Respond concisely.',
      model: spec, tools: [], skills: [], memory: false,
    }, evidence, {
      providers: [route], tools: [], askAgents: false, autoTracing: false,
      maxModelCalls: 1, modelRetry: false, run: { signal },
    });
    const response = responseText(result.content, apiKey);
    if (http.status && http.status >= 200 && http.status < 300 && response &&
        !result.stopReason && !result.truncated && !result.outputTruncation) {
      const { inputTokens, outputTokens, reasoningTokens, totalTokens } = result.usage ?? {};
      const tokens = { inputTokens, outputTokens, reasoningTokens, totalTokens };
      return { provider, model, authentication: 'accepted', response,
        tokens: Object.values(tokens).some(Number.isFinite) ? tokens : undefined };
    }
  } catch {
    // SDK errors may include request details. Only report observed status and deadline.
  }
  const denied = http.status === 401 || http.status === 403;
  return { provider, model, authentication: denied ? 'denied' : 'unconfirmed',
    error: failureReason(http.status, signal.aborted) };
}

if (import.meta.main) {
  const start = performance.now();
  try {
    const manifest = findPackageJSON('@future-agi/omega-sdk', import.meta.url);
    if (!manifest) throw new Error('Missing Omega SDK');
    const sdkVersion = JSON.parse(readFileSync(manifest, 'utf8')).version;
    loadEnvFile('.env');
    const result = await investigate(process.env, fetch);
    const durationMs = Math.round(performance.now() - start);
    const status = result.error ? 'FAIL' : 'PASS';
    console.log(JSON.stringify({ sdkVersion, ...result, durationMs, status }, null, 2));
    if (result.error) process.exitCode = 1;
  } catch {
    console.error('FAIL: Could not load the installed Omega SDK or local .env configuration.');
    process.exitCode = 1;
  }
}
