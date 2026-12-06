import type { Order } from '../orders/types.js';

export const yearlyReport = (orders: Order[]): number => orders.reduce((sum, order) => sum + order.total, 0);
