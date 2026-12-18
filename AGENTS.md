# Aftershock

Aftershock tests whether a CI ticket bot can recover from a crash without losing or duplicating work. It reproduces failures in a local sample, asks Tirion for a narrow repair, replays the failure and gives a maintainer evidence for review.

## The contract

- One failed job is identified by repository, build ID and job ID. Retrying that job must return the original ticket ID. Two distinct jobs with identical error messages must each get a ticket.
- The critical case is a crash after the inbox commits a ticket but before the worker receives the reply. Use an explicit signal from the inbox to control timing. Verify persisted rows and returned IDs independently.
- Test normal delivery, interruption before sending, lost acknowledgement, concurrent retries and distinct jobs with matching messages. Missing evidence means HOLD. A healthy baseline needs no repair.

## Engineering decisions

- Use TypeScript, Node.js 22.18 or later, npm and SQLite. Keep the coordinator, sample worker and inbox separate. Use synthetic inputs and interrupt only processes launched by the test harness.
- Build with Tirion. Use Omega for planning, investigation, handoffs and durable execution. Use public npm packages under `@future-agi/`. Check installed types before using SDK examples.
- Save full Omega checkpoints and per-case completion records. Keep the Aftershock campaign ID stable across restarts and link each Omega run ID. Reconcile unfinished work before repeating any edit or creating a draft PR.
- During automated repairs, limit changes to `sample/writer.ts` and `tests/regression/retry.test.ts`. Preserve the independent harness and acceptance criteria. This restriction applies to repair tasks only.
- Run SonarQube Cloud analysis through GitHub Actions. Have Omega read the result and send actionable findings to Tirion. Require the real SonarQube Cloud gate on the candidate revision before recommending review. Keep main green. Never weaken the gate or merge automatically.

## Working practices

- Implement only the requested milestone. For each change, run relevant available checks, summarize the diff and identify anything unverified. Keep the README commands accurate.
- Keep credentials, raw traces, databases and checkpoints out of Git. Only sanitized evidence belongs in `runs/`. Never fabricate results or run duration.
- Keep publication off by default. Never push or open a draft PR without explicit authorization.
- If `docs/aftershock-build-guide.md` exists, consult the relevant section for task details. Treat proposed commands as design targets until implemented.
