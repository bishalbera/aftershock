import { checkQuality } from '../quality/workflow.ts';

// Always stale, intentionally offline. Exercise the real quality workflow and
// prove a blocked main gate does not block independent reliability work.
export function staleSmokeGate(revision: string) {
  const stale = revision.replace(/^./, first => first === '0' ? '1' : '0');
  return checkQuality(async () => Response.json({ analyses: [{ revision: stale, key: 'offline-smoke', date: '2025-01-01T00:00:00Z' }] }));
}
