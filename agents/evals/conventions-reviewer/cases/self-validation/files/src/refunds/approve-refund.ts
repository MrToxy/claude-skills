import type { Refund } from './types.js';

export const approveRefund = (refund: Refund): Refund => ({ ...refund, status: 'approve' });
