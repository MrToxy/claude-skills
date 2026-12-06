import type { Refund } from './types.js';

export const createRefund = (refund: Refund): Refund => ({ ...refund, status: 'create' });
