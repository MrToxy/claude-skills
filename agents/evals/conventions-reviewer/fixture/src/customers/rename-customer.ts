import { db } from '../db.js';
import { getCustomerOrFail } from './get-customer.js';
import type { Customer } from './types.js';

export const renameCustomer = ({
  tenantId,
  customerId,
  name,
}: { tenantId: string; customerId: string; name: string }): Customer => {
  const customer = getCustomerOrFail({ tenantId, customerId });
  const renamed: Customer = { ...customer, name };
  db.customers.set(customerId, renamed);
  return renamed;
};
