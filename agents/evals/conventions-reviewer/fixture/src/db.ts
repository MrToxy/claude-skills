import type { Customer } from './customers/types.js';
import type { Order } from './orders/types.js';

export const db = {
  orders: new Map<string, Order>(),
  customers: new Map<string, Customer>(),
};
