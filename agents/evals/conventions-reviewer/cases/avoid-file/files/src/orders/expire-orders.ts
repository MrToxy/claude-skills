import { db } from '../db.js';
import { MAX_ORDER_AGE_DAYS } from './get-order.js';
import type { Order } from './types.js';

export const DAY_MS = 86_400_000;

export const expireOrders = (tenantId: string): Order[] =>
  [...db.orders.values()].filter(
    (order) => order.tenantId === tenantId && Date.now() - order.createdAt > MAX_ORDER_AGE_DAYS * DAY_MS,
  );
