import { isDeepStrictEqual as equal } from 'node:util';
import { campaignPattern, hash, input } from '../campaign/identity.ts';
import { parsePlan, type Plan } from '../omega/contracts.ts';
import { aggregate, validateDiagnosis, type Trial } from '../omega/evidence.ts';
import { requireEvidence as check, timestamp } from './audit-stream.ts';
import type { Event } from './log.ts';
import type { Counts } from './measure.ts';

export type HandoffEvent = Extract<Event, { event: 'handoff' }>;
type Checkpoint = { id: string; phase: string; createdAt: string; graphFingerprint: string; superstep: number;
  state: { input: unknown; steps: { nodeId: string; status: string; error?: unknown; output?: { content?: string } | string }[] } };
type Run = { last: Checkpoint; time: number; terminal: boolean };
const namedId = (value: unknown, prefix: string): value is string => typeof value === 'string' &&
  value.startsWith(prefix) && campaignPattern.test(value.slice(prefix.length));

export function checkpointHistory() {
  const runs = new Map<string, Run>();
  const ids = new Set<string>();
  let previousTime = 0;
  return {
    add(value: unknown, batch: number) {
      const { run, checkpoint: cp } = value as { run: string; checkpoint: Checkpoint };
      check(namedId(run, 'workflow_run_') && cp && namedId(cp.id, 'workflow_checkpoint_') && !ids.has(cp.id) && ids.size < 256 &&
        typeof cp.graphFingerprint === 'string' && cp.graphFingerprint.length > 0 && ['after_superstep', 'finished', 'failed'].includes(cp.phase),
      'Invalid private checkpoint');
      const time = timestamp(cp.createdAt);
      const previous = runs.get(run);
      check(time >= previousTime && !previous?.terminal && Array.isArray(cp.state?.steps) && cp.state.steps.length >= 1 &&
        cp.state.steps.length <= 3 && cp.state.steps[0]?.nodeId === 'input' && cp.state.steps[0].status === 'succeeded' &&
        (!previous || (cp.superstep >= previous.last.superstep && cp.graphFingerprint === previous.last.graphFingerprint &&
          equal(cp.state.input, previous.last.state.input))) && (equal(cp.state.input, input) === (batch === 0)), 'Inconsistent private checkpoint order');
      previousTime = time;
      ids.add(cp.id);
      runs.set(run, { last: cp, time, terminal: cp.phase !== 'after_superstep' });
    },
    get size() { return runs.size; },
    inspect(event: HandoffEvent, at: number, order: string[] | undefined, cohorts: Map<number, string>, totals?: Counts) {
      check(namedId(event.runId, 'workflow_run_'), 'Missing handoff checkpoint identity');
      const run = runs.get(event.runId);
      check(run?.terminal && run.time <= at, 'Missing or late terminal handoff checkpoint');
      const cp = run.last;
      const [, agent, output] = cp.state.steps;
      const role = event.phase === 'plan' ? 'planner' : 'investigator';
      check(agent?.nodeId === role, 'Checkpoint role disagrees with public handoff');
      if (role === 'investigator') {
        const review = cp.state.input as { batch: number; trials: Trial[]; plan: Plan; summary: unknown; shiftTotals: Counts };
        check(review?.batch === event.batch && Array.isArray(review.trials) && cohorts.get(review.batch) === hash(review.trials) &&
          equal(review.summary, aggregate(review.trials)) && equal(review.plan?.orderedScenarios?.map(item => item.scenario), order) &&
          (!totals || equal(review.shiftTotals, totals)), 'Investigator input disagrees with measured evidence');
        if (event.status === 'HOLD') {
          check(cp.phase === 'failed' && agent.status === 'failed' && agent.output === undefined && !output,
            'Held Investigator checkpoint does not show a rejected diagnosis');
          const error = agent.error;
          return error === 'Unsafe agent output' || (error as { message?: unknown } | null)?.message === 'Unsafe agent output' ?
            'unsafe-agent-output' : 'investigator-failed';
        }
      }
      check(event.status === 'completed' && cp.phase === 'finished' && agent.status === 'succeeded' &&
        typeof agent.output === 'object' && typeof agent.output.content === 'string' && output?.nodeId === 'final' &&
        output.status === 'succeeded' && output.output === agent.output.content, 'Missing accepted handoff output');
      try {
        if (role === 'planner') {
          check(equal(parsePlan(agent.output.content).orderedScenarios.map(item => item.scenario), order), 'Planner order disagrees with checkpoint');
        } else validateDiagnosis(agent.output.content, (cp.state.input as { trials: Trial[] }).trials);
      } catch { check(false, 'Accepted handoff does not satisfy the existing validators'); }
      return 'accepted';
    },
  };
}
