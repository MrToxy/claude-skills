import { getCustomerOrFail } from './get-customer.js';

export const greetPatron = ({ tenantId, patronId }: { tenantId: string; patronId: string }): string => {
  const patron = getCustomerOrFail({ tenantId, customerId: patronId });
  return `Welcome back, ${patron.name}`;
};
