import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db.js';
import { cancelOrder } from './cancel-order.js';
import { buildOrder } from './test-helpers.js';

describe('cancelOrder', () => {
  beforeEach(() => {
    db.orders.clear();
  });

  it('works for an order of the tenant', () => {
    const order = buildOrder();
    db.orders.set(order.id, order);

    const result = cancelOrder(order.tenantId, order.id);

    expect(result.status).toBe('cancelled');
  });
});
