import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { AgentWorkflowCheckpoint, AgentWorkflowStepResult } from '@future-agi/omega-core';
import { parsePlan } from '../omega/contracts.ts';
import { casesFor, independentTrials, validateDiagnosis, verifiedRecord, type Trial } from '../omega/evidence.ts';
import { hash, Hold, input, logicalId, sourceIdentity, workflowVersion } from './identity.ts';
import { verifyManifest } from './storage.ts';
import type { AgentRecord, History, Restored } from './ledger.ts';

export function metadata(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM campaign WHERE id=?').get(id);
  if (!row) throw new Hold('Campaign identity mismatch. Check the original ID.');
  if (row.version !== workflowVersion) throw new Hold('Incompatible workflow version. Use the original workflow.');
  if (row.mode !== 'offline' && row.mode !== 'live') throw new Hold('Invalid execution mode.');
  if (row.input !== JSON.stringify(input)) throw new Hold('Campaign input or reliability contract changed.');
  return row;
}

function historyFor(db: DatabaseSync): History {
  const saved = db.prepare('SELECT * FROM checkpoints ORDER BY seq').all();
  if (!saved.length) throw new Hold('No durable Omega checkpoint. Start a new campaign.');
  const previousCheckpoints = saved.map(row => {
    if (hash(row.payload) !== row.checksum) throw new Hold('Corrupt Omega checkpoint. Restore a trusted backup.');
    const cp: AgentWorkflowCheckpoint = JSON.parse(String(row.payload));
    if (cp.id !== row.id || !cp.graphFingerprint || !isDeepStrictEqual(cp.state.input, input)) {
      throw new Hold('Checkpoint identity or input mismatch.');
    }
    return cp;
  });
  const checkpoint = previousCheckpoints.at(-1)!;
  const previousSteps: AgentWorkflowStepResult[] = db.prepare('SELECT result FROM steps ORDER BY rowid').all()
    .map(row => JSON.parse(String(row.result)));
  if (!['after_superstep', 'finished'].includes(checkpoint.phase) ||
      !isDeepStrictEqual(previousSteps, checkpoint.state.steps) ||
      !isDeepStrictEqual(previousSteps.map(step => step.nodeId), checkpoint.completedNodeIds)) {
    throw new Hold('Incomplete or incompatible checkpoint step history.');
  }
  return { previousSteps, previousCheckpoints, checkpoint, runId: String(saved.at(-1)!.run_id) };
}

function restoredAgents(db: DatabaseSync, mode: string, history: History) {
  const agents: AgentRecord[] = [];
  for (const row of db.prepare('SELECT * FROM agents ORDER BY rowid').all()) {
    if (!row.output) {
      if (row.requests) throw new Hold('Unknown model request completion. Reconcile provider usage before any new campaign.');
      continue;
    }
    const metric = JSON.parse(String(row.metric));
    const expected = agents.length === 0 ? 'planner' : 'investigator';
    if (row.role !== expected || metric.role !== expected || metric.requests !== row.requests ||
        row.requests !== Number(mode === 'live')) throw new Hold('Agent history or request budget mismatch.');
    agents.push({ output: String(row.output), metric });
  }
  for (const role of ['planner', 'investigator']) {
    const step = history.previousSteps.find(step => step.nodeId === role);
    const record = agents.find(a => a.metric.role === role);
    if (step && (!record || (step.output as { content: string }).content !== record.output)) {
      throw new Hold('Missing or inconsistent agent completion record.');
    }
  }
  return agents;
}

function restoredTrials(db: DatabaseSync, id: string, digest: string, history: History, agents: AgentRecord[]) {
  const plan = agents[0] && parsePlan(agents[0].output);
  const expected = plan ? casesFor(plan.orderedScenarios.map(s => s.scenario)) : [];
  const steps = history.previousSteps.filter(s => s.nodeId.startsWith('case_'));
  const rows = db.prepare(`SELECT e.*, a.status FROM experiments e JOIN attempts a
    ON a.seq=e.attempt AND a.logical_id=e.logical_id AND a.case_id=e.case_id ORDER BY e.attempt`).all();
  if (rows.length < steps.length || rows.length > steps.length + 1) throw new Hold('Missing case receipts or invalid frontier.');
  const trials = rows.map((row, index) => {
    const item = expected[index];
    const trial: Trial = JSON.parse(String(row.result));
    if (!item || row.case_id !== item.caseId || trial.caseId !== item.caseId || trial.scenario !== item.scenario ||
        trial.trial !== item.trial || row.logical_id !== logicalId(id, digest, item) || row.status !== 'completed' ||
        row.receipt !== hash([row.logical_id, row.attempt, row.result]) || !verifiedRecord(trial)) {
      throw new Hold('Missing or invalid experiment evidence. Restore the original case records.');
    }
    if (steps[index] && !isDeepStrictEqual((steps[index].output as { content: unknown }).content, trial)) {
      throw new Hold('Experiment evidence disagrees with its Omega checkpoint.');
    }
    return trial;
  });
  if (!independentTrials(trials)) throw new Hold('Reused trial evidence. Restore independent observations.');
  if (agents[1]) validateDiagnosis(agents[1].output, trials);
  return trials;
}

export function restore(db: DatabaseSync, id: string, mode: string, model: string): Restored {
  const row = metadata(db, id);
  if (row.status !== 'running') throw new Hold('Campaign is terminal. Inspect campaign:status instead.');
  if (row.mode !== mode || row.model !== model) throw new Hold('Execution mode or model changed. Use the original configuration.');
  return validatedHistory(db, id, row);
}

// The repair gate reads a terminal campaign, never resumes or mutates it.
export function completedEvidence(db: DatabaseSync, id: string) {
  return completed(db, id, sourceIdentity);
}

// The archived repair gate supplies an identity reconstructed from verified Git
// objects. Resume and active repair admission still require the running source.
export function archivedEvidence(db: DatabaseSync, id: string, identity: () => ReturnType<typeof sourceIdentity>) {
  return completed(db, id, identity);
}

function completed(db: DatabaseSync, id: string, identity: () => ReturnType<typeof sourceIdentity>) {
  const row = metadata(db, id);
  if (row.status !== 'completed') throw new Hold('Investigation not completed.');
  const saved = validatedHistory(db, id, row, identity);
  const { checkpoint, previousSteps } = saved.history;
  const pending = db.prepare(`SELECT 1 FROM attempts a LEFT JOIN experiments e ON e.logical_id=a.logical_id
    WHERE a.status NOT IN ('completed','interrupted') OR a.ended IS NULL OR e.attempt IS NULL`).get();
  if (pending || checkpoint.phase !== 'finished' || previousSteps.at(-1)?.nodeId !== 'final' ||
      previousSteps.filter(step => step.nodeId.startsWith('case_')).length !== saved.trials.length ||
      saved.agents.length !== 2 || previousSteps.some(step => step.status !== 'succeeded')) {
    throw new Hold('Incomplete campaign history.');
  }
  return { ...saved, row };
}

function validatedHistory(db: DatabaseSync, id: string, row: ReturnType<typeof metadata>, identity = sourceIdentity) {
  const { revision, digest } = identity();
  if (revision !== row.revision || digest !== row.digest) throw new Hold('Tested revision or source content changed. Restore the original checkout.');
  verifyManifest(db);
  const history = historyFor(db);
  const agents = restoredAgents(db, String(row.mode), history);
  const trials = restoredTrials(db, id, digest, history, agents);
  return { history, agents, trials };
}
