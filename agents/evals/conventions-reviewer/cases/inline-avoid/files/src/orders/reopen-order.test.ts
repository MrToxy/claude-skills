import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db.js';
import { reopenOrder } from './reopen-order.js';
import { buildOrder } from './test-helpers.js';

describe('reopenOrder', () => {
  beforeEach(() => {
    db.orders.clear();
  });

  it('works for an order of the tenant', () => {
    const order = buildOrder();
    db.orders.set(order.id, order);

    const result = reopenOrder(order.tenantId, order.id);

    expect(result.status).toBe('open');
  });
});
