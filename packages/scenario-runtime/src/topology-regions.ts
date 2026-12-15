export const MAX_TOPOLOGY_REGIONS = 100;
export const MIN_REGION_SIZE = 40;
export const MAX_REGION_SIZE = 12000;
export const MAX_REGION_COORDINATE = 100000;
export const MAX_REGION_CONTENT_LENGTH = 4000;
export const REGION_BORDER_STYLES = ['solid', 'dashed', 'dotted'] as const;
export const REGION_FILLS = ['none', 'tint'] as const;

export type TopologyRegionAppearance = {
  title: string;
  color: string;
  borderStyle: (typeof REGION_BORDER_STYLES)[number];
  fill: (typeof REGION_FILLS)[number];
};

export type TopologyRegionBounds = { x: number; y: number; width: number; height: number };
export type ManualTopologyRegion = TopologyRegionAppearance & TopologyRegionBounds & {
  kind: 'manual';
  id: string;
  content?: string;
};
export type NetworkTopologyRegion = TopologyRegionAppearance & Partial<TopologyRegionBounds> & {
  kind: 'network';
  id: string;
};
export type TopologyRegion = ManualTopologyRegion | NetworkTopologyRegion;

function normalizeRegionContent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/\r\n?/g, '\n').slice(0, MAX_REGION_CONTENT_LENGTH);
  return normalized.length > 0 ? normalized : undefined;
}

export function readTopologyRegions(value: unknown): TopologyRegion[] {
  if (!Array.isArray(value)) return [];
  const result: TopologyRegion[] = [];
  const seen = new Set<string>();
  const bounded = (n: unknown, min: number, max: number): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
  const validBounds = (x: unknown, y: unknown, width: unknown, height: unknown): TopologyRegionBounds | null =>
    bounded(x, -MAX_REGION_COORDINATE, MAX_REGION_COORDINATE)
    && bounded(y, -MAX_REGION_COORDINATE, MAX_REGION_COORDINATE)
    && bounded(width, MIN_REGION_SIZE, MAX_REGION_SIZE)
    && bounded(height, MIN_REGION_SIZE, MAX_REGION_SIZE)
      ? { x, y, width, height }
      : null;
  for (const item of value.slice(0, MAX_TOPOLOGY_REGIONS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { kind, id, title, color, borderStyle, fill, x, y, width, height, content } = item as Record<string, unknown>;
    if ((kind !== 'manual' && kind !== 'network') || typeof id !== 'string' || !id.trim() || id.length > 180
      || typeof title !== 'string' || !title.trim() || title.length > 80
      || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)
      || (borderStyle !== 'solid' && borderStyle !== 'dashed' && borderStyle !== 'dotted')
      || (fill !== 'none' && fill !== 'tint')) continue;
    const key = kind + ':' + id;
    if (seen.has(key)) continue;
    const appearance = { id, title: title.trim(), color: color.toLowerCase(), borderStyle, fill } as const;
    const bounds = validBounds(x, y, width, height);
    if (kind === 'network') {
      result.push(bounds ? { ...appearance, kind, ...bounds } : { ...appearance, kind });
    } else {
      if (!bounds) continue;
      const normalizedContent = normalizeRegionContent(content);
      result.push(normalizedContent !== undefined
        ? { ...appearance, kind, ...bounds, content: normalizedContent }
        : { ...appearance, kind, ...bounds });
    }
    seen.add(key);
  }
  return result;
}

export function topologyRegionFields(value: unknown): { regions?: TopologyRegion[] } {
  const regions = readTopologyRegions(value);
  return regions.length ? { regions } : {};
}
