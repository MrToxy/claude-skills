import { describe, expect, it } from 'vitest';
import { createRefund } from './create-refund.js';
import { buildRefund } from './test-helpers.js';

describe('createRefund', () => {
  it('sets the status', () => {
    const refund = buildRefund();

    const result = createRefund(refund);

    expect(result.status).toBe('create');
  });
});
