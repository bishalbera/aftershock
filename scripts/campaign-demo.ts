import { demonstrate } from '../src/campaign/demo.ts';
import { Hold } from '../src/campaign/identity.ts';

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--export')) throw new Hold('Expected optional --export.');
  console.log(JSON.stringify(await demonstrate(args.length === 1), null, 2));
} catch (error) {
  console.error('HOLD:', error instanceof Hold ? error.message : 'Recovery demonstration failed. Inspect campaign status.');
  process.exitCode = 1;
}
