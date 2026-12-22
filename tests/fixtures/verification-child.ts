import { runVerification } from '../../src/repair/verification/workflow.ts';

// Test-only interruption boundary, not exposed in the local verification CLI.
process.once('message', async ({ id, digest, stop }: { id: string; digest: string; stop: string }) => {
  try {
    await runVerification(id, { reviewedPatch: digest, async pause(point) {
      if (point !== stop) return;
      process.send?.({ type: 'paused', point });
      await new Promise<void>(() => {});
    } });
    process.send?.({ type: 'unreached' });
  } catch (error) {
    process.send?.({ type: 'error', message: error instanceof Error ? error.message : 'Unknown fixture error' });
  } finally { process.disconnect?.(); }
});
