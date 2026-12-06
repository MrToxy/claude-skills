import { describe, expect, it } from 'vitest';
import { rejectRefund } from './reject-refund.js';
import { buildRefund } from './test-helpers.js';

describe('rejectRefund', () => {
  it('sets the status', () => {
    const refund = buildRefund();

    const result = rejectRefund(refund);

    expect(result.status).toBe('reject');
  });
});
