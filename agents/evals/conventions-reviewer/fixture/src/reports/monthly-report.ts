import type { Order } from '../orders/types.js';

export const monthlyReport = (orders: Order[]): number => orders.reduce((sum, order) => sum + order.total, 0);
