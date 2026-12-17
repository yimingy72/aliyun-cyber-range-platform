export const teachingBillingPath = '/admin/teaching/billing';
export const rangeClassBillingPath = '/admin/billing/classes';
export type TeachingBillingView = 'classes' | 'learners' | 'items';
export type BillingLineState = 'billed' | 'pending' | 'shared' | 'needs_review';
export type TeachingBillingSummary = {
  classId: string; className: string; learnerId: string | null; username: string | null;
  taskCount: number; environmentCount: number; lineCount: number; pendingCount: number; reviewCount: number; sharedCount: number;
  latestLineUpdatedAt: string | null;
  amounts: { currency: string; amount: string }[];
};
export type TeachingBillingItem = {
  classId: string; className: string; learnerId: string | null; username: string | null; taskId: string | null; taskTitle: string | null;
  instanceId: string | null; instanceName: string | null; round: number | null; questionTitle: string | null; status: BillingLineState;
  resourceType: string | null; billItem: string | null; billCycle: string | null; billingDate: string | null;
  sourceFingerprint: string | null; amount: string | null; currency: string | null;
};
export type TeachingBillingPage = {
  total: number;
  page: number;
  pageSize: number;
  billingMode?: string | null;
  billingSource?: 'internal_estimate' | 'cloud_bill' | string | null;
  billingSourceLabel?: string | null;
  pricingStatus?: 'configured' | 'unconfigured' | string | null;
  pricingStatusLabel?: string | null;
  notice?: string | null;
} & (
  { view: 'classes' | 'learners'; items: TeachingBillingSummary[] } | { view: 'items'; items: TeachingBillingItem[] }
);
