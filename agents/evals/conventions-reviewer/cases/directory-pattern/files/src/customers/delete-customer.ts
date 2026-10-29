import { db } from '../db.js';
import { getCustomerOrFail } from './get-customer.js';

export const deleteCustomer = (tenantId: string, customerId: string): void => {
  getCustomerOrFail({ tenantId, customerId });
  db.customers.delete(customerId);
};
