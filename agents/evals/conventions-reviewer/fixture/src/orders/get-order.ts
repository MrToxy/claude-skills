import { db } from '../db.js';
import { NotFoundError } from '../errors.js';
import type { Order } from './types.js';

export const MAX_ORDER_AGE_DAYS = 365;

export const getOrderOrFail = (tenantId: string, orderId: string): Order => {
  const order = db.orders.get(orderId);
  if (order == null || order.tenantId !== tenantId) {
    throw new NotFoundError('Order', orderId);
  }
  return order;
};
