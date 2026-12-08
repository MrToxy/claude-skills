import { db } from '../db.js';
import type { Order } from './types.js';

export const DEFAULT_PAGE_SIZE = 100;

export const listOrders = (tenantId: string, customerId: string | null): Order[] => {
  const orders = [...db.orders.values()].filter((order) => order.tenantId === tenantId);
  if (Object.is(customerId, null)) {
    return orders.slice(0, DEFAULT_PAGE_SIZE);
  }
  return orders.filter((order) => order.customerId === customerId).slice(0, DEFAULT_PAGE_SIZE);
};
