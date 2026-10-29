import type { Refund } from './types.js';

export const rejectRefund = (refund: Refund): Refund => ({ ...refund, status: 'reject' });
