import { fileURLToPath } from 'node:url';
import { probe } from '../src/tirion/probe.ts';

const stop = new AbortController();
const cancel = () => stop.abort();
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try {
  const [operation, ...extra] = process.argv.slice(2);
  if (extra.length || (operation !== 'edit' && operation !== 'read')) throw new Error('Invalid operation');
  const result = await probe(fileURLToPath(new URL('../', import.meta.url)), operation, stop.signal);
  console.log(JSON.stringify(result, null, 2));
  if (result.validation !== 'PASS') process.exitCode = 1;
} catch {
  console.error('HOLD: invalid probe arguments or private record unavailable.');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
