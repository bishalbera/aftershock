import { campaignPattern, Hold } from '../../campaign/identity.ts';
import { sha256 } from './archive.ts';
import { policyVersion, verifierVersion, type Verification } from './receipt.ts';
import type { TestReport } from './test-reporter.ts';

const sha1 = /^[a-f0-9]{40}$/;
const phase = /^(?:(?:baseline|candidate)_(?:lost_ack_[1-5]|normal_1|before_send_1|concurrent_1|distinct_1|regression)|typecheck|suite)$/;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

function tests(report?: TestReport) {
  if (!report) return undefined;
  const { tests, passed, failed, skipped, cancelled, todo } = report.counts;
  if (![tests, passed, failed, skipped, cancelled, todo].every(count)) throw new Hold('Invalid export test counts.');
  return { tests, passed, failed, skipped, cancelled, todo };
}

function trials(report?: NonNullable<Verification['counts']['baseline']>) {
  if (!report) return undefined;
  const { total, passed, failed, held, findings } = report;
  if (![total, passed, failed, held].every(count) || total !== passed + failed + held) throw new Hold('Invalid export trial counts.');
  const publicFindings = ['duplicate-ticket', 'retry-id-changed', 'missing-ticket', 'incorrect-deduplication', 'returned-id-mismatch',
    'write-before-send', 'commit-mismatch', 'unexpected-job'];
  const selected = publicFindings.map(finding => [finding, findings[finding] ?? 0] as const);
  if (selected.some(([, n]) => !count(n))) throw new Hold('Invalid export findings.');
  return { total, passed, failed, held, findings: Object.fromEntries(selected.filter(([, n]) => n)) };
}

// Explicit projection. Never copy test names, raw observations, commands,
// local paths or model strings, even when the private receipt contains them.
export function exportVerification(report: Verification) {
  const { candidate, trees, mode, verdict } = report;
  if (report.verifierVersion !== verifierVersion || report.policyVersion !== policyVersion || !candidate ||
      !campaignPattern.test(report.repairId) || !campaignPattern.test(candidate.campaignId) || !sha1.test(candidate.base) ||
      !sha256.test(candidate.patchDigest) || !['offline', 'live'].includes(mode ?? '') ||
      !['LOCAL_PASS', 'HOLD', 'REJECTED'].includes(verdict)) throw new Hold('No current-policy summary available to export.');
  if (trees && (!sha256.test(trees.baseline) || !sha256.test(trees.candidate))) throw new Hold('Invalid tree identity.');
  const references = (report.completions ?? []).map(({ phase: slot, id, digest }) => {
    if (!phase.test(slot) || !campaignPattern.test(id) || !sha256.test(digest)) throw new Hold('Invalid export evidence reference.');
    return { phase: slot, id, digest };
  });
  const runId = (run: string) => run.startsWith('workflow_run_') && campaignPattern.test(run.slice('workflow_run_'.length));
  const recovery = (report.recovery ?? []).map(({ run, resumedFrom, recovered, interrupted }) => {
    if (!runId(run) || (resumedFrom && !runId(resumedFrom)) || !recovered.every(id => campaignPattern.test(id)) ||
        !interrupted.every(slot => phase.test(slot))) throw new Hold('Invalid export recovery event.');
    return { run, resumedFrom, recovered, interrupted };
  });
  const typecheck = report.commands.find(command => command.name === 'typecheck');
  return { schemaVersion: 1, verifierVersion, policyVersion, repairId: report.repairId, campaignId: candidate.campaignId,
    fixture: mode === 'offline', baseCommit: candidate.base, patchDigest: candidate.patchDigest, verdict, remoteApproval: false,
    baseline: { identity: trees?.baseline, replay: trials(report.counts.baseline), regression: tests(report.tests.baselineRegression) },
    candidate: { identity: trees?.candidate, replay: trials(report.counts.candidate), regression: tests(report.tests.candidateRegression),
      typecheck: typecheck ? typecheck.code === 0 && !typecheck.failure ? 'PASS' : 'not-passed' : 'not-run', suite: tests(report.tests.suite) },
    recovery, evidence: references, durationMs: typeof report.durationMs === 'number' && count(report.durationMs) ? report.durationMs : undefined };
}
