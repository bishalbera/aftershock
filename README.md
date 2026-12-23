# Aftershock

**Aftershock helps CI engineers find and fix duplicate tickets caused by retries after a crash.**

When a build fails, a worker opens a ticket. If the worker crashes after saving it but before receiving a reply, the retry can open a second ticket. Two engineers can end up investigating the same failure.

Aftershock recreates that crash in a local sample app, checks the saved tickets, and tests a proposed fix against the same failures. **A reviewed Tirion patch passed 9 of 9 trials, up from 3 of 9.**

[Try it locally](#try-it-locally) · [Overnight evidence](https://github.com/bishalbera/aftershock/blob/main/runs/overnight/README.md) · [CI](https://github.com/bishalbera/aftershock/actions/workflows/ci.yml) · [SonarQube](https://sonarcloud.io/dashboard?id=bishalbera_aftershock) · [Operations guide](docs/operations.md)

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

This time the demo kills the investigation coordinator after trial four. A fresh process resumes the same campaign, checks the four saved results, and runs the remaining five. This recovery demo is separate from the overnight measurement.

## Did the patch work?

In a local replay, the verifier ran the same nine cases against the original writer and a reviewed Tirion patch. It also ran the two new regression tests against both versions.

| Check | Original writer | Reviewed patch |
| --- | ---: | ---: |
| Trials passed | 3 / 9 | 9 / 9 |
| Trials with duplicate tickets | 6 | 0 |
| Trials with a changed retry ID | 6 | 0 |
| Regression tests passed | 0 / 2 | 2 / 2 |

Policy v2 verified the archived Tirion patch against its [original base](https://github.com/bishalbera/aftershock/commit/317295c3382f9e96354e9096883b78b68dfbe6e6). We published the same two-file diff on a newer base in [draft PR #1](https://github.com/bishalbera/aftershock/pull/1/files). The original worker stays on `main` so you can reproduce the failure.

**Omega returned `PR_PASS` for [`4cb5e11`](https://github.com/bishalbera/aftershock/commit/4cb5e11843a0c1ada7bf81a0d3cc43c43f373667).** [GitHub Actions](https://github.com/bishalbera/aftershock/actions/runs/51231877492) passed and [SonarQube Cloud](https://sonarcloud.io/dashboard?id=bishalbera_aftershock&pullRequest=1) reported 100% coverage on new code in that PR. You can [check the exact revision yourself](docs/operations.md#verify-a-pull-request). The merge decision stays with a human reviewer.

## What happened over 6.5 hours?

On December 22, 2026, Aftershock ran **138,170 repeated trials** against the original sample writer using synthetic CI jobs. All 46,056 control trials passed. All 92,114 lost-reply and overlapping-retry trials produced both a duplicate ticket and a changed ID.

**The shift ended on hold.** The final Investigator response failed validation. A separate offline audit reproduced the recorded trial verdicts from saved observations and returned `RECONCILED`. The original shift remains `held`.

[Read the morning report](https://github.com/bishalbera/aftershock/blob/main/runs/overnight/bd8ab839-4bef-4a7c-a2f0-c0468033455a.md) · [Inspect the timestamped logs and recount the trials](https://github.com/bishalbera/aftershock/blob/main/runs/overnight/README.md#inspect-the-public-log)

## Explore further

- [Configure live Omega agents](docs/operations.md#live-omega-connectivity-probe) or [generate a repair with Tirion](docs/operations.md#generate-a-repair-candidate). Live calls may incur charges.
- [Review and verify a saved patch](docs/operations.md#verify-a-saved-candidate-locally) or [check the main branch quality gate](docs/operations.md#coverage-and-sonarqube-cloud).
- [Run the tests](docs/operations.md#run-locally) or [inspect the overnight workflow](docs/operations.md#overnight-reliability-demonstration).

*Development tools — Tirion was the primary coding agent. Codex helped with planning and documentation.*

[MIT License](https://github.com/bishalbera/aftershock/blob/main/LICENSE)
