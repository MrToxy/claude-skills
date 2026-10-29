import { db } from '../db.js';
import { getOrderOrFail } from './get-order.js';
import type { Order } from './types.js';

export const CANCELLABLE_STATUSES = ['open'] as const;

export const cancelOrder = (tenantId: string, orderId: string): Order => {
  const order = getOrderOrFail(tenantId, orderId);
  const cancelled: Order = { ...order, status: 'cancelled' };
  db.orders.set(orderId, cancelled);
  return cancelled;
};
