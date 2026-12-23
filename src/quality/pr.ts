import { randomUUID } from 'node:crypto';
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep,
  InMemoryOmegaDurableTaskJournalStore } from '@future-agi/omega-core';
import { getJson } from './sonar.ts';

const repo = 'bishalbera/aftershock';
const api = `https://api.github.com/repos/${repo}`;
const required = [
  ['sonarqubecloud', 'SonarCloud Code Analysis'],
  ['github-actions', 'Tests and coverage'],
  ['github-actions', 'SonarQube'],
] as const;
const object = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value) ?
  value as Record<string, unknown> : {};
const isSha = (value: unknown): value is string => typeof value === 'string' && value.length === 40 && /^[a-f0-9]+$/.test(value);
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

type Status = 'success' | 'failure';
type Evidence = { result: 'pass' | 'fail'; baseSha: string; checks: Record<string, Status> };
type Observation = Evidence | { result: 'incomplete' | 'drift' | 'unavailable' };

function baseSha(value: unknown, number: number, sha: string) {
  const pr = object(value);
  const head = object(pr.head);
  const base = object(pr.base);
  return pr.number === number && pr.state === 'open' && object(head.repo).full_name === repo &&
    object(base.repo).full_name === repo && base.ref === 'main' && head.sha === sha && isSha(base.sha) ? base.sha : null;
}

function isSonarLink(value: unknown, number: number) {
  if (typeof value !== 'string') return false;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && url.origin === 'https://sonarcloud.io' && !url.username && !url.password &&
    url.searchParams.getAll('id').length === 1 && url.searchParams.get('id') === 'bishalbera_aftershock' &&
    url.searchParams.getAll('pullRequest').length === 1 && url.searchParams.get('pullRequest') === String(number);
}

function matchRun(runs: Record<string, unknown>[], slug: string, name: string, number: number, sha: string) {
  const matches = runs.filter(run => run.name === name && object(run.app).slug === slug);
  if (matches.length !== 1) return null;
  const run = matches[0];
  if (run.head_sha !== sha || run.status !== 'completed') return null;
  if (slug === 'sonarqubecloud' && !isSonarLink(run.details_url, number)) return null;
  return run.conclusion === 'success' || run.conclusion === 'failure' ? run.conclusion : null;
}

function checks(value: unknown, number: number, sha: string, base: string): Observation {
  const { total_count, check_runs } = object(value);
  const invalid = { result: 'incomplete' } as const;
  // A truncated page cannot establish uniqueness.
  if (!Array.isArray(check_runs) || total_count !== check_runs.length) return invalid;
  const runs = check_runs.map(object);
  if (runs.some(run => typeof run.name !== 'string' || typeof object(run.app).slug !== 'string')) return invalid;
  const conclusions: Record<string, Status> = {};
  for (const [slug, name] of required) {
    const status = matchRun(runs, slug, name, number, sha);
    if (!status) return invalid;
    conclusions[name] = status;
  }
  const failed = Object.values(conclusions).includes('failure');
  return { result: failed ? 'fail' : 'pass', baseSha: base, checks: conclusions };
}

async function observe(number: number, sha: string, transport: typeof fetch, signal?: AbortSignal): Promise<Observation> {
  const pr = `${api}/pulls/${number}`;
  try {
    const before = baseSha(await getJson(pr, transport, signal), number, sha);
    if (!before) return { result: 'drift' };
    const runs = await getJson(`${api}/commits/${sha}/check-runs?filter=latest`, transport, signal);
    const after = baseSha(await getJson(pr, transport, signal), number, sha);
    return before === after ? checks(runs, number, sha, before) : { result: 'drift' };
  } catch {
    return { result: 'unavailable' };
  }
}

function decide(number: number | null, expectedSha: string | null, observation?: Observation) {
  const report = { schemaVersion: 1, scope: 'pr' as const, number, expectedSha };
  if (observation && 'checks' in observation) {
    const verdict = observation.result === 'pass' ? 'PR_PASS' : 'PR_FAIL';
    const sonarQube = `https://sonarcloud.io/dashboard?id=bishalbera_aftershock&pullRequest=${number}`;
    return { ...report, verdict, checks: observation.checks, baseSha: observation.baseSha, sonarQube, problem: null };
  }
  let problem = 'PR quality evidence was unavailable.';
  if (number === null || expectedSha === null) problem = 'Invalid PR number or expected SHA.';
  if (observation?.result === 'drift') problem = 'PR does not match the required head and base, or changed during the read.';
  if (observation?.result === 'incomplete') problem = 'Required checks are incomplete or ambiguous.';
  return { ...report, verdict: 'HOLD', problem, baseSha: null, checks: null, sonarQube: null };
}

export async function checkPrQuality(number: number, expectedSha: string, transport = fetch) {
  const hold = decide(isNumber(number) ? number : null, isSha(expectedSha) ? expectedSha : null);
  if (!isNumber(number) || !isSha(expectedSha)) return { ...hold, steps: [] };

  const read = tool({ name: 'read_pr_checks', description: 'Read public PR evidence and recheck the head and base.',
    execute(_input, context) { return observe(number, expectedSha, transport, context.signal); } });
  const evaluate = tool({ name: 'decide_pr_gate', description: 'Decide the gate for this exact PR revision.',
    inputSchema: { observation: 'object' },
    execute({ observation }: { observation: Observation }) { return decide(number, expectedSha, observation); } });
  const graph = defineWorkflow({ name: 'Aftershock PR quality check', version: '1', stepDefaults: { retry: { maxAttempts: 1 } },
    steps: [inputStep(), toolStep('checks', read, { arguments: {}, config: { timeout: 13_000 } }),
      toolStep('decision', evaluate, { arguments: { observation: '{{nodes.checks.content}}' } }),
      outputStep('final', { inputFrom: 'nodes.decision.content' })] });
  try {
    const app = createOmega({ autoTracing: false, askAgents: false, modelRetry: false,
      journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: randomUUID() } });
    const run = await app.runWorkflow(graph, { number, expectedSha }, { maxConcurrency: 1, nodeCache: false });
    const result = run.status === 'succeeded' && run.output ? run.output as ReturnType<typeof decide> : hold;
    return { ...result, steps: run.steps.map(step => step.nodeId) };
  } catch {
    return { ...hold, steps: [] };
  }
}
