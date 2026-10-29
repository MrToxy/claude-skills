import { db } from '../db.js';
import { getOrderOrFail } from './get-order.js';
import type { Order } from './types.js';

export const REOPENABLE_STATUSES = ['cancelled'] as const;

export const reopenOrder = (tenantId: string, orderId: string): Order => {
  const order = getOrderOrFail(tenantId, orderId);
  const reopened: Order = { ...order, status: 'open' };
  db.orders.set(orderId, reopened);
  console.log('order reopened', orderId);
  return reopened;
};
