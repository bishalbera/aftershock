import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { headless, liveRunner, version, type AgentResult, type Operation } from './adapter.ts';
import { probeFile } from './changes.ts';
import { verifyProbeTest } from './contract.ts';
import { ExecutableError } from './executables.ts';
import type { Runner } from './process.ts';
import { cleanupWorkspace, createWorkspace, inspectWorkspace, protectWriter, type Workspace } from './workspace.ts';

type ProbeFailure = AgentResult['failure'] | 'missing-installation' | 'unsafe-executable' | 'version' |
  'workspace' | 'unexpected-change' | 'verification' | 'cleanup';
export type ProbeRecord = Omit<AgentResult, 'failure'> & {
  operationId: string; operation: Operation; baseCommit?: string; tirionVersion?: string;
  startedAt: string; completedAt: string; durationMs: number; changedFiles: string[];
  primaryUnchanged?: boolean; testPassed?: boolean; cleaned: boolean;
  validation: 'PASS' | 'HOLD'; failure?: ProbeFailure;
};

function inspect(workspace: Workspace, record: ProbeRecord) {
  const result = inspectWorkspace(workspace, record.operation);
  record.primaryUnchanged = result.primaryUnchanged;
  // Unexpected filenames are untrusted input too. Keep them in the retained
  // checkout, not in printable records.
  record.changedFiles = result.changedFiles.map(path => path === probeFile ? path : '[unexpected]');
  if (!result.valid) record.failure ??= 'unexpected-change';
}

async function run(workspace: Workspace, record: ProbeRecord, signal?: AbortSignal, fixture?: Runner) {
  const runner = fixture ?? liveRunner();
  if (signal?.aborted) {
    record.failure = 'cancelled';
    return;
  }
  record.tirionVersion = await version(runner, workspace.tree, signal);
  if (!record.tirionVersion) {
    record.failure = signal?.aborted ? 'cancelled' : 'version';
    return;
  }
  if (signal?.aborted || !inspectWorkspace(workspace, 'read').valid) {
    record.failure = signal?.aborted ? 'cancelled' : 'unexpected-change';
    return;
  }
  const result = await protectWriter(workspace, () => headless(runner, workspace.tree, record.operation, signal));
  Object.assign(record, result);
  inspect(workspace, record);
  if (record.failure) return;
  let test: string | undefined;
  if (record.operation === 'edit') {
    test = await verifyProbeTest(workspace.tree, signal);
    record.testPassed = !!test;
    if (!test) {
      record.failure = signal?.aborted ? 'cancelled' : 'verification';
      return;
    }
  }
  if (signal?.aborted) {
    record.failure = 'cancelled';
    return;
  }
  try {
    cleanupWorkspace(workspace, test);
    record.cleaned = true;
    record.validation = 'PASS';
  } catch {
    record.failure = 'cleanup';
  }
}

export async function probe(root: string, operation: Operation, signal?: AbortSignal, fixture?: Runner) {
  const start = performance.now();
  const record: ProbeRecord = {
    operationId: randomUUID(), operation, startedAt: new Date().toISOString(), completedAt: '', durationMs: 0,
    exitStatus: null, validation: 'HOLD', changedFiles: [], cleaned: false,
  };
  let workspace: Workspace | undefined;
  try {
    workspace = createWorkspace(root, record.operationId);
    record.baseCommit = workspace.initial.base;
    await run(workspace, record, signal, fixture);
  } catch (error) {
    if (error instanceof ExecutableError) {
      record.failure = error.message === 'missing' ? 'missing-installation' : 'unsafe-executable';
    } else {
      record.failure ??= workspace ? 'unexpected-change' : 'workspace';
    }
  }
  record.completedAt = new Date().toISOString();
  record.durationMs = Math.round(performance.now() - start);
  if (workspace) {
    writeFileSync(join(workspace.directory, 'result.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  return record;
}
