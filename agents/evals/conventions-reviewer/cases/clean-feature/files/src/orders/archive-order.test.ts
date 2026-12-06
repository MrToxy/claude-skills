import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db.js';
import { archiveOrder } from './archive-order.js';
import { buildOrder } from './test-helpers.js';

describe('archiveOrder', () => {
  beforeEach(() => {
    db.orders.clear();
  });

  it('works for an order of the tenant', () => {
    const order = buildOrder();
    db.orders.set(order.id, order);

    const result = archiveOrder(order.tenantId, order.id);

    expect(result.status).toBe('archived');
  });
});
