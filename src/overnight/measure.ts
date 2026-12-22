import { Hold } from '../campaign/identity.ts';
import { casesFor, executeCase, independentTrials, verifiedRecord, type Trial } from '../omega/evidence.ts';
import type { Plan } from '../omega/contracts.ts';

export const targetMs = 6.5 * 60 * 60 * 1000;
export const trialMs = 10_000;
export const profiles = [
  { ordering: 'planner', workers: 1 }, { ordering: 'rotated', workers: 3 },
  { ordering: 'planner', workers: 3 }, { ordering: 'rotated', workers: 1 },
] as const;
export const smokeBatches = profiles.length;
export type Profile = typeof profiles[number];
export type Counts = { trials: number; passed: number; failed: number; held: number; duplicates: number; changedIds: number;
  latencyMs: number; maxLatencyMs: number };

export function summarize(trials: Trial[]): Counts {
  return { trials: trials.length, passed: trials.filter(t => t.verdict === 'PASS').length, failed: trials.filter(t => t.verdict === 'FAIL').length,
    held: trials.filter(t => t.verdict === 'HOLD').length, duplicates: trials.filter(t => t.findings.includes('duplicate-ticket')).length,
    changedIds: trials.filter(t => t.findings.includes('retry-id-changed')).length,
    latencyMs: trials.reduce((n, t) => n + t.durationMs, 0), maxLatencyMs: Math.max(0, ...trials.map(t => t.durationMs)) };
}

export function combine(a: Counts, b: Counts): Counts {
  return { trials: a.trials + b.trials, passed: a.passed + b.passed, failed: a.failed + b.failed, held: a.held + b.held,
    duplicates: a.duplicates + b.duplicates, changedIds: a.changedIds + b.changedIds, latencyMs: a.latencyMs + b.latencyMs,
    maxLatencyMs: Math.max(a.maxLatencyMs, b.maxLatencyMs) };
}

export function unexpected(trial: Trial) {
  if (trial.scenario !== 'lost-ack' && trial.scenario !== 'concurrent') return trial.verdict !== 'PASS';
  return trial.verdict !== 'FAIL' || trial.findings.length !== 2 ||
    !trial.findings.includes('duplicate-ticket') || !trial.findings.includes('retry-id-changed');
}

export async function measure(plan: Plan, profile: Profile, scratch: string, shouldStop: () => boolean) {
  const order = plan.orderedScenarios.map(item => item.scenario);
  if (profile.ordering === 'rotated') order.push(order.shift()!);
  const cases = casesFor(order);
  const trials: Trial[] = [];
  for (let i = 0; i < cases.length && !shouldStop(); i += profile.workers) {
    // Every case owns a separate database and inbox. Concurrency limits trials,
    // not deliveries within the existing concurrent retry scenario.
    const wave = await Promise.all(cases.slice(i, i + profile.workers).map(item => executeCase(item, trialMs, undefined, { scratch })));
    trials.push(...wave);
    if (wave.some(item => item.verdict === 'HOLD')) break;
  }
  const observed = trials.filter(t => t.verdict !== 'HOLD');
  if (!observed.every(verifiedRecord) || !independentTrials(observed)) throw new Hold('Invalid or reused observations within the batch.');
  return trials;
}

export function byCondition(trials: Trial[], profile: Profile) {
  return [...new Set(trials.map(item => item.scenario))].map(scenario => ({
    condition: `${profile.ordering}/${profile.workers}/${scenario}`, ...summarize(trials.filter(item => item.scenario === scenario)),
  }));
}
