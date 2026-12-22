import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { contractVersion, hash, Hold, sourceIdentity } from '../campaign/identity.ts';
import { archivedEvidence, completedEvidence } from '../campaign/restore.ts';
import { openStore } from '../campaign/storage.ts';
import { parsePlan } from '../omega/contracts.ts';
import { decide, mandatory, validateDiagnosis } from '../omega/evidence.ts';
import { scenarios } from '../scenarios.ts';
import { policies } from '../tirion/changes.ts';
import { digest, git, verifyBase } from '../tirion/git.ts';

export type Handoff = {
  campaignId: string; mode: 'offline' | 'live'; decision: ReturnType<typeof decide>; omegaRequests: number;
};
const application = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));

// The campaign digest binds the entire running coordinator (including any
// local development edits). Separately compare the actual subject, harness
// and verifier bytes to Git, including untracked files and ignoring no Git flags.
const directories = ['sample', 'src/harness', 'src/verifier', 'src/omega'];
const files = ['src/job-identity.ts', 'src/scenarios.ts', 'src/protocol.ts', 'src/campaign/coordinator.ts',
  'src/campaign/ledger.ts', 'src/campaign/storage.ts', 'scripts/investigate.ts', 'package-lock.json'];
function subject(root: string) {
  const paths = [...files];
  for (const folder of directories) {
    if (!lstatSync(join(root, folder)).isDirectory()) throw new Hold('Unsafe source directory.');
    for (const entry of readdirSync(join(root, folder), { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory() || entry.name === '.gitkeep') continue;
      if (!entry.isFile()) throw new Hold('Unsafe source entry.');
      paths.push(join(entry.parentPath, entry.name).slice(root.length + 1));
    }
  }
  return paths;
}

export function verifySource(base: string, sourceDigest: string, mode: Handoff['mode']) {
  const root = realpathSync(process.cwd());
  const current = sourceIdentity();
  if (current.revision !== base || current.digest !== sourceDigest || (mode === 'live' && root !== application)) {
    throw new Hold('Stale source.');
  }
  verifyBase(root, base);
  const tracked = git(root, 'ls-tree', '-rz', '--name-only', base, '--', ...directories, ...files)
    .split('\0').filter(path => path && !path.endsWith('/.gitkeep'));
  const expected = new Set(tracked);
  if (files.some(path => !expected.has(path)) || !expected.has(policies.repair[0])) throw new Hold('Missing target.');
  const baseFiles = tracked.map(path => ({ path, content: digest(git(root, 'show', `${base}:${path}`)) }));
  for (const checkout of new Set([application, root])) {
    if (!isDeepStrictEqual(new Set(subject(checkout)), expected)) throw new Hold('Source inventory changed.');
    if (git(checkout, 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--name-only', base, '--', ...directories, ...files) ||
        lstatSync(join(checkout, policies.repair[1]), { throwIfNoEntry: false })) throw new Hold('Conflicting source changes.');
    for (const { path, content } of baseFiles) {
      const absolute = join(checkout, path);
      if (realpathSync(absolute) !== absolute || digest(readFileSync(absolute)) !== content) {
        throw new Hold('Source differs from the repair base.');
      }
    }
    const manifest = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));
    const original = JSON.parse(git(root, 'show', `${base}:package.json`));
    // The new CLI entry points do not participate in worker execution.
    for (const key of Object.keys(manifest.scripts)) {
      if (key.startsWith('repair:') && !(key in original.scripts)) delete manifest.scripts[key];
    }
    if (!isDeepStrictEqual(manifest, original)) throw new Hold('Package configuration changed.');
  }
}

export function eligibility(handoff: Handoff) {
  return campaignEvidence(handoff);
}

export function historicalEligibility(handoff: Handoff, tree: string, base: string) {
  verifyBase(tree, base);
  const paths = git(tree, 'ls-tree', '-rz', '--name-only', base, '--',
    'package.json', 'package-lock.json', 'src', 'sample', 'scripts', 'tests/fixtures')
    .split('\0').filter(path => path.endsWith('.ts') || path === 'package.json' || path === 'package-lock.json')
    .sort((a, b) => a.localeCompare(b, 'en'));
  const identity = () => ({ revision: base, digest: hash(paths.map(path => [path, git(tree, 'show', `${base}:${path}`)])) });
  return campaignEvidence(handoff, identity);
}

function campaignEvidence(handoff: Handoff, historical?: () => ReturnType<typeof sourceIdentity>) {
  const { campaignId, mode } = handoff;
  const db = openStore(campaignId, false, true);
  try {
    db.exec('BEGIN');
    const { row, trials, agents, history } = historical ? archivedEvidence(db, campaignId, historical) : completedEvidence(db, campaignId);
    const plan = parsePlan(agents[0].output);
    const diagnosis = validateDiagnosis(agents[1].output, trials);
    const decision = decide(plan, trials, diagnosis);
    const recorded = history.previousSteps.find(step => step.nodeId === 'decision')?.output as { content?: unknown };
    if (decision === 'HOLD' || trials.length !== mandatory.length || row.mode !== mode ||
        decision !== row.decision || decision !== recorded?.content || decision !== handoff.decision ||
        agents.reduce((n, agent) => n + agent.metric.requests, 0) !== handoff.omegaRequests) {
      throw new Hold('Unverified investigation decision.');
    }
    if (decision === 'HEALTHY') return undefined;
    if (mode === 'offline' && row.model !== 'offline') throw new Hold('Wrong worker.');
    const baseCommit = String(row.revision);
    const sourceDigest = String(row.digest);
    if (!historical) verifySource(baseCommit, sourceDigest, mode);
    const failures = trials.filter(t => t.verdict === 'FAIL');
    const affectedScenarios = scenarios.filter(name => failures.some(t => t.scenario === name));
    const verifiedFindings = affectedScenarios.map(scenario => ({ scenario,
      findings: [...new Set(failures.filter(t => t.scenario === scenario).flatMap(t => t.findings))]
        .sort((a, b) => a.localeCompare(b, 'en')),
    }));
    const fingerprint = hash([baseCommit, sourceDigest, policies.repair[0], contractVersion, verifiedFindings]);
    return { ...handoff, baseCommit, sourceDigest, affectedScenarios, verifiedFindings, fingerprint, trials, diagnosis };
  } finally {
    db.close();
  }
}
export type Eligible = NonNullable<ReturnType<typeof eligibility>>;
