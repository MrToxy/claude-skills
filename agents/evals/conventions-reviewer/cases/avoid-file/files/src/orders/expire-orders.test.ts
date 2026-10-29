import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db.js';
import { expireOrders } from './expire-orders.js';
import { buildOrder } from './test-helpers.js';

describe('expireOrders', () => {
  beforeEach(() => {
    db.orders.clear();
  });

  it('works for an order of the tenant', () => {
    const order = buildOrder();
    db.orders.set(order.id, order);

    const result = expireOrders(order.tenantId);

    expect(result).toEqual([order]);
  });
});
