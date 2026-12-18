import type { JobIdentity } from './job-identity.ts';

export type Failure = JobIdentity & { deliveryId: string; message: string };
export type Receipt = { deliveryId: string; ticketId: string };
export type InboxMode = 'normal' | 'hold' | 'pair';
export type Work = { url: string; failure: Failure };

// Control messages travel over child-process IPC, never over the ticket endpoint.
export type ControlEvent =
  | { type: 'listening'; url: string }
  | { type: 'ready' }
  | { type: 'committed'; receipt: Receipt }
  | { type: 'released' }
  | { type: 'overlap'; deliveries: string[] }
  | { type: 'reply'; receipt: Receipt };
