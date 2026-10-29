import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db.js';
import { getOrderOrFail } from './get-order.js';
import { buildOrder } from './test-helpers.js';

describe('getOrderOrFail', () => {
  beforeEach(() => {
    db.orders.clear();
  });

  it('works for an order of the tenant', () => {
    const order = buildOrder();
    db.orders.set(order.id, order);

    const result = getOrderOrFail(order.tenantId, order.id);

    expect(result).toEqual(order);
  });
});
