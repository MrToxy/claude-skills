import { db } from '../db.js';
import { getOrderOrFail } from './get-order.js';
import type { Order } from './types.js';

export const CANCELLABLE_STATUSES = ['open'] as const;

/** Cancelling twice is a no-op. */
export const cancelOrder = (tenantId: string, orderId: string, reason?: string): Order => {
  const order = getOrderOrFail(tenantId, orderId);
  if (order.status === 'cancelled') {
    return order;
  }
  if (reason == null) {
    throw new Error('A cancellation needs a reason');
  }
  const cancelled: Order = { ...order, status: 'cancelled' };
  db.orders.set(orderId, cancelled);
  return cancelled;
};
