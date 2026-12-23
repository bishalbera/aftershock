# Aftershock operations guide

[Back to Aftershock](../README.md)

## Run locally

Use Node.js 22.18 or newer with npm. Node runs the TypeScript directly.
On macOS and Ubuntu, campaign revision checks require system Git at `/usr/bin/git`.
Verify it with `/usr/bin/git --version`. Aftershock does not search the parent
`PATH` for Git. The tests need no credentials or live services. CI runs on Node.js 26.x.

```sh
npm ci
npm run check:sqlite
npm test
```

The SQLite check imports `node:sqlite` without creating a database. Tests use
synthetic jobs, temporary SQLite files and loopback HTTP only. The identity
contract in `src/job-identity.ts` encodes `[repository, buildId, jobId]` as a
JSON array. Neither delivery ID nor error text identifies a job.

## Reproduce the baseline

```sh
npm run reproduce
```

This writes one sanitized JSON report per scenario under `runs/milestone-a/`,
replacing the previous reports. Each trial starts a new inbox on an ephemeral
loopback port and a fresh file-backed database. Each delivery runs in its own
worker process. The harness uses a separate IPC channel and a 10-second trial
deadline; a timer never decides when to inject a fault.

| Report | Controlled action | Required behavior |
| --- | --- | --- |
| `normal.json` | Deliver once | One row; reply matches its ID |
| `before-send.json` | Stop a ready worker before allowing the POST, then retry | Zero rows at interruption; one after retry |
| `lost-ack.json` | Five consecutive trials: commit, withhold the HTTP response, stop the worker, retry | One row; retry returns the original ID |
| `concurrent.json` | Hold both requests in flight before processing either | One row; both replies return the same ID |
| `distinct.json` | Deliver two builds with the same error text | Two rows with distinct IDs |

The inbox atomically accepts an optional idempotency key. Without a key each
POST creates a ticket. For lost acknowledgements, the inbox sends the commit
receipt over IPC before writing any HTTP headers. The harness waits for the
worker's `SIGKILL` exit, reads SQLite independently, releases the barrier and
starts a new worker against the same inbox. Compare `evidence.commit` and
`beforeRetry` with `replies` and `rows` in each trial. The verifier opens the
database read-only and derives identity from the stored job columns.

`PASS` and `FAIL` describe the writer, not whether the experiment ran. An
observed failure is a valid reproduction. Missing evidence or a timeout yields
`HOLD` and a nonzero command exit. Temporary databases are removed on cleanup;
reports omit raw errors, paths and messages.

`npm run reproduce` always exercises `sample/writer.ts`. Tests also run two
isolated workers from `tests/fixtures/` through the same barriers and verifier.
The unkeyed worker must expose duplicates; the keyed worker must reuse the
original ID. Tests compare the sample's verdicts with its actual rows and
replies, so repairing the sample does not invalidate the negative control.

## Coverage and SonarQube Cloud

Run `npm run test:coverage` to run the tests and write `coverage/lcov.info`.
On pushes to `main` and pull requests, the Build workflow runs tests in a
read-only job. The SonarQube job checks the LCOV report, authenticates via
GitHub OIDC and gets the organization and project keys from the auth action.
It analyzes `src/` and `sample/` as source and `tests/` as tests. The job fails
if the quality gate fails or does not return a result within 300 seconds.

Read main’s public gate for the exact committed `HEAD` without starting a scan:

```sh
npm run quality:check
npm run --silent quality:check -- --json
```

The check uses the latest default-branch analysis only if its commit matches `HEAD`,
then reads that analysis’s gate. Uncommitted edits are not covered. `MAIN_PASS`
exits 0; `MAIN_FAIL` (with failing conditions) and `HOLD` (including a missing or
mismatched scan) exit 1. Local repair verdicts are separate: even a green main
leaves an unpublished candidate `UNSCANNED`. Independent reliability trials can
continue regardless of the gate. Save the sanitized JSON output for reporting as
needed; this opt-in command writes no files, uses no token or model, and is not
run by tests or CI.

## Reproduce the recorded checks

From the repository root after `npm ci`, run these commands separately. The first two work offline with fixed agent responses and real worker processes. The third makes a read-only network request to check the committed checkout against SonarQube’s latest main analysis.

