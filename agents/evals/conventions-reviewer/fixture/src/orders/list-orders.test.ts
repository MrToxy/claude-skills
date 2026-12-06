import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db.js';
import { listOrders } from './list-orders.js';
import { buildOrder } from './test-helpers.js';

describe('listOrders', () => {
  beforeEach(() => {
    db.orders.clear();
  });

  it('works for an order of the tenant', () => {
    const order = buildOrder();
    db.orders.set(order.id, order);

    const result = listOrders(order.tenantId, null);

    expect(result).toEqual([order]);
  });
});
