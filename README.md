# Aftershock

Aftershock asks whether a local CI ticket worker can recover when the inbox
saves a ticket but the worker never receives the reply. A retry must return
that ticket's ID without creating a second row.

**Current milestone:** job identity only. The worker, SQLite inbox, crash
harness and Omega workflow are not implemented yet.

## Run locally

Use Node.js 22.18 or newer with npm. Node runs the TypeScript directly.
The tests need no credentials or live services. CI runs on Node.js 26.x.

```sh
npm ci
npm run check:sqlite
npm test
```

The SQLite check imports `node:sqlite` without creating a database. The test
checks `src/job-identity.ts`: the key encodes `[repository, buildId, jobId]`
as a JSON array. Neither delivery ID nor error text identifies a job. Two
builds with identical errors still need separate tickets.

## Coverage and SonarQube Cloud

Run `npm run test:coverage` to run the tests and write `coverage/lcov.info`.
On pushes to `main` and pull requests, the Build workflow runs tests in a
read-only job. The SonarQube job checks the LCOV report, authenticates via
GitHub OIDC and gets the organization and project keys from the auth action.
It analyzes `src/` and `sample/` as source and `tests/` as tests. The job fails
if the quality gate fails or does not return a result within 300 seconds.

## Plan for one developer

1. **Reproduce the crash locally.** Add a disposable worker and a separate
   SQLite inbox under `sample/`. After committing, the inbox signals the
   harness and holds the reply. Stop only the worker the harness started,
   then retry against the same database. Use synthetic inputs in `scenarios/`.
2. **Verify independently.** Compare persisted rows with returned ticket IDs
   for normal delivery, interruption before sending, lost acknowledgement,
   concurrent retries and different jobs with matching errors. Missing evidence
   means HOLD. A healthy baseline needs no repair.
3. **Coordinate with [Omega](https://github.com/future-agi/omega).** Use only
   public `@future-agi` packages. The planner orders cases; the investigator
   explains reproducible failures. Deterministic tools enforce required cases,
   control processes, verify results and save checkpoints and case receipts
   so a restart can skip completed work.

Keep credentials and raw traces private. Use `.aftershock/` for local state
and `runs/` only for reviewed, sanitized evidence. Nothing publishes by default.

[MIT License](LICENSE)
