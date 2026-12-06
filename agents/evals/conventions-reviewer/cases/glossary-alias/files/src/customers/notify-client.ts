import { getCustomerOrFail } from './get-customer.js';

export const notifyClient = ({ tenantId, clientId }: { tenantId: string; clientId: string }): string => {
  const customer = getCustomerOrFail({ tenantId, customerId: clientId });
  return `Hello ${customer.name}`;
};
