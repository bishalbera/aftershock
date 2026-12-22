import { loadEnvFile } from 'node:process';
import { join } from 'node:path';
import { campaignPattern, Hold } from '../src/campaign/identity.ts';
import { morningReport } from '../src/overnight/log.ts';
import { overnight, plannedWork } from '../src/overnight/shift.ts';
import { probeConfig } from '../src/omega/probe.ts';

const stop = new AbortController();
const cancel = () => stop.abort();
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'report' && args.length === 1 && campaignPattern.test(args[0])) {
    console.log(await morningReport(join('runs', 'overnight', `${args[0]}.jsonl`)));
  } else if (command === 'smoke' && !args.length) {
    console.log('OFFLINE SMOKE — deterministic agent and stale quality fixtures; real harness, no qualification.');
    const result = await overnight({ mode: 'smoke', signal: stop.signal });
    console.log(JSON.stringify(result, null, 2));
    if (result.state !== 'smoke-complete') process.exitCode = 1;
  } else if ((command === 'preflight' || command === 'live') && args.length === 2 && args[0] === '--max-requests' && /^\d{1,2}$/.test(args[1])) {
    const maxRequests = Number(args[1]);
    console.log(JSON.stringify(plannedWork(maxRequests), null, 2));
    if (command === 'preflight') {
      console.log('Preflight calibration: short OFFLINE SMOKE; no model calls or SonarQube network requests.');
      const pilot = await overnight({ mode: 'smoke', signal: stop.signal });
      console.log(JSON.stringify(pilot, null, 2));
      if (pilot.state !== 'smoke-complete') process.exitCode = 1;
    } else {
      try { loadEnvFile('.env'); } catch { throw new Hold('Configure the B.1 credentials in the ignored .env before launching live.'); }
      if (!probeConfig(process.env).apiKey) throw new Hold('No valid live model configuration. No fixture fallback.');
      const result = await overnight({ mode: 'live', maxRequests, env: process.env, signal: stop.signal });
      console.log(JSON.stringify(result, null, 2));
      if (result.state !== 'target-reached') process.exitCode = 1;
    }
  } else throw new Hold('Expected smoke, preflight --max-requests 2..12, live --max-requests 2..12, or report <shift-id>.');
} catch (error) {
  console.error('HOLD:', error instanceof Hold ? error.message : 'Check the shift configuration, workspace and evidence storage.');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
