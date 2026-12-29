import type { BillingLedgerResourceRecord } from './admin-record.types';

// Expense responsibility is independent of the immutable creator/source ownership proof.
export function billingExpenseScope(ledger: Pick<BillingLedgerResourceRecord, 'cloudResourceType' | 'billingScope' | 'ownerUserId' | 'tagsSnapshot'>, productCode?: string) {
  return ['snapshot', 'image'].includes(ledger.cloudResourceType) || productCode === 'snapshot' || ledger.tagsSnapshot?.PlatformNetworkProfileKey
    ? { billingScope: 'platform' as const, ownerUserId: null }
    : { billingScope: ledger.billingScope, ownerUserId: ledger.ownerUserId };
}
