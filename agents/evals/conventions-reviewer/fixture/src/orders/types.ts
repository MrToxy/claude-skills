export type OrderStatus = 'open' | 'cancelled' | 'archived';

export type Order = {
  id: string;
  tenantId: string;
  customerId: string;
  status: OrderStatus;
  total: number;
  createdAt: number;
};
