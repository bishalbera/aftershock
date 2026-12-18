import { coordinate } from '../src/campaign/coordinator.ts';
import { Hold } from '../src/campaign/identity.ts';

// IPC-only driver for the offline kill demonstration and integration tests.
if (!process.connected) throw new Hold('Coordinator needs its owning demo process.');
process.once('message', async ({ id, worker, stop }: { id?: string; worker?: 'faulty' | 'keyed'; stop?: string }) => {
  try {
    if (worker !== undefined && worker !== 'faulty' && worker !== 'keyed') throw new Hold('Invalid fixture.');
    const { report } = await coordinate({ mode: 'offline', id, worker,
      async pause(point, campaignId) {
        if (stop !== point) return;
        // The saver cannot advance to the next node. Only the parent can
        // terminate this owned child. A timeout is failure, not synchronization.
        await new Promise<void>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Barrier abandoned')), 30_000);
          process.once('disconnect', () => {
            clearTimeout(timer);
            reject(new Error('Owner gone'));
          });
          process.send!({ type: 'paused', point, campaignId });
        });
      },
    });
    process.send!({ type: 'finished', campaignId: report.campaignId, decision: report.decision, summary: report.summary });
  } catch (error) {
    process.send?.({ type: 'error', message: error instanceof Hold ? error.message : 'Coordinator failed. Check private state.' });
    process.exitCode = 1;
  }
});
