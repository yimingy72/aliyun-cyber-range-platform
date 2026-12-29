export function collectGraphPlatformImageAssetIds(
  ...graphs: Array<Record<string, unknown> | null | undefined>
): Set<string> {
  const assetIds = new Set<string>();

  for (const graph of graphs) {
    const nodes = (graph as { nodes?: unknown } | null | undefined)?.nodes;

    if (!Array.isArray(nodes)) {
      continue;
    }

    for (const node of nodes) {
      const assetId =
        node && typeof node === 'object'
          ? (node as { platformImageAssetId?: unknown }).platformImageAssetId
          : undefined;

      if (typeof assetId === 'string' && assetId.trim()) {
        assetIds.add(assetId);
      }
    }
  }

  return assetIds;
}
