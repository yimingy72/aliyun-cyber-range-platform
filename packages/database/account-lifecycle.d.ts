import type { Prisma } from './generated/client';
export const accountAccessInclude: {
  classEnrollments: {
    where: { removedAt: null; legacyReviewRequired: false };
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }];
    include: { class: { include: { cloudWorkspace: true } } };
  };
};
export type AccountAccessSnapshot = Prisma.PlatformUserGetPayload<{ include: typeof accountAccessInclude }>;
export function accountAccessIssue(account: AccountAccessSnapshot | null, now?: Date): string | null;
