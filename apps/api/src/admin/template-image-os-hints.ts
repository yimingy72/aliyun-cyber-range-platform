import {
  collectGraphPlatformImageAssetIds,
  type TemplateImageOsHints,
} from '@aliyun-cyber-range/scenario-runtime/compiled';

import type { PrismaDb } from '../database/admin-transactions.service';

// The topology compiler stays pure; callers resolve platform-image OS metadata here so
// Windows password rules follow the bound image instead of its display name.
export async function resolveTemplateImageOsHints(
  prisma: PrismaDb,
  ...graphs: Array<Record<string, unknown> | null | undefined>
): Promise<TemplateImageOsHints> {
  const assetIds = collectGraphPlatformImageAssetIds(...graphs);
  const hints: TemplateImageOsHints = {};

  // Narrow Prisma doubles in tests may not expose the catalog lookups; hints then
  // stay empty and the compiler degrades to its image-name heuristic.
  if (typeof prisma.platformImageAsset?.findUnique !== 'function') {
    return hints;
  }

  for (const assetId of assetIds) {
    const asset = await prisma.platformImageAsset.findUnique({ where: { id: assetId }, select: { sourceSnapshotId: true } });
    const snapshot = asset?.sourceSnapshotId && typeof prisma.cloudImageSnapshot?.findUnique === 'function'
      ? await prisma.cloudImageSnapshot.findUnique({ where: { id: asset.sourceSnapshotId }, select: { osType: true, platform: true } })
      : null;
    hints[assetId] = { osType: snapshot?.osType ?? null, platform: snapshot?.platform ?? null };
  }

  return hints;
}
