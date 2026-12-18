import type { Failure, Work } from '../src/protocol.ts';
import { notify } from './control.ts';

// A one-delivery process. The harness can interrupt it with the job in hand
// but before any network request, or release several ready workers together.
export function startWorker(writeTicket: (url: string, failure: Failure) => Promise<string>) {
  process.once('message', ({ url, failure }: Work) => {
    process.once('message', async (command) => {
      if (command !== 'send') throw new Error('Expected send command');
      const ticketId = await writeTicket(url, failure);
      notify({ type: 'reply', receipt: { deliveryId: failure.deliveryId, ticketId } });
    });
    notify({ type: 'ready' });
  });
}

if (import.meta.main) {
  const { writeTicket } = await import('./writer.ts');
  startWorker(writeTicket);
}
