# Aftershock

Aftershock asks whether a local CI ticket worker can recover when the inbox
saves a ticket but the worker never receives the reply. A retry must return
that ticket's ID without creating a second row.

**Milestone B.2:** a local crash simulator, independent verifier and two-agent
Omega investigation workflow. The sample deliberately keys writes by delivery
ID, so a redelivery can create a duplicate. Investigations are read-only with
respect to the application: no automatic repair, publication or PR creation.

## Run locally

Use Node.js 22.18 or newer with npm. Node runs the TypeScript directly.
The tests need no credentials or live services. CI runs on Node.js 26.x.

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

## Milestone B.1: live Omega connectivity probe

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

## Milestone B.2: investigate the current writer

```sh
npm run investigate:offline
npm run investigate:offline -- --export
```

Offline uses **deterministic model fixtures**, not live reasoning. It still runs
one real [Omega workflow](https://docs.futureagi.com/docs/omega/orchestration/workflows/)
and nine fresh SQLite trials. It does not read `.env` or replay saved reports.

For an opt-in run using the B.1 credentials, use `npm run investigate:live`.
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

Each invocation creates `.aftershock/<campaign-id>/` with a private `report.json`,
full Omega checkpoints linked to the workflow run ID and one receipt per case.
The summary counts trials exhibiting each finding, not extra rows. Offline
runs report zero provider requests; token counts are omitted when unavailable.
`--export` on either command copies only the sanitized report to a new
`runs/investigations/<campaign-id>.json`. Review it before sharing. It never
replaces `runs/milestone-a/`. B.2 records progress but does not resume it:
restarting starts a new campaign. Durable reconciliation is deferred to B.3.

Keep credentials and raw traces private. Use `.aftershock/` for local state
and `runs/` only for reviewed, sanitized evidence. Nothing publishes by default.

[MIT License](LICENSE)
