import type { Failure } from './protocol.ts';

export const scenarios = ['normal', 'before-send', 'lost-ack', 'concurrent', 'distinct'] as const;
export type Scenario = typeof scenarios[number];

export function deliveries(scenario: Scenario): Failure[] {
  const first = {
    repository: 'demo/widgets', buildId: '812', jobId: 'linux-unit',
    deliveryId: 'delivery-1', message: 'Unit tests failed',
  };
  if (scenario === 'normal') return [first];
  const second = { ...first, deliveryId: 'delivery-2' };
  if (scenario === 'distinct') second.buildId = '813';
  return [first, second];
}
