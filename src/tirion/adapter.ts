import { editPrompt, readPrompt } from './contract.ts';
import { tirionEnvironment, tirionPath } from './executables.ts';
import { runBounded, type ProcessFailure, type ProcessResult, type Runner } from './process.ts';

export type Operation = 'read' | 'edit';
type Failure = ProcessFailure | 'invalid-result' | 'connection' | 'permission' | 'incomplete' | 'cli-error' | 'invalid-answer';
export type AgentResult = {
  exitStatus: number | null; outcome?: string; usage?: Record<string, number>;
  failure?: Failure; identityConfirmed?: boolean; modelSteps?: number;
};

function usageOf(usage: unknown) {
  if (!usage || typeof usage !== 'object') return undefined;
  const tokens: Record<string, number> = {};
  const fields = 'cost' in usage && usage.cost && typeof usage.cost === 'object' ? usage.cost : usage;
  for (const [key, value] of Object.entries(fields)) {
    if (['input_tokens', 'output_tokens', 'cached_input_tokens', 'reasoning_output_tokens', 'total_tokens'].includes(key) &&
        Number.isSafeInteger(value) && value >= 0) tokens[key] = value;
  }
  return Object.keys(tokens).length ? tokens : undefined;
}

function classify(code: number | null, classification: string): Failure {
  if (classification === 'permission_fail') return 'permission';
  if (code === 143) return 'timeout';
  if (code === 130 || classification === 'cancelled') return 'cancelled';
  if (code === 75) return 'connection';
  if (classification === 'incomplete') return 'incomplete';
  return 'cli-error';
}

// Never pass through raw answers, session identifiers, errors or diagnostic text.
export function parseResult(operation: Operation | 'repair', result: ProcessResult): AgentResult {
  const { code: exitStatus, stdout, failure } = result;
  if (failure) return { exitStatus, failure };
  let data;
  try {
    data = JSON.parse(stdout);
  } catch {
    return { exitStatus, failure: exitStatus === 0 ? 'invalid-result' : classify(exitStatus, '') };
  }
  const outcome = data?.outcome?.status;
  if (data?.schema_version !== 1 || data.exit_code !== exitStatus ||
      !['completed', 'incomplete', 'failed', 'cancelled'].includes(outcome)) {
    return { exitStatus, failure: 'invalid-result' };
  }
  const modelSteps = Number.isSafeInteger(data.model_steps) && data.model_steps >= 0 ? data.model_steps : undefined;
  const summary = { exitStatus, outcome, modelSteps, usage: usageOf(data.usage) };
  if (exitStatus !== 0 || data.exit_classification !== 'success' || outcome !== 'completed' || data.error) {
    return { ...summary, failure: classify(exitStatus, data.exit_classification) };
  }
  if (modelSteps === undefined || modelSteps < 1 ||
      typeof data.final_text !== 'string' || !data.final_text.trim() || data.final_text.length > 2048) {
    return { ...summary, failure: 'invalid-answer' };
  }
  if (operation === 'read') {
    const answer = data.final_text;
    const identityConfirmed = /repo(?:sitory)?/i.test(answer) && /build/i.test(answer) && /job/i.test(answer);
    if (!identityConfirmed) return { ...summary, failure: 'invalid-answer' };
    return { ...summary, identityConfirmed };
  }
  return summary;
}

export function liveRunner(): Runner {
  const binary = tirionPath();
  return (args, options) => runBounded(tirionPath(binary), args, options);
}

export async function version(run: Runner, cwd: string, signal?: AbortSignal) {
  const result = await run(['--version'], { cwd, env: tirionEnvironment(), timeoutMs: 5000, signal });
  const match = /^tirion (\d+(?:\.\d+){2,4}(?:\+[a-f0-9]{1,64})?)$/.exec(result.stdout.trim());
  if (result.failure || result.code !== 0 || !match) return undefined;
  return match[1];
}

export async function headless(run: Runner, cwd: string, operation: Operation, signal?: AbortSignal) {
  const read = operation === 'read';
  const seconds = read ? 90 : 120;
  const args = argumentsFor(read, seconds, 6);
  args.push('--prompt', read ? readPrompt : editPrompt);
  const result = await run(args, { cwd, env: tirionEnvironment(), timeoutMs: (seconds + 5) * 1000, signal });
  return parseResult(operation, result);
}

function argumentsFor(read: boolean, seconds: number, requests: number, editTool: 'write_file' | 'apply_patch' = 'write_file') {
  const args = [
    '--mode', read ? 'ask' : 'build', '--access', 'workspace', '--prompt-permission-mode', 'fail-on-ask',
    '--shell-sandbox', 'required', '--no-subagents', '--no-memory-auto-save', '--ephemeral', '--quiet',
    '--allow-tool', 'read_slice', '--max-model-requests', String(requests), '--format', 'result-json', '--timeout', String(seconds),
  ];
  if (!read) args.push('--allow-tool', editTool);
  return args;
}

export async function repairSession(run: Runner, cwd: string, prompt: string, requests: number,
  onSpawn: (pid: number) => void, signal?: AbortSignal) {
  if (!Number.isSafeInteger(requests) || requests < 1 || requests > 12 || !prompt.startsWith('You are the repair engineer for Aftershock.') ||
      Buffer.byteLength(prompt) > 36_000) throw new Error('Invalid repair bounds');
  const args = argumentsFor(false, 240, requests, 'apply_patch');
  args.push('--prompt', prompt);
  const result = await run(args, { cwd, env: tirionEnvironment(), timeoutMs: 245_000, signal, onSpawn });
  const agent = parseResult('repair', result);
  if (!agent.failure && agent.modelSteps! > requests) agent.failure = 'invalid-result';
  return agent;
}
