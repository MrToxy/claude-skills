import type { Order } from './types.js';

export const ORDER_TOTAL_PRECISION = 2;

export const calculateOrderTotal = (order: Order, extras: any): number =>
  Number((order.total + Number(extras.amount)).toFixed(ORDER_TOTAL_PRECISION));
