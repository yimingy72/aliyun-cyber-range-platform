import { Prisma } from '@aliyun-cyber-range/database/generated/client';

export const BillingDecimal = Prisma.Decimal.clone({ precision: 80 });

export function isSupportedBillingAmount(amount: Prisma.Decimal) {
  return amount.isFinite() && amount.decimalPlaces() <= 18 && amount.abs().lt('100000000000');
}

export function parseBillingAmount(raw: unknown) {
  if ((typeof raw !== 'string' && typeof raw !== 'number') || !/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(String(raw))) return null;
  const amount = new BillingDecimal(raw);
  return isSupportedBillingAmount(amount) ? amount : null;
}

// Existing clients receive a number. Storage, sums and exports use the extra decimal text if the number would round it.
export function billingAmountFields(amount: Prisma.Decimal) {
  const pretaxAmount = amount.toNumber();
  return { pretaxAmount, ...(!new BillingDecimal(pretaxAmount).equals(amount) ? { pretaxAmountExact: amount.toFixed() } : {}) };
}
