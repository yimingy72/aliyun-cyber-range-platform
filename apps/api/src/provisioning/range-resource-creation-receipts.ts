import type { OpenTofuResourceApplied } from '@aliyun-cyber-range/iac-runner';
import { isOpenStackIdentifier } from '../admin/openstack-types';
import type { WorkspaceState } from './opentofu-state-evidence';
import type { RangeResourceCreatedEvent } from './provisioning.types';

const TYPES: Record<string, RangeResourceCreatedEvent['type']> = {
  alicloud_instance: 'ecs', openstack_compute_instance_v2: 'ecs',
  alicloud_vpc: 'vpc', openstack_networking_network_v2: 'vpc',
  alicloud_vswitch: 'vswitch', openstack_networking_subnet_v2: 'vswitch',
  alicloud_security_group: 'security_group', openstack_networking_secgroup_v2: 'security_group',
  alicloud_network_acl: 'network_acl',
  alicloud_network_interface: 'eni', openstack_networking_port_v2: 'eni',
  alicloud_nat_gateway: 'nat_gateway', openstack_networking_router_v2: 'nat_gateway',
  alicloud_eip_address: 'eip', openstack_networking_floatingip_v2: 'eip',
  alicloud_route_table: 'route_table', openstack_networking_subnet_route_v2: 'route_table',
  alicloud_snat_entry: 'snat_entry',
  alicloud_forward_entry: 'dnat_entry', openstack_networking_portforwarding_v2: 'dnat_entry',
  openstack_blockstorage_volume_v3: 'disk',
};

export class RangeCreationReceiptPersistenceError extends Error {
  constructor() { super('Range creation receipts could not be persisted; original state requires recovery'); }
}

export const aliyunRangeHostAddress = (key: string) => `module.range.alicloud_instance.hosts[${JSON.stringify(key)}]`;

export function hasAliyunRangeStockRejection(output: string, address: string, regionId: string, submittedAt: number) {
  return output.split('\n').some(line => {
    try {
      const event = JSON.parse(line);
      const diagnostic = event?.diagnostic;
      if (event?.type !== 'diagnostic' || event['@module'] !== 'tofu.ui' || diagnostic?.severity !== 'error'
        || diagnostic.address !== address || !(Date.parse(event['@timestamp']) >= submittedAt)
        || typeof diagnostic.summary !== 'string' || !diagnostic.summary.includes('Resource alicloud_instance RunInstances Failed')
        || !/^\s*StatusCode: 403\s*$/m.test(diagnostic.summary)
        || !/^\s*Code: OperationDenied\.NoStock\s*$/m.test(diagnostic.summary)) return false;
      const data = JSON.parse(diagnostic.summary.match(/^\s*Data:\s*(\{[^\n]+\})\s*$/m)?.[1] ?? 'null');
      return data?.Code === 'OperationDenied.NoStock' && data.HostId === `ecs.${regionId}.aliyuncs.com`
        && typeof data.RequestId === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(data.RequestId);
    } catch {
      return false;
    }
  });
}

export function validRangeResourceCreatedEvent(event: RangeResourceCreatedEvent, provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack') {
  if (provider === 'tencent_cloud') return false;
  const prefix = provider === 'alibaba_cloud' ? 'alicloud_' : 'openstack_';
  if (!event || typeof event.providerResourceType !== 'string' || typeof event.address !== 'string'
    || !event.providerResourceType.startsWith(prefix) || TYPES[event.providerResourceType] !== event.type
    || !/^module\.range\.[a-z0-9_]+\.[A-Za-z0-9_]+(?:\[(?:"[A-Za-z0-9][A-Za-z0-9:._-]{0,255}"|\d+)\])?$/.test(event.address)
    || !event.address.startsWith(`module.range.${event.providerResourceType}.`) || typeof event.id !== 'string' || event.id.length > 256) return false;
  if (provider === 'openstack') {
    if (event.type === 'route_table') {
      return isOpenStackIdentifier(event.id) || /^[0-9a-f-]+-route-[0-9./]+-[0-9.]+$/i.test(event.id);
    }
    return isOpenStackIdentifier(event.id);
  }
  if (event.type === 'snat_entry') return /^stb-[A-Za-z0-9-]+:snat-[A-Za-z0-9-]+$/.test(event.id);
  if (event.type === 'dnat_entry') return /^ftb-[A-Za-z0-9-]+:fwd-[A-Za-z0-9-]+$/.test(event.id);
  const prefixes: Record<string, string> = { ecs: 'i', vpc: 'vpc', vswitch: 'vsw',
    security_group: 'sg', network_acl: 'nacl', eni: 'eni', nat_gateway: 'ngw',
    eip: 'eip', route_table: 'vtb', snat_entry: 'snat', dnat_entry: 'fwd' };
  return new RegExp(`^${prefixes[event.type]}-[A-Za-z0-9-]+$`).test(event.id);
}

/** Only completion hooks for approved create actions confer origin; observations never do. */
export function createRangeResourceReceiptObserver(input: { plan: unknown; priorState: WorkspaceState | null; provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  onCreated: (event: RangeResourceCreatedEvent) => Promise<void> }) {
  const creates = new Map<string, string>();
  for (const resource of (input.plan as any)?.resource_changes ?? []) if (resource?.mode === 'managed'
    && typeof resource.address === 'string' && TYPES[resource.type] && Array.isArray(resource.change?.actions)
    && resource.change.actions.includes('create')) creates.set(resource.address, resource.type);
  const priorIds = new Set(input.priorState?.instances.flatMap(resource => typeof resource.attributes.id === 'string' ? [resource.attributes.id] : []) ?? []);
  const seen = new Map<string, string>();
  let writes = Promise.resolve(), failed = false;
  return {
    onResourceApplied(event: OpenTofuResourceApplied) {
      if (event.action !== 'create' || creates.get(event.address) !== event.resourceType || priorIds.has(event.resourceId)) return;
      const indexed = event.address.match(/\[("(?:[^"\\]|\\.)*"|\d+)\]$/);
      const value: RangeResourceCreatedEvent = { address: event.address, providerResourceType: event.resourceType, type: TYPES[event.resourceType], id: event.resourceId,
        ...(indexed ? { logicalKey: String(JSON.parse(indexed[1])) } : {}) };
      if (!validRangeResourceCreatedEvent(value, input.provider)) return;
      if (seen.has(event.address)) { if (seen.get(event.address) !== event.resourceId) failed = true; return; }
      if ([...seen.values()].includes(event.resourceId)) { failed = true; return; }
      seen.set(event.address, event.resourceId);
      writes = writes.then(() => input.onCreated(value)).catch(() => { failed = true; });
    },
    async drain() { await writes; if (failed) throw new RangeCreationReceiptPersistenceError(); },
  };
}
