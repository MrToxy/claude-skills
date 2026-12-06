import type { Refund } from './types.js';

export const buildRefund = (overrides: Partial<Refund> = {}): Refund => ({
  id: 'refund-1',
  orderId: 'order-1',
  status: 'new',
  ...overrides,
});
