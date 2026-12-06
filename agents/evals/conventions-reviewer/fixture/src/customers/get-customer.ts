import { db } from '../db.js';
import { NotFoundError } from '../errors.js';
import type { Customer } from './types.js';

export const getCustomerOrFail = ({ tenantId, customerId }: { tenantId: string; customerId: string }): Customer => {
  const customer = db.customers.get(customerId);
  if (customer == null || customer.tenantId !== tenantId) {
    throw new NotFoundError('Customer', customerId);
  }
  return customer;
};
