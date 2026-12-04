import type { Prisma } from './generated/client';
export const accountAccessInclude: {
  classEnrollments: { where: { removedAt: null, legacyReviewRequired: false }; include: { class: { include: { cloudWorkspace: true } } } };
};
export type AccountAccessSnapshot = Prisma.PlatformUserGetPayload<{ include: typeof accountAccessInclude }>;
export function accountAccessIssue(account: AccountAccessSnapshot | null, now?: Date): string | null;
