// Copied to disposable scratch and invoked by absolute Node with a clean env.
// Load the historical committed harness for this reconstructed writer. This
// process never imports the generated regression test.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const tree = process.cwd();
const load = (path: string) => import(pathToFileURL(join(tree, path)).href);
const { executeCase, mandatory } = await load('src/omega/evidence.ts') as typeof import('../../omega/evidence.ts');
const { deliveries } = await load('src/scenarios.ts') as typeof import('../../scenarios.ts');
const [key, ...extra] = process.argv.slice(2);
const item = mandatory.find(entry => entry.caseId === key);
if (!item || extra.length || !process.env.TMPDIR) process.exit(2);
const input = deliveries(item.scenario);
const trial = await executeCase(item, 10_000, undefined, { scratch: process.env.TMPDIR });
process.stdout.write(JSON.stringify({ input, trial }));
