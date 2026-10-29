import { describe, expect, it } from 'vitest';
import { calculateOrderTotal } from './calculate-order-total.js';
import { buildOrder } from './test-helpers.js';

describe('calculateOrderTotal', () => {
  it('adds the extras to the order total', () => {
    const order = buildOrder({ total: 100 });

    const result = calculateOrderTotal(order, { amount: '2.5' });

    expect(result).toBe(102.5);
  });
});
