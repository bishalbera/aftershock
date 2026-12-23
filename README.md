# Aftershock

**Aftershock helps CI engineers find and fix duplicate tickets caused by retries after a crash.**

When a build fails, a worker opens a ticket. If the worker crashes after saving it but before receiving a reply, the retry can open a second ticket. Two engineers can end up investigating the same failure.

Aftershock recreates that crash in a local sample app, checks the saved tickets, and tests a proposed fix against the same failures. **The Tirion patch in [draft PR #2](https://github.com/bishalbera/aftershock/pull/2/files) passed all 9 trials, up from 3.** The two new tests caught the bug on the original writer. The patch is awaiting human review.

[Reproduce the restart](#what-if-aftershock-itself-crashes) · [Try it locally](#try-it-locally) · [Overnight evidence](https://github.com/bishalbera/aftershock/blob/main/runs/overnight/README.md) · [CI](https://github.com/bishalbera/aftershock/actions/workflows/ci.yml) · [SonarQube](https://sonarcloud.io/dashboard?id=bishalbera_aftershock) · [Operations guide](docs/operations.md)

## Why a successful retry can still be wrong

In [a recorded crash on build 812](https://github.com/bishalbera/aftershock/blob/f7c2362572c7e0d11e9e555b9cae9d5df206b699/runs/milestone-a/lost-ack.json#L18-L50), SQLite had already saved ticket `dcf6c6c3` for `linux-unit`. The retry returned success with a different ticket, `fbb1af10`. **Both rows survived.**

The sample worker identifies requests by delivery ID. Every retry gets a new one. The patch identifies the job by repository, build ID, and job ID, so a retry finds the first ticket while a different job still gets its own.

## How it works

![Omega plans nine trials. Aftershock interrupts the worker and records both tickets. Tirion proposes an isolated change. After review, independent replay improves from three to nine passing trials. SonarQube checks main separately.](docs/architecture.svg)

1. **Reproduce the failure.** Omega’s Planner orders five scenarios. Aftershock runs nine trials with real processes and a local SQLite inbox, including overlapping retries and a check that distinct jobs stay separate.
2. **Explain the evidence.** Omega’s Investigator cites observations from the trials. An independent verifier checks the saved rows and returned IDs. Missing evidence puts the investigation on hold.
3. **Test a repair.** In an explicit repair run, Tirion can change only the writer and a regression test in an isolated Git worktree. After a human reviews the patch, Aftershock replays the same cases on both versions. It never publishes or merges a fix.

## Try it locally

Use macOS or Ubuntu with npm and Git at `/usr/bin/git`. The investigation needs Node.js 22.18 or newer. Use Node.js 26.1 or newer for the full verification workflow.

```sh
git clone https://github.com/bishalbera/aftershock.git
cd aftershock
npm ci
npm run investigate:offline
```

Expect **3 passed, 6 failed, 0 held** and **`REPAIR_REQUIRED`**. The included writer deliberately reproduces the bug. Five lost replies and one overlapping retry produce duplicates. Normal delivery, a crash before sending, and distinct jobs all pass.

No API key is required. The offline demo uses fixed agent responses and runs the real worker, database, crash simulation, and verifier. The live investigation uses Anthropic through Omega.

### What if Aftershock itself crashes?

```sh
npm run campaign:demo
```

Run this after `npm ci` to reproduce the restart from the video without credentials. The demo uses fixed agent responses, a real Omega workflow, SQLite and a real `SIGKILL` after trial four. A new coordinator resumes the same campaign under a new Omega run ID.

Look for **4 recovered cases, 5 newly executed cases and 0 repeats**. The output lists them in `recoveredCases`, `newlyExecuted` and `repeatedCompleted`. The original writer still produces duplicates, so `REPAIR_REQUIRED` is expected even when recovery succeeds.

The video combines three separate pieces of evidence. The first failure comes from build 812. The 6.5-hour measurement tested the original writer. A fresh live investigation then demonstrated recovery and produced draft PR #2. [See how the recording was made](docs/operations.md#reproduce-the-recorded-checks).

## Did the patch work?

In a local replay, the verifier ran the same nine cases against the original writer and a reviewed Tirion patch. It also ran the two new regression tests against both versions.

| Check | Original writer | Reviewed patch |
| --- | ---: | ---: |
| Trials passed | 3 / 9 | 9 / 9 |
| Trials with duplicate tickets | 6 | 0 |
| Trials with a changed retry ID | 6 | 0 |
| Regression tests passed | 0 / 2 | 2 / 2 |

### Evidence from the recorded repair

The recorded campaign `242f78d4` handed the failure evidence to Tirion. It changed only `sample/writer.ts` and `tests/regression/retry.test.ts`. The reviewed candidate passed **94 of 94 tests** locally. A human approved publishing that exact diff on a separate branch based on `4a5e6ea`. The original writer remains on `main` for reproduction.

| Check | What it covers |
| --- | --- |
| [Draft PR #2](https://github.com/bishalbera/aftershock/pull/2) · `PR_PASS` | Omega verified [GitHub Actions](https://github.com/bishalbera/aftershock/actions/runs/51246779167) and [SonarQube Cloud](https://sonarcloud.io/dashboard?id=bishalbera_aftershock&pullRequest=2) for [`3850161b`](https://github.com/bishalbera/aftershock/commit/3850161b9a5c70fc006a0f02b8cd35c27d4be748). |
| [Main branch](https://sonarcloud.io/dashboard?id=bishalbera_aftershock) · `MAIN_PASS` | SonarQube separately passed the recorded base `4a5e6ead`. The sample’s retry bug is intentional. |

[Verify the PR checks yourself](docs/operations.md#verify-a-pull-request). [Draft PR #1](https://github.com/bishalbera/aftershock/pull/1/files) preserves an earlier repair from a different investigation.

During development, [SonarQube flagged S8706](https://sonarcloud.io/project/issues?id=bishalbera_aftershock&open=AaKHtUPl48JfETMTGit9) in the SQLite inbox. [The fix](https://github.com/bishalbera/aftershock/commit/d71cf58305dd0bb74e5cbf2ddd363bba3e4c3bc2) removed the database path from command-line arguments and used a fixed file in each trial’s isolated directory.

## What happened over 6.5 hours?

On December 22, 2026, Aftershock ran **138,170 repeated trials** against the original sample writer using synthetic CI jobs. All 46,056 control trials passed. All 92,114 lost-reply and overlapping-retry trials produced both a duplicate ticket and a changed ID.

**The shift ended on hold.** The final Investigator response failed validation. A separate offline audit reproduced the recorded trial verdicts from saved observations and returned `RECONCILED`. The original shift remains `held`. The next step for a maintainer is to compare the job key across retries. The later repair was evaluated separately.

[Read the morning report](https://github.com/bishalbera/aftershock/blob/main/runs/overnight/bd8ab839-4bef-4a7c-a2f0-c0468033455a.md) · [Inspect the timestamped logs and recount the trials](https://github.com/bishalbera/aftershock/blob/main/runs/overnight/README.md#inspect-the-public-log)

## Explore further

- [Configure live Omega agents](docs/operations.md#live-omega-connectivity-probe) or [generate a repair with Tirion](docs/operations.md#generate-a-repair-candidate). Live calls may incur charges.
- [Review and verify a saved patch](docs/operations.md#verify-a-saved-candidate-locally) or [check the main branch quality gate](docs/operations.md#coverage-and-sonarqube-cloud).
- [Run the tests](docs/operations.md#run-locally) or [inspect the overnight workflow](docs/operations.md#overnight-reliability-demonstration).

*Development tools — Tirion was the primary coding agent. Codex helped with planning and documentation.*

[MIT License](https://github.com/bishalbera/aftershock/blob/main/LICENSE)
