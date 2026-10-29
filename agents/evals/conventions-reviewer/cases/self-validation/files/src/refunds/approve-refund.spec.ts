import { describe, expect, it } from 'vitest';
import { approveRefund } from './approve-refund.js';
import { buildRefund } from './test-helpers.js';

describe('approveRefund', () => {
  it('sets the status', () => {
    const refund = buildRefund();

    const result = approveRefund(refund);

    expect(result.status).toBe('approve');
  });
});
