import type { ControlEvent } from '../src/protocol.ts';

// A deadline can close the IPC pipe while a child is still starting up.
export function notify(event: ControlEvent) {
  if (!process.connected) return;
  process.send!(event, (error: Error | null) => {
    if ((error || event.type === 'reply') && process.connected) process.disconnect();
  });
}
