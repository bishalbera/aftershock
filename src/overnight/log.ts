import { appendFileSync, closeSync, constants, createReadStream, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { campaignPattern, Hold } from '../campaign/identity.ts';
import type { QualityReport } from '../quality/workflow.ts';
import { privateDirectory } from '../tirion/workspace.ts';
import type { AgentMetric } from '../omega/models.ts';
import type { HandoffPhase } from './agents.ts';
import { combine, type Counts, type Profile } from './measure.ts';

const MiB = 1024 * 1024;
export const storageCap = 256 * MiB;
const freeReserve = 128 * MiB;
const closeReserve = MiB;
export type Estimate = { bytesPerBatch: number; estimatedShiftBytes: number; trialsPerSecond: number };
export type End = { state: 'target-reached' | 'smoke-complete' | 'cancelled' | 'held'; reason: string; measurementMs: number;
  completedBatches: number; totals: Counts; requestsReserved: number; requestsSent: number; estimate: Estimate | null; bytes: number };
export type Event =
  | { event: 'start'; targetMs: number; requestCeiling: number; sourceDigest: string; control: string }
  | { event: 'quality'; phase: 'startup' | 'closeout'; source: 'public-read' | 'offline-fixture'; result: QualityReport; matchesShift: boolean; maintainerAction: string }
  | { event: 'reservation'; phase: HandoffPhase; requestsReserved: number }
  | { event: 'handoff'; phase: HandoffPhase; metric: AgentMetric; status: string; runId: string | null; batch?: number; order?: string[] }
  | { event: 'batch'; batch: number; profile: Profile; startedAt: string; durationMs: number; complete: boolean;
    totals: Counts; conditions: (Counts & { condition: string })[]; retries: number; evidenceRef: string }
  | { event: 'unexpected'; batch: number; caseId: string; verdict: string; findings: string[]; evidenceRef: string }
  | { event: 'pilot'; estimate: Estimate }
  | ({ event: 'end' } & End);
export type Line = Event & { shiftId: string; revision: string; mode: 'smoke' | 'live'; at: string };

function ensureSpace(path: string) {
  const { bavail, bsize } = statfsSync(path);
  if (bavail * bsize < freeReserve) throw new Hold('Reserved disk space reached; shift stopped.');
}

export function openLog(root: string, id: string, revision: string, mode: Line['mode']) {
  const runs = join(root, 'runs');
  const publicParent = join(runs, 'overnight');
  const state = join(root, '.aftershock');
  const privateParent = join(state, 'overnight');
  for (const folder of [runs, publicParent, state, privateParent]) privateDirectory(folder, true);
  ensureSpace(publicParent);
  ensureSpace(privateParent);
  const directory = join(privateParent, id);
  mkdirSync(directory, { mode: 0o700 });
  const scratch = join(directory, 'scratch');
  mkdirSync(scratch, { mode: 0o700 });
  const logPath = join(publicParent, `${id}.jsonl`);
  const summaryPath = join(publicParent, `${id}.md`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_APPEND;
  const raw = openSync(join(directory, 'evidence.jsonl'), flags, 0o600);
  let log: number;
  try { log = openSync(logPath, flags, 0o600); } catch (error) { closeSync(raw); throw error; }
  let bytes = 0;
  function append(fd: number, value: unknown, ending = false) {
    const line = JSON.stringify(value) + '\n';
    const length = Buffer.byteLength(line);
    if (length > closeReserve / 2 || bytes + length > storageCap - (ending ? 0 : closeReserve)) throw new Hold('Shift evidence storage limit reached.');
    appendFileSync(fd, line);
    fsyncSync(fd);
    bytes += length;
  }
  return { logPath, summaryPath, scratch, get bytes() { return bytes; }, checkSpace() { ensureSpace(publicParent); ensureSpace(directory); },
    event(event: Event) { append(log, { ...event, shiftId: id, revision, mode, at: new Date().toISOString() }, event.event === 'end'); },
    evidence(value: unknown) { append(raw, value); }, close() { try { closeSync(log); } finally { closeSync(raw); } } };
}

type Gate = Extract<Line, { event: 'quality' }>;
function gateLine(item: Gate) {
  const { result, matchesShift } = item;
  const coverage = result.conditions.find(c => c.metric === 'new_coverage' && c.scope === 'new-code');
  return `- ${item.phase} (${item.source}): ${matchesShift ? result.verdict : 'HOLD — expected SHA mismatch'}; scope ${result.scope}; expected ${result.expectedSha ?? 'unavailable'}; analyzed ${result.analyzedSha ?? 'unavailable'}; analysis ${result.analysisId ?? 'unavailable'} at ${result.analysisDate ?? 'unavailable'}; observed ${result.observedAt}; new-code coverage ${coverage ? `${coverage.actualValue}%` : 'unavailable'}.`;
}

export async function morningReport(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > storageCap) throw new Hold('Unsafe overnight log.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const opened = fstatSync(fd);
  if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size || !stat.size) {
    closeSync(fd); throw new Hold('Overnight log was empty or replaced.');
  }
  const reader = createInterface({ input: createReadStream(path, { fd, end: stat.size - 1 }), crlfDelay: Infinity });
  let start: Extract<Line, { event: 'start' }> | undefined;
  let end: Extract<Line, { event: 'end' }> | undefined;
  let first: Extract<Line, { event: 'unexpected' }> | undefined;
  const gates: Gate[] = [];
  const handoffs: Extract<Line, { event: 'handoff' }>[] = [];
  const conditions = new Map<string, Counts>();
  let trials = 0, batches = 0, retries = 0;
  try {
    for await (const text of reader) {
      const line = JSON.parse(text) as Line;
      if (end || (start && (line.shiftId !== start.shiftId || line.revision !== start.revision || line.mode !== start.mode)) ||
          (!start && line.event !== 'start')) throw new Hold('Inconsistent overnight log boundaries.');
      if (line.event === 'start') {
        if (start || !campaignPattern.test(line.shiftId)) throw new Hold('Invalid overnight shift start.');
        start = line;
      } else if (line.event === 'end') end = line;
      else if (line.event === 'quality') gates.push(line);
      else if (line.event === 'handoff') handoffs.push(line);
      else if (line.event === 'unexpected') first ??= line;
      else if (line.event === 'batch') {
        trials += line.totals.trials; batches++; retries += line.retries;
        for (const item of line.conditions) {
          const old = conditions.get(item.condition);
          conditions.set(item.condition, old ? combine(old, item) : item);
        }
      }
    }
  } finally { reader.close(); }
  if (!start || (end && end.totals.trials !== trials)) throw new Hold('Incomplete or inconsistent overnight log.');
  const actions = [...new Set(gates.filter(gate => !gate.matchesShift || gate.result.verdict !== 'MAIN_PASS').map(gate => gate.maintainerAction))];
  if (first) actions.push(`Inspect private evidence ${first.evidenceRef} for the first unexpected observation.`);
  if (!end || end.state === 'held' || end.state === 'cancelled') actions.push('Review the stop reason. Do not treat this shift as completed qualification.');
  if (!actions.length) actions.push('Review the control trial counts and independent saved repair evidence separately.');
  const secs = (ms: number) => (ms / 1000).toFixed(2);
  return [ `# Aftershock ${start.mode === 'smoke' ? 'offline smoke — not qualification' : 'overnight shift'}`,
    '', `Shift ${start.shiftId} · commit ${start.revision}`, `Tested source digest: ${start.sourceDigest}`, `Control: ${start.control}.`,
    `Start ${start.at} · end ${end?.at ?? 'not recorded'}`, `Status: ${end ? `${end.state} — ${end.reason}` : 'incomplete'}.`,
    `Measurement: ${end ? `${secs(end.measurementMs)} s (excludes startup and closeout)` : 'no terminal duration'}; ${start.mode === 'smoke' ? 'smoke time limit' : 'requested interval'} ${secs(start.targetMs)} s.`,
    `${trials} repeated trials in ${batches} batches across ${conditions.size} distinct conditions; ${retries} observed retry/overlap trials. No automatic case retries.`,
    ...(end ? [`${end.totals.passed} passed, ${end.totals.failed} failed, ${end.totals.held} held; ${end.totals.duplicates} duplicate-ticket and ${end.totals.changedIds} changed-ID trials.`,
      `Model requests: ${end.requestsSent} sent, ${end.requestsReserved} reserved, ceiling ${start.requestCeiling}.`] : []),
    ...handoffs.map(h => `- ${h.phase}: ${h.status}; ${h.metric.requests} requests, ${h.metric.tokens?.totalTokens ?? 'unreported'} total tokens${h.batch ? `; measured batch ${h.batch}` : ''}.`),
    ...(end?.estimate ? [`Pilot: ${end.estimate.trialsPerSecond.toFixed(2)} trials/s; ${end.estimate.bytesPerBatch} bytes per batch; estimated 6.5-hour evidence ${end.estimate.estimatedShiftBytes} bytes.`] : []),
    '', '## Results by condition', '', '| Ordering / max parallel trials / scenario | Repeats | Fail rate | Holds | Mean / max ms |',
    '|---|---:|---:|---:|---:|', ...[...conditions].map(([key, c]) => `| ${key} | ${c.trials} | ${(100 * c.failed / c.trials).toFixed(1)}% | ${c.held} | ${Math.round(c.latencyMs / c.trials)} / ${c.maxLatencyMs} |`),
    '', '## Main quality gate', '', ...gates.map(gateLine), '',
    'Unpublished candidate: UNSCANNED; no candidate executed in this shift. Saved repair comparisons remain separate; v1 receipts are historical only.',
    '', '## Maintainer’s next action', '', ...actions.map(action => `- ${action}`), '' ].join('\n');
}

export async function saveMorning(logPath: string, summaryPath: string) {
  const markdown = await morningReport(logPath);
  writeFileSync(summaryPath, markdown, { flag: 'wx', mode: 0o600 });
}
