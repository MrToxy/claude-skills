import { db } from '../db.js';
import type { Customer } from './types.js';

export const findCustomerByEmail = ({ tenantId, email }: { tenantId: string; email: string }): Customer | undefined =>
  [...db.customers.values()].find((customer) => customer.tenantId === tenantId && customer.email === email);
