import type { Order } from '../orders/types.js';

export default (orders: Order[]): number => orders.reduce((sum, order) => sum + order.total, 0);
