# Aftershock overnight run · December 22, 2026

**Measurement completed in 6 h 30 min. The Investigator’s final response was held for review.**

The original CI ticket writer created duplicate tickets in all 92,114 lost-acknowledgement and concurrent retry trials. Every normal, before-send and distinct-build control passed. The next step for a maintainer is to review how the worker identifies a job across deliveries. This run measured the original writer only. It did not test or scan the proposed repair.

## What ran

- [Tested commit 3259e80](https://github.com/bishalbera/aftershock/commit/3259e808dfdf4e59564cf4fecf31bf9bd301d593) · [Original morning report](./bd8ab839-4bef-4a7c-a2f0-c0468033455a.md)
- Shift `bd8ab839-4bef-4a7c-a2f0-c0468033455a`
- Measurement from 13:03:29 to 19:33:29 IST on December 22. The monotonic timer recorded 23,400.128 seconds. The longest gap between successive batch entries was 3.401 seconds.
- The Omega Planner ordered the trials. The harness ran 15,352 complete batches of nine and a final partial batch of two across 20 combinations of scenario, ordering and parallelism. These were repeated experiments with synthetic jobs.
- The main branch quality gate passed at startup and closeout for the tested revision. SonarQube reported 91.2% new-code coverage.

| Scenario | Passed | Failed | Held |
|---|---:|---:|---:|
| Lost acknowledgement | 0 | 76,762 | 0 |
| Concurrent retry | 0 | 15,352 | 0 |
| Normal delivery | 15,352 | 0 | 0 |
| Interrupted before sending | 15,352 | 0 | 0 |
| Distinct builds | 15,352 | 0 | 0 |
| **Total** | **46,056** | **92,114** | **0** |

The same 92,114 failures showed both a duplicate ticket and a changed retry ID. Each trial is counted once.

## Why the shift ended on hold

After measurement the Investigator used the second and final model request. The validator rejected a string in its response. The checkpoint recorded `unsafe-agent-output`. The exact triggering text is unknown. No diagnosis was accepted.

The post-run audit returned `RECONCILED`. It matched the public batch references to private observations and reproduced the recorded verdicts with the independent verifier. The original shift verdict remains `held`.

## Inspect the public log

The [first](./bd8ab839-4bef-4a7c-a2f0-c0468033455a.part-01.jsonl) and [second](./bd8ab839-4bef-4a7c-a2f0-c0468033455a.part-02.jsonl) log files contain consecutive, unedited lines. They are split to keep each file below the repair workspace size limit. From the repository root, check the original log digest without writing a file.

```sh
id=bd8ab839-4bef-4a7c-a2f0-c0468033455a
cat "runs/overnight/$id.part-01.jsonl" "runs/overnight/$id.part-02.jsonl" | shasum -a 256
```

Expected SHA-256 is `727ea70b4821276e7892ed2a30e9474f48c6a9217634c9be48c0800c1818ffa6`.

To inspect the batch counts independently, run the following from the repository root.

```sh
node --input-type=module <<'NODE'
import { readFileSync } from 'node:fs'
const totals = { trials: 0, passed: 0, failed: 0, held: 0 }
let batches = 0
for (const part of ['01', '02']) {
  const file = 'runs/overnight/bd8ab839-4bef-4a7c-a2f0-c0468033455a.part-' + part + '.jsonl'
  for (const line of readFileSync(file, 'utf8').trimEnd().split('\n')) {
    const event = JSON.parse(line)
    if (event.event !== 'batch') continue
    if (event.batch !== ++batches) throw new Error('Batch sequence gap')
    for (const key of Object.keys(totals)) totals[key] += event.totals[key]
  }
}
console.log({ batches, ...totals })
NODE
```

The full `overnight:audit` command also requires the private evidence and checkpoints from the machine that ran the shift. A public checkout can check the log digest and counts above.