```sh
npm run investigate:offline
npm run campaign:demo
npm run quality:check
```

The original writer should fail six trials and pass three controls. The recovery demonstration kills its own coordinator and resumes the same campaign. Check for four recovered results, five new cases and empty arrays for `repeatedCompleted` and `repeatedAgents`. The two Omega run IDs should differ. The live Planner can order cases differently.

### How the recording was made

The video shows the [saved 6.5-hour run](../runs/overnight/README.md) followed by a separate live campaign, `242f78d4`. The earlier run stayed held. The live campaign made two Omega model requests. A local recording helper paused after the fourth completed trial for the interruption, resumed the investigation and passed its validated findings to Tirion.

The recording used an isolated controller checkout with explicit Tirion model selection, guidance on the supported regression test syntax and an extended test timeout. The helper is local to the recording setup. The public commands above reproduce individual checks. The repository’s live repair and verification commands are documented in this guide and can incur provider charges during agent execution.

After review, the patch passed independent verification under policy v2. The helper checked the two-file diff against its reviewed SHA-256 digest before a separate human-approved publication step created [draft PR #2](https://github.com/bishalbera/aftershock/pull/2) from base `4a5e6eadd3033b29b169984df55f09888df702d4`. The helper and controller changes are outside that PR. The video shortens waits and labels the compressed interruption sequence.

## Verify a pull request

Use the PR number and full commit ID from the recording to check [draft PR #2](https://github.com/bishalbera/aftershock/pull/2). This command reads the current checks and consumes no model requests.

```sh
npm run --silent quality:pr -- 2 3850161b9a5c70fc006a0f02b8cd35c27d4be748
```

The read-only Omega workflow checks the public GitHub PR before and after reading the latest check runs for the requested commit. It requires the same repository, an open PR targeting `main`, and stable head and base commits. It verifies SonarQube Cloud’s own PR check, including its project and PR link, alongside the GitHub Actions tests and SonarQube job. It uses no token, model or local patch state.

- `PR_PASS` exits zero when all three checks succeed.
- `PR_FAIL` reports a confirmed failure. Review the failing check before changing the patch.
- `HOLD` covers missing or ambiguous evidence, stale commits, unfinished checks and network or rate limits. Check GitHub and rerun after the current analysis finishes.

Both non-passing outcomes exit 1. If the head changes, review the new diff and use its full SHA. The check does not verify private receipts, approve code, publish changes or merge a PR. The separate `quality:check` command only inspects the main branch.

## Live Omega connectivity probe

After `npm ci`, set `OMEGA_MODEL` in the ignored `.env` file to an available
`provider:model` identifier and set only its matching credential. Use
`ANTHROPIC_API_KEY` for `anthropic` or `claude`, `OPENAI_API_KEY` for `openai`,
or `GEMINI_API_KEY` (alternatively `GOOGLE_API_KEY`) for `google` or `gemini`.
Use `.env.example` as a template only if you don't already have `.env`.
Node's native loader leaves existing shell variables in effect.

```sh
npm run omega:probe
```

This opt-in command may incur **one billable request**. It runs the Aftershock
Investigator through Omega's TypeScript SDK with a fixed synthetic lost-ack
example, no tools or memory, no retries and a 30-second deadline. It prints
only the SDK version, model identity, authentication outcome, answer, duration,
reported token counts when available and PASS/FAIL. A failure exits nonzero;
there is no simulated fallback. PASS confirms connectivity, not the technical
correctness of the diagnosis. Neither `npm test` nor CI runs the live probe.

## Investigate the current writer

```sh
npm run investigate:offline
npm run investigate:offline -- --export
```

Offline uses **deterministic model fixtures**, not live reasoning. It still runs
one real [Omega workflow](https://docs.futureagi.com/docs/omega/orchestration/workflows/)
and nine fresh SQLite trials. It does not read `.env` or replay saved reports.

For an opt-in run using the configured provider credentials, use `npm run investigate:live`.
This can bill **up to two requests**: one Planner and one Investigator. The
provider has no agent tools, skills or memory. Each role gets one turn and a
single HTTP attempt, with no retries, redirects or offline fallback. The limit
is 30 seconds per model request, 10 seconds per trial and 180 seconds overall.
The live command is not part of the tests or CI. Only the synthetic contract,
catalog, validated plan, bounded trial observations and summaries go to the
agents. Treat their prose as advice, not proof of the diagnosis.

1. **Aftershock Planner** receives the invariant and scenario catalog. A schema
   and a deterministic tool enforce one entry per scenario. The order, risk
   priorities, rationale, expected invariants and controls are the agent's.
2. **Case tools** expand the approved order into nine sequential steps. Each
   calls `runTrial` with a fixed scenario and independently checked evidence.
   Case IDs such as `lost-ack-3` are stable across orderings. Five lost-ack
   trials always run consecutively. No agent can supply a worker or commands.
3. **Aftershock Investigator** receives the validated plan, case records and
   aggregate counts through the graph. Its structured diagnosis must cite
   existing cases and match their actual verdicts and findings.
4. **Decision tool** checks the mandatory sequence and re-verifies snapshots.
   Complete passing evidence is `HEALTHY`. `REPAIR_REQUIRED` needs all failures
   cited, two matching reproductions of the same scenario, a supported
   hypothesis, a repair proposal and regression tests. Missing observations,
   an invalid response, provider failure, low confidence on failures or a
   single unreproduced failure means `HOLD` (nonzero exit). Neither agent can
   approve a repair. Repeated observations support investigation, not certainty.

Each investigation command starts a **new** campaign. The summary counts
trials exhibiting each finding, not extra rows. Offline runs report zero
provider requests; token counts are omitted when unavailable. `--export` on
an investigation or resume copies only the sanitized combined report to
`runs/investigations/<campaign-id>.json`. Review it before sharing. This does
not replace `runs/milestone-a/`.

## Crash recovery

Run these from the same checkout and working directory that started the
investigation. Replace `<campaign-id>` with a UUID printed by `campaign:list`.

```sh
npm run campaign:list
npm run campaign:status -- <campaign-id>
npm run campaign:resume -- <campaign-id>
npm run campaign:resume -- <campaign-id> --export
```

Use **one** resume command for an interrupted campaign, not both. Resuming a
live campaign can spend its remaining model budget. Use the original provider
and model. No command converts offline work into live work or vice versa.
`campaign:status` shows mode, status, completed and remaining counts, latest
checkpoint, run IDs, reserved requests, recovery count and decision. A running
campaign whose coordinator lost ownership is shown as `interrupted`. A
completed or held campaign is terminal. A blocked resume exits nonzero with
HOLD; never delete a receipt to force another execution. Legacy report-only
folders are preserved, not migrated, and do not appear in the durable list.

### Pull the plug locally

```sh
npm run campaign:demo
# Optional: start a separate demonstration and export its recovery summary
npm run campaign:demo -- --export
```

The offline parent forks a coordinator. After case four, the coordinator first
commits its receipt and the full Omega checkpoint, then signals over IPC and
blocks. The parent sends SIGKILL only to that child, confirms its exit, reads
SQLite and launches a fresh process for the same campaign. It checks the
original four receipt hashes, the five new attempts, run IDs and agent records.
A failed audit exits nonzero. The recovery summary is `recovery.json` in the
private campaign directory. Export writes `runs/recoveries/<campaign-id>.json`.
The kill, harness, SQLite observations and Omega resume are real; the two
model answers are deterministic fixtures. This demo does not contact a provider.

### Persistence and limits

- `.aftershock/<campaign-id>/campaign.sqlite` is authoritative. `campaign`
  binds the original input, version, Git revision, source digest, model
  identity, lifecycle and final report. `runs` links each new Omega run to its
  prior boundary; `checkpoints` stores every full snapshot and `steps` stores
  successful node results. SQLite transactions use FULL synchronous writes.
  The JSON mirrors for inspection are materialized when the campaign finishes.
- A separate `owner.sqlite` writer transaction provides single-host ownership.
  The OS releases the lock on process death. The coordinator never steals a
  lock based on PID age. Use a trusted local filesystem with SQLite locking.
- Each experiment key covers campaign, source, scenario, trial, synthetic
  input and contract version. `attempts` records starts and interruptions.
  `experiments` stores a unique completion and receipt in one transaction.
  On restart the coordinator checks identities, checksums, receipts and the
  independent verifier before calling `app.resumeWorkflow` with the original
  input, checkpoint, steps and prior checkpoints. A tool interrupted after
  commit reuses its result. An unfinished isolated attempt without a receipt
  is retried in a fresh database, never counted twice. The SDK tool journal is
  per invocation; the campaign ledger handles cross-process reconciliation.
- `agents` reserves a live request before dispatch and stores each validated
  answer, timing and token usage. If the answer precedes its Omega checkpoint,
  the adapter returns it without contacting the provider. Unresolved billable
  intent is `uncertain` and HOLD, even if dispatch itself is uncertain. Check
  provider usage before starting any replacement. No external exactly-once
  guarantee is assumed. The 180-second deadline applies per coordinator;
  final elapsed time includes downtime, while demo recovery time measures the
  fresh process through exit.
- Recovery requires an intact first checkpoint, compatible workflow and the
  same checkout content. Restore a trusted backup for corruption or missing
  records. Digests detect accidental changes, not malicious local rewriting.
  Scratch databases from an abrupt exit are discarded on validated resume.
  No distributed failover or automatic retry of held campaigns is included.
  Resuming an investigation does not authorize a repair.

## Headless Tirion probes

These are **opt-in live sessions** and may incur model charges. They are not
part of `npm test`, the campaign demo or CI. Run from a trusted local macOS or
Ubuntu checkout with a reviewed `HEAD` and Tirion already signed in using its
normal user settings and protected credential store. Check `tirion --version`
and `tirion help headless` first. Aftershock uses `/usr/bin/git` and defaults
to `~/.local/bin/tirion` in the OS user's home. `AFTERSHOCK_TIRION_PATH` may
select that absolute path, `/usr/local/bin/tirion` or `/usr/bin/tirion` only.
Use a real executable, not a symlink or writable shared installation.

```sh
npm run tirion:probe
npm run tirion:edit-probe
```

- **Read:** Ask mode reads `README.md` and `src/job-identity.ts`. A completed
  structured answer must mention repository, build and job; this is a
  connectivity check, not a semantic proof. No change is permitted.
- **Edit:** Build mode writes just `tests/aftershock-probe.test.ts`. It must
  reproduce a reviewed test template. Aftershock checks the exact source and
  the reviewed `jobKey` implementation digest before running the single file
  with Node permissions, narrow read grants and no inherited credentials or
  npm hooks. Any other generated code is held, not executed. Re-review the
  digest if `jobKey` changes. This is not a sandbox for arbitrary programs.

Both use [Tirion headless mode](https://www.tirioncode.com/docs/automation/)
with `--access workspace`, `--prompt-permission-mode fail-on-ask`, an ephemeral
session, required shell sandbox, no subagents, and only `read_slice` plus
`write_file` for the edit. No shell, Git, web or publishing tools are allowed.
Saved policy is still in effect: review your Tirion settings and hooks. Any
required interactive approval stops the probe instead of being auto-approved.
Only the OS user's HOME, a fixed system PATH and locale are supplied. No
`.env`, provider key, GitHub or Sonar environment variable is forwarded.
Environment-only sign-ins and custom Tirion homes are not supported. The CLI
has a six-request turn cap and 90/120 second read/edit deadlines. An outer
watchdog adds five seconds for shutdown. Aftershock never retries the session.

Each operation creates `.aftershock/repairs/<operation-id>/` exclusively. A
private shallow local Git repository supplies a detached worktree of the
verified commit, not the dirty checkout or its remotes. No untracked files,
campaign state or installed dependencies are copied. The base preflight
rejects links and known private paths; this is not a secret scanner. Use only
reviewed commits. The disposable `sample/` directory and its `writer.ts` are
read-only during the prompt to block normal writes and replacements. This is
not isolation from a hostile process running as the same OS user. The
workspace permission is not a per-file write sandbox:
the independent validator checks HEAD, index, modes, links, ignored and
untracked entries, and file contents after the run. It also compares primary
HEAD, index and tracked/nonignored files with their pre-run snapshot.

A successful probe removes the disposable tree and private Git store. The
sanitized `result.json` remains private; it never stores the answer, session
ID, stderr or raw provider errors. `HOLD` exits nonzero. Failed or interrupted
workspaces are left for manual review. Inspect `intent.json`, `workspace.json`
and `tree/` before cleanup; `reconcileWorkspace` inspects an existing ID without
reissuing an edit. Never treat a missing result as a successful operation.
No probe edits `sample/writer.ts`, invokes Omega or publishes a repair.

## Generate a repair candidate

Run from the repository root, with a reviewed Git `HEAD` and `npm ci` complete.
The sample, harness, verifier, investigation inputs and dependencies must match
that revision. Do not use a working copy of the sample to test a proposed fix.

```sh
npm run repair:offline
npm run repair:list
npm run repair:status -- <repair-id>
npm run repair:diff -- <repair-id>
```

Each `repair:offline` or `repair:live` starts a new **investigation**, not
necessarily a new edit. Offline runs real Omega workflows, worker processes,
SQLite trials and Git, with deterministic Planner, Investigator and Tirion
fixtures and **zero external model requests**. `tests/fixtures/repair.ts` adapts
the existing positive-control worker into a synthetic candidate. Its model step
is simulated. A fixture patch is a pipeline exercise, not evidence of live model
performance. `repair:diff` prints untrusted private source for local review;
do not pipe it into a shell.

### First live run (opt in, potentially billable)

1. Configure the Omega provider and model in the ignored `.env`. Confirm the trusted Tirion executable, user sign-in and reviewed local settings. The
   Omega key is **not** passed to Tirion. Check `npm run repair:list` for
   unresolved work first.
2. Run **one** command: `npm run repair:live`. To lower the Tirion request
   cap, use `npm run repair:live -- --max-requests 8` instead (integer 1–12,
   default 12). There is no fallback to offline mode. Live commands are never
   part of the test suite or CI.
3. Inspect the printed repair ID with `repair:status` and `repair:diff` above.
   `HOLD` exits nonzero for a run or status check. Do not rerun a live command
   to resume an edit: even when the edit is deduplicated, another investigation
   may incur charges.

### Omega handoff and eligibility

`src/repair/workflow.ts` composes two serial registered Omega tools, with one
attempt each, no node cache and separate timeouts. The investigation tool runs
the durable investigation graph unchanged (up to two live Omega requests). The repair tool
receives only the campaign ID, decision, mode and request count. Neither agent
can choose executable paths, a workspace, commands or access.

- `HEALTHY` → `NO_REPAIR_NEEDED`; `HOLD` → preserve evidence and stop.
  Neither starts Tirion nor creates an operation worktree.
- `REPAIR_REQUIRED` → reopen the campaign SQLite snapshot, verify its version,
  integrity manifest, completed Omega history, validated agent answers and nine
  distinct case receipts. Re-run the independent verifier, citation, passing
  control, reproduction and decision checks. A JSON report cannot authorize an
  edit. The broad campaign source digest must still match. A second check compares
  tested files to the base Git blobs, including the sample, harness, verifier,
  job identity, scenarios and Omega sources. Generated `runs/` evidence is not
  part of the tested source. Local orchestration code is bound by the campaign
  digest, not copied into the candidate; the worktree is the committed revision.
- Build one bounded JSON request for all related failures: actual case IDs,
  commit receipts, stored rows and logical keys, replies, termination and
  overlap evidence, passing controls and validated Investigator advice. Tirion
  must inspect the implementation, write a regression first and choose its own
  repair. No patch or replacement line is supplied by the live controller.

Tirion runs in a private detached worktree with Build mode, workspace access,
`fail-on-ask`, required sandbox, ephemeral state, no memory saving or subagents,
and **only** `read_slice` and `apply_patch`. The CLI timeout is 240 seconds
plus a five-second outer shutdown allowance. It may not run Git, a shell or tests.
Headless probes retain their writer protection. During repair only `sample/writer.ts`
and `tests/regression/retry.test.ts` are eligible for acceptance. These limits
are checked independently after execution, not a per-file OS sandbox.

### Durable state, artifacts and recovery

`.aftershock/repairs/repairs.sqlite` stores outer Omega checkpoints, campaign
links and atomic lifecycle records. A separate SQLite writer lock serializes
local repair activity. The fingerprint binds base SHA, campaign source digest,
target, contract version and canonical scenario/finding sets, not timestamps,
model text, ticket UUIDs or run IDs. Offline and live have separate candidates.
Repeated matching campaigns link to the first operation (`linkedCampaignId`
identifies the later investigation). One attempt is supported; no automatic retry.

`ELIGIBLE → WORKSPACE_READY → TIRION_RUNNING → VALIDATING → CANDIDATE_READY`.
The launch intent is durable before starting the child. On restart, list or
inspect the existing ID. Reconciliation checks ownership, recorded process and
workspace state; an uncertain launch or partial edit is marked `INTERRUPTED`
then `HOLD`, never silently overwritten or reissued. An intact completion
receipt and matching digests allow deterministic artifact validation to finish
without another session. A held operation can block later attempts on the same
base. Preserve the private directory and investigate manually. Missing or
incompatible campaign state fails closed; an interrupted investigation can
still be recovered with `campaign:resume` without launching Tirion.

Under `.aftershock/repairs/<repair-id>/`, `intent.json`, `workspace.json` and
`request.json` bind the private `repository.git/` and `tree/` to the operation.
`result.json` summarizes the outcome. The SQLite ledger is authoritative.
`candidate.patch` includes **both** the writer and initially untracked test.
`candidate-manifest.json` records the base, mode, SHA-256 before/after file
hashes and patch digest. A separate temporary Git index generates the patch;
Aftershock actually applies it to clean base files and compares both digests.
Neither the primary checkout nor the candidate index is staged.

**`CANDIDATE_READY` means structural checks passed, not that the fix works.**
The checks include a nonexecuting TypeScript and test/assertion screen,
filesystem inventory, modes, links, protected paths, private Git metadata and
primary checkout integrity. They do not prove test quality, edit order or
correctness. Generated repair code is never executed during generation. A separate verification
receipt can establish local behavior without changing the generated artifacts. The
real SonarQube Cloud gate remains required before recommending remote review.

## Verify a saved candidate locally

Run from the project root after `npm ci` (including dev dependencies). Policy 2
requires Node.js 26.1 or newer to attribute harness calls to their active Node test.
Use the same private `.aftershock/` state that holds the archived candidate and campaign.
Review the entire patch, including any subprocess or filesystem behavior in both
files. The following hash is an explicit acknowledgement of those exact bytes,
not an approval inferred from the Tirion result:

```sh
npm run repair:diff -- <repair-id>
# Compare the displayed patch to the file you review and hash:
shasum -a 256 .aftershock/repairs/<repair-id>/candidate.patch
npm run repair:verify -- <repair-id> --reviewed-patch <sha256>
npm run repair:verify-status -- <repair-id>
# JSON on stdout only; review before sharing:
npm run --silent repair:verify-status -- <repair-id> --export
# Inspect an old receipt without claiming a current-policy pass:
npm run repair:verify-status -- <repair-id> --historical
```

Without a matching digest the command checks the archive and returns `HOLD`
without executing the candidate. The local Omega verification workflow does not
load `.env`, call a model, edit source, resume an investigation or invoke a live
repair. `repair:verify-status` reads the latest versioned receipt; it does not
repeat verification. A newer controller verifies the campaign source digest
against the historical Git objects, not against its own checkout; incompatible
history or dependencies are held rather than rebased or substituted.

1. Check the repair ledger, successful launch receipt, original campaign history,
   private worktree, exact patch paths and both file digests. Reconstruct two
   independent Git trees from the recorded base: one with just the new test,
   one with the exact patch. Keep the original repair result and manifest intact.
2. Replay the nine recorded cases in both trees with the historical committed
   harness and independent verifier. Compare the original findings, the replayed
   rows and IDs, interruption and overlap evidence, and passing controls.
3. Require the same named tests to run. A trusted preload records the committed
   harness result inside each named test. Policy 2 accepts a conservative source
   subset: a direct `runTrial` call with a literal retry scenario, documented
   harness evidence bindings, and either direct comparison of final and pre-retry
   rows (`lost-ack`) or direct comparison of the overlapping trial's row count to
   one (`concurrent`). Match the Node assertion's source location and operand
   digest to that exact test observation, then require duplicate-ticket evidence
   from the same scenario in the independent replay. Neither a bare `2 !== 1`
   nor an unrelated assertion after `runTrial` qualifies. Assertions outside the
   supported subset, ambiguous source, skips and setup errors yield `HOLD`.
   This verifies the supported data path, not arbitrary JavaScript equivalence or
   the intentions of a test author. Both candidate tests and independent replay
   must pass. Then run strict, no-emit TypeScript (ES2023 for `toSorted()`) and the
   whole historical offline suite. Verification never installs packages or runs
   npm hooks.

### Restart and inspect

Repeat the same `repair:verify` command, including the reviewed SHA-256, after
interruption. The per-repair SQLite writer lock excludes competing verifiers.
A private journal under `.aftershock/verifications/v2/<repair-id>/` binds exact
historical base, patch and reconstructed trees, Node/tooling and policy versions.
It commits each baseline or candidate case receipt together with the attempt
transition, before the Omega checkpoint. Restart validates both archives, the
journal and checkpoint history. Completed work keeps its receipt ID, including a
case committed before its checkpoint; unfinished work is marked interrupted and
rerun on clean inputs. This does not rerun the investigation or edit. A complete
matching result is reused without executing generated code; missing or corrupt
records and incompatible identities block instead of silently starting over.

`LOCAL_PASS` exits 0 only for a current-policy local pass. `REJECTED` means a
contradicted requirement or demonstrated failure; `HOLD` means unresolved,
invalid or incomplete evidence. Both exit 1. An unfinished verification cannot
become a pass. `--historical` deliberately exits 1 even when showing a v1
`LOCAL_PASS`: the archived verdict is readable but never upgraded. None of these
verdicts imply remote approval.

The private receipt mirror includes the actual commands, result counts, tree
identities, evidence digests and timings. `--export` emits only the versioned
summary with tree identities, counts, verdict, recovery events and opaque
receipt IDs/checksums. It omits local paths, test names, patch contents, ticket
rows, prompts, databases, traces and credentials.

**Execution boundary:** The verifier runs reviewed code as the current OS user. Temporary
checkouts and copies of the locked installed packages exclude private project
state. Fixed subprocess commands use a fresh private HOME and scratch directory,
no inherited provider or publishing credentials, no coverage write path, and
bounded output, deadlines, process-group cleanup and an orphan watchdog for
owned commands. The SQLite/loopback harness
still forks local workers. These are hygiene and integrity controls, not an OS
sandbox: a hostile same-user program can access other local files, use the
network or escape its process group. Do not authorize unreviewed code. For code
that cannot be trusted, use a separate disposable OS account or VM with no
credentials or host mounts. Local hashes do not resist malicious same-user rewrites.

Keep credentials and raw traces private. Use `.aftershock/` for local state
and `runs/` only for reviewed, sanitized evidence. Nothing publishes by default.

## Overnight reliability demonstration

```sh
npm run overnight:smoke
npm run overnight:preflight -- --max-requests 2
# Explicit paid launch, after committing/reviewing the tested sources and configuring Omega:
caffeinate -i npm run overnight:live -- --max-requests 2
npm run overnight:report -- <shift-id>
npm run overnight:audit -- <shift-id>  # offline, read-only reconciliation of saved evidence
# Separate offline interruption and recovery demonstration:
npm run campaign:demo
```

Smoke and preflight run four short batches with offline agent/quality fixtures, no
network, and a measured storage estimate. Live targets 6.5 hours of measurement
(not including startup/closeout). Each full batch has the existing nine cases;
planner and rotated order alternate with one or three independent trials in flight.
The shift runs the original sample writer as the vulnerable control, not the saved
candidate. Two requests buy a Planner and a reserved final Investigator; a higher
ceiling permits interim reviews only for new unexpected evidence, at most hourly.
The main gate is read at both ends and does not interrupt the trials or approve a patch.

Sanitized append-only JSONL and morning Markdown go to `runs/overnight/`. Private
trial evidence and Omega checkpoints go to `.aftershock/overnight/`. The shift
stops on cancellation, incomplete observations, source drift or resource limits;
an interrupted log is not qualification. The shift does not resume itself. Use
`campaign:demo` to demonstrate the existing short-campaign recovery, never by
interrupting a qualification shift.
