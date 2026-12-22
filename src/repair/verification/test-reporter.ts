// Runs in Node's test controller, not in a candidate test process. Never forward
// test stdout, error messages, stacks or arbitrary assertion operands.
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type test from 'node:test';
import type { Result } from '../../verifier/index.ts';
import { readObservations } from './command-scratch.ts';

type TestEvent = { type: 'test:pass'; data: test.EventData.TestPass } |
  { type: 'test:fail'; data: test.EventData.TestFail } |
  { type: 'test:summary'; data: test.EventData.TestSummary };

export const duplicateFinding = 'duplicate-ticket';
export const changedIdFinding = 'retry-id-changed';
export function operandDigest(actual: unknown, expected: unknown, operator: unknown) {
  if (operator !== 'strictEqual' && operator !== 'deepStrictEqual') return undefined;
  try {
    const payload = JSON.stringify([operator, actual, expected]);
    if (payload.length <= 16_000) return createHash('sha256').update(payload).digest('hex');
  } catch { /* non-JSON operands cannot establish an attributable result */ }
  return undefined;
}

export type Observation = { name: string; result: Result };
function observations(): Observation[] {
  if (process.env.AFTERSHOCK_TEST_SCOPE !== 'regression') return [];
  return readObservations(process.env.AFTERSHOCK_COMMAND_SCRATCH) as Observation[];
}

function failure(err: Error | undefined, file?: string) {
  const wrapper = err as (Error & { failureType?: string }) | undefined;
  const cause = wrapper?.cause as (Error & { code?: string; actual?: unknown; expected?: unknown; operator?: string }) | undefined;
  if (wrapper?.failureType !== 'testCodeFailure' || cause?.name !== 'AssertionError' || cause.code !== 'ERR_ASSERTION') {
    return { reason: 'execution-error' } as const;
  }
  const frame = cause.stack?.split('\n').find(line => /^\s+at /.test(line));
  for (const path of file ? [pathToFileURL(file).href, file] : []) {
    const at = frame?.indexOf(`${path}:`) ?? -1;
    const line = at < 0 ? undefined : /^(\d+):\d+/.exec(frame!.slice(at + path.length + 1));
    if (line) return { reason: 'assertion', line: Number(line[1]), operands: operandDigest(cause.actual, cause.expected, cause.operator) } as const;
  }
  return { reason: 'external-assertion' } as const;
}

export type FailedTest = ReturnType<typeof failure>;
export type NamedTest = { name: string; nesting: number; file: string; failure?: FailedTest;
  attributed?: { scenario: string; assertion: string; evidenceHash: string } };
export type TestReport = { counts: { tests: number; failed: number; passed: number; skipped: number; cancelled: number; todo: number };
  success: boolean; files: string[]; named: NamedTest[]; observations?: Observation[] };

export default async function* report(source: AsyncIterable<TestEvent>) {
  const named: NamedTest[] = [];
  const files = new Set<string>();
  for await (const event of source) {
    if (event.type === 'test:pass' || event.type === 'test:fail') {
      const data = event.data;
      if (data.file) files.add(relative(process.cwd(), data.file));
      if (process.env.AFTERSHOCK_TEST_SCOPE === 'regression' && data.details.type !== 'suite') {
        const bad = event.type === 'test:fail' ? failure(event.data.details.error, data.file) : undefined;
        named.push({ name: data.name.slice(0, 240), nesting: data.nesting,
          file: data.file ? relative(process.cwd(), data.file) : '', failure: bad });
      }
    } else if (event.type === 'test:summary' && !event.data.file) {
      const sorted = [...files].sort((a, b) => a.localeCompare(b, 'en') || (a < b ? -1 : Number(a > b)));
      yield JSON.stringify({ counts: event.data.counts, success: event.data.success, named, files: sorted, observations: observations() }) + '\n';
    }
  }
}
