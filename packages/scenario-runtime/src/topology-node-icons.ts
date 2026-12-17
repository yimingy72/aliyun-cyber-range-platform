import type { TemplateNodeKind } from './scenario-graph';

export const TOPOLOGY_NODE_ICON_KEYS = [
  'server',
  'web',
  'database',
  'firewall',
  'router',
  'switch',
  'bastion',
  'honeypot',
  'soc',
  'domain',
  'mail',
  'workstation',
  'gateway',
  'container',
] as const;

export type TopologyNodeIconKey = (typeof TOPOLOGY_NODE_ICON_KEYS)[number];

const iconKeySet = new Set<string>(TOPOLOGY_NODE_ICON_KEYS);

export function isTopologyNodeIconKey(value: unknown): value is TopologyNodeIconKey {
  return typeof value === 'string' && iconKeySet.has(value);
}

export function normalizeTopologyNodeIcon(value: unknown): TopologyNodeIconKey | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  return iconKeySet.has(normalized) ? (normalized as TopologyNodeIconKey) : undefined;
}

export function defaultTopologyNodeIcon(kind: TemplateNodeKind): TopologyNodeIconKey {
  switch (kind) {
    case 'router':
      return 'router';
    case 'switch':
      return 'switch';
    case 'ecs':
      return 'server';
    case 'container':
      return 'container';
  }
}
