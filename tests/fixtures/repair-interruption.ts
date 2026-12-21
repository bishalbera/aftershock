import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Handoff } from '../../src/repair/eligibility.ts';
import { handleDecision } from '../../src/repair/operation.ts';

// Test-only IPC barrier: the parent terminates this coordinator after the
// durable launch intent, with partial output and no process receipt.
if (!process.connected) throw new Error('Expected test owner');
process.once('message', async (handoff: Handoff) => {
  await handleDecision(handoff, { mode: 'offline', fixture: async (_, options) => {
    writeFileSync(join(options.cwd, 'sample/writer.ts'), 'partial edit');
    await new Promise<void>((_, reject) => {
      setTimeout(() => reject(new Error('Test owner missing')), 30_000);
      process.send!('partial');
    });
    throw new Error('Unreachable');
  } });
});
