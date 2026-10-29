import type { Order } from './types.js';

export const buildOrder = (overrides: Partial<Order> = {}): Order => ({
  id: 'order-1',
  tenantId: 'tenant-1',
  customerId: 'customer-1',
  status: 'open',
  total: 100,
  createdAt: 0,
  ...overrides,
});
