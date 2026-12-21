import { Hold } from '../src/campaign/identity.ts';
import { diff, list, status } from '../src/repair/recovery.ts';
import { runRepair } from '../src/repair/workflow.ts';

const stop = new AbortController();
const cancel = () => stop.abort();
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'list' && !args.length) {
    for (const row of await list()) console.log(row.repairId, row.mode, row.state, row.campaignId);
    return;
  }
  if (command === 'diff' && args.length === 1) {
    process.stdout.write(await diff(args[0]));
    return;
  }
  if (command === 'status' && args.length === 1) {
    const row = await status(args[0]);
    console.log(JSON.stringify(row, null, 2));
    if (row.state === 'HOLD') process.exitCode = 1;
    return;
  }
  if ((command !== 'live' && command !== 'offline') ||
      (args.length && (args.length !== 2 || args[0] !== '--max-requests' || !/^(?:[1-9]|1[0-2])$/.test(args[1])))) {
    throw new Hold('Expected offline or live [--max-requests 1..12], list, status <id> or diff <id>.');
  }
  console.log(command === 'offline' ? 'OFFLINE — deterministic Planner, Investigator and Tirion fixtures; zero model requests.' :
    'LIVE — two Omega requests maximum, one eligible Tirion session.');
  const result = await runRepair({ mode: command, requests: Number(args[1] ?? 12), signal: stop.signal });
  console.log(JSON.stringify(result, null, 2));
  if (result.state === 'HOLD') process.exitCode = 1;
}

process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try { await main(); } catch (error) {
  console.error('HOLD:', error instanceof Hold ? error.message : 'Could not verify repair state. Check the private ledger.');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
