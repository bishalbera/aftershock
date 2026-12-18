import { jobKey } from '../job-identity.ts';
import type { Receipt } from '../protocol.ts';
import { deliveries, type Scenario } from '../scenarios.ts';
import type { StoredTicket } from './observe.ts';

export type Evidence = {
  replies: Receipt[];
  rows?: StoredTicket[];
  commit?: Receipt;
  stoppedBy?: NodeJS.Signals;
  beforeRetry?: StoredTicket[];
  overlap?: string[];
};

export type Result = {
  scenario: Scenario;
  verdict: 'PASS' | 'FAIL' | 'HOLD';
  findings: string[];
  evidence: Evidence;
};

function validReceipt(value: Receipt | undefined) {
  return typeof value?.ticketId === 'string' && value.ticketId.length > 0 &&
    typeof value.deliveryId === 'string' && value.deliveryId.length > 0;
}

function validSnapshot(rows: StoredTicket[] | undefined): rows is StoredTicket[] {
  return Array.isArray(rows) && rows.every(row => validReceipt(row) && typeof row.jobKey === 'string' && row.jobKey);
}

function observedBarrier(scenario: Scenario, evidence: Evidence) {
  const { commit, stoppedBy, beforeRetry, overlap } = evidence;
  const jobs = deliveries(scenario);
  if (scenario === 'concurrent') {
    return overlap?.length === jobs.length && jobs.every(job => overlap.includes(job.deliveryId));
  }
  if (scenario === 'lost-ack' || scenario === 'before-send') {
    if (stoppedBy !== 'SIGKILL' || !validSnapshot(beforeRetry)) return false;
    return scenario === 'before-send' || (validReceipt(commit) && commit?.deliveryId === jobs[0].deliveryId);
  }
  return true;
}

function checkInterruption(scenario: Scenario, evidence: Evidence, findings: Set<string>) {
  const { beforeRetry, commit, replies } = evidence;
  if (scenario === 'before-send' && beforeRetry?.length) findings.add('write-before-send');
  if (scenario !== 'lost-ack') return;
  const original = beforeRetry![0];
  if (beforeRetry!.length !== 1 || original.ticketId !== commit!.ticketId ||
      original.deliveryId !== commit!.deliveryId || original.jobKey !== jobKey(deliveries(scenario)[0])) {
    findings.add('commit-mismatch');
  }
  if (original && original.ticketId !== replies[0].ticketId) findings.add('retry-id-changed');
}

export function verify(scenario: Scenario, evidence: Evidence): Result {
  const { rows, replies } = evidence;
  const jobs = deliveries(scenario);
  const expectedReplies = scenario === 'before-send' || scenario === 'lost-ack' ? jobs.slice(1) : jobs;
  if (!validSnapshot(rows) || !observedBarrier(scenario, evidence) || !Array.isArray(replies) ||
      replies.length !== expectedReplies.length || !replies.every(validReceipt) ||
      !expectedReplies.every(job => replies.some(reply => reply.deliveryId === job.deliveryId))) {
    return { scenario, verdict: 'HOLD', findings: ['incomplete-evidence'], evidence };
  }

  const findings = new Set<string>();
  const keys = new Set(jobs.map(jobKey));
  for (const key of keys) {
    const matches = rows.filter(row => row.jobKey === key);
    if (!matches.length) findings.add('missing-ticket');
    if (matches.length > 1) findings.add('duplicate-ticket');
  }
  if (rows.some(row => !keys.has(row.jobKey))) findings.add('unexpected-job');
  for (const job of expectedReplies) {
    const reply = replies.find(item => item.deliveryId === job.deliveryId)!;
    if (!rows.some(row => row.jobKey === jobKey(job) && row.ticketId === reply.ticketId)) {
      findings.add('returned-id-mismatch');
    }
  }
  const returnedIds = new Set(replies.map(reply => reply.ticketId));
  if (returnedIds.size < keys.size) findings.add('incorrect-deduplication');
  if (returnedIds.size > keys.size) findings.add('retry-id-changed');
  checkInterruption(scenario, evidence, findings);
  return { scenario, verdict: findings.size ? 'FAIL' : 'PASS', findings: [...findings], evidence };
}
