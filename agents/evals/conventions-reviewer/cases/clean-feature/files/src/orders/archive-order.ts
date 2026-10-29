import { db } from '../db.js';
import { getOrderOrFail } from './get-order.js';
import type { Order } from './types.js';

export const ARCHIVABLE_STATUSES = ['cancelled'] as const;

export const archiveOrder = (tenantId: string, orderId: string): Order => {
  const order = getOrderOrFail(tenantId, orderId);
  const archived: Order = { ...order, status: 'archived' };
  db.orders.set(orderId, archived);
  return archived;
};
