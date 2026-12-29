import type { EnterpriseProvisionPlan } from '../enterprise-provision-plan';
import type { ProvisioningAttemptedZoneSummary } from '../provisioning.types';
import { buildWindowsDnsUserData } from './guest-dns-scripts';

export type AlibabaCloudOpenTofuRenderedVariables = {
  resource_name_prefix: string;
  zone_id: string;
  vpc_cidr: string;
  secondary_vpc_cidrs: string[];
  entry_host_key: string;
  network_zones: Array<{ key: string; name: string; cidr: string; purpose: string; is_public_entry: boolean }>;
  hosts: Array<{
    key: string; name: string; host_name?: string; zone_key: string; private_ip: string; role: string;
    expose_public: boolean; instance_type: string; system_disk_size?: number; image_id?: string; auto_release_time?: string;
  }>;
  host_network_interfaces: Array<{
    host_key: string;
    interfaces: Array<{ nic_id?: string; device_index: number; zone_key: string; private_ip: string; secondary_private_ips?: string[]; description?: string }>;
  }>;
  nat_gateways: Array<{ key: string; name: string; zone_key: string; snat_enabled: boolean }>;
  eips: Array<{ key: string; name: string; bind_target_type: 'host' | 'nat_gateway'; bind_target_key: string; bandwidth_mbps: number }>;
  security_group_rules: Array<{
    key: string; name: string; target_host_key: string; target_device_index?: number;
    direction: string; policy: string; protocol: string; port_range: string; source_cidr: string; priority: number;
  }>;
  acls: Array<{ key: string; name: string; zone_key: string; direction: string; policy: string; protocol: string; port_range: string; source_cidr: string; priority: number }>;
  snat_entries: Array<{ key: string; name: string; nat_gateway_key: string; source_zone_key: string; eip_key: string }>;
  dnat_entries: Array<{
    key: string; name: string; nat_gateway_key: string; eip_key: string; backend_host_key: string;
    backend_private_ip?: string; external_port: number; internal_port: number; protocol: string;
  }>;
  bootstrap_scripts: Array<{ key: string; name: string; type: 'cloud-init' | 'shell' | 'powershell'; content: string; target_host_keys: string[] }>;
  runtime_selections: {
    image_policies: Record<string, unknown>;
    instance_type_policies: Record<string, unknown>;
    attempted_zones?: Array<{ zone_id: string; can_create_all_hosts: boolean; estimated_total_price: number | null; reason?: string }>;
  };
  dmz_cidr: string;
  office_cidr: string;
  server_cidr: string;
  dmz_private_ip: string;
  office_private_ip: string;
  server_private_ip: string;
  instance_type: string;
  image_id: string;
  host_passwords: Record<string, string>;
  instance_password: string;
  allowed_ingress_cidr: string;
  internet_max_bandwidth_out?: number;
  system_disk_category?: string;
  system_disk_size?: number;
  tags: Record<string, string>;
};

export type AlibabaCloudOpenTofuRendererInput = {
  plan: EnterpriseProvisionPlan;
  rangeInstanceId: string;
  zoneId: string;
  attemptedZones?: ProvisioningAttemptedZoneSummary[];
  instanceType: string;
  hostInstanceTypes: Record<string, string>;
  imageId: string;
  hostImageIds?: Record<string, string>;
  hostWindows?: Record<string, boolean>;
  hostPasswords: Record<string, string>;
  hostCloudReleaseTimes?: Record<string, string>;
  instancePassword: string;
  allowedIngressCidr: string;
  internetMaxBandwidthOut?: number;
  systemDiskCategory?: string;
  systemDiskSize?: number;
  hostSystemDiskSizes?: Record<string, number>;
  tags: Record<string, string>;
};

export class AlibabaCloudOpenTofuRenderer {
  render(input: AlibabaCloudOpenTofuRendererInput): AlibabaCloudOpenTofuRenderedVariables {
    const { plan } = input;
    const backends = new Set<string>();
    for (const entry of plan.dnatEntries) {
      const host = plan.hostDefinitions.find((h) => h.key === entry.backendHostKey);
      const backend = `${entry.natGatewayKey}:${entry.protocol}:${entry.backendPrivateIp ?? host?.privateIp}:${entry.internalPort}`;
      if (backends.has(backend)) throw new Error('Alibaba DNAT backend protocol, IP and internal port must be unique per NAT gateway');
      backends.add(backend);
      if (!entry.backendPrivateIp) continue;
      const interfaces =
        plan.hostNetworkInterfaces.find((i) => i.hostKey === entry.backendHostKey)?.interfaces
        ?? (host ? [{ privateIp: host.privateIp, zoneKey: host.zoneKey }] : []);
      if (!interfaces.some((nic) => nic.privateIp === entry.backendPrivateIp && (!entry.backendZoneKey || nic.zoneKey === entry.backendZoneKey))) {
        throw new Error('DNAT must target an owned host NIC in the mapped zone');
      }
    }

    const dnsHosts = plan.hostDefinitions.filter((h) => h.dns);
    const dnsHostKeys = new Set(dnsHosts.map((h) => h.key));
    const bootstrapScripts: AlibabaCloudOpenTofuRenderedVariables['bootstrap_scripts'] = plan.bootstrapScripts.flatMap((s) => {
      const remaining = s.targetHostKeys.filter((k) => !dnsHostKeys.has(k));
      return remaining.length ? [{ key: s.key, name: s.name, type: s.type, content: s.content, target_host_keys: remaining }] : [];
    });
    for (const host of dnsHosts) {
      if (input.hostWindows?.[host.key] !== true) throw new Error('Host DNS startup configuration currently requires a verified Windows image');
      const interfaces = plan.hostNetworkInterfaces.find((i) => i.hostKey === host.key)?.interfaces ?? [];
      bootstrapScripts.push({
        key: `host-dns-${host.key}`, name: `${host.name} DNS`, type: 'powershell', target_host_keys: [host.key],
        content: buildWindowsDnsUserData({
          provider: 'alicloud', dns: host.dns!,
          interfaces: interfaces.filter((nic) => nic.nicId).map((nic) => ({ nicId: nic.nicId!, privateIp: nic.privateIp })),
          scripts: plan.bootstrapScripts.filter((s) => s.targetHostKeys.includes(host.key)),
        }),
      });
    }

    const attemptedZones = (input.attemptedZones ?? []).map((z) => ({
      zone_id: z.zoneId, can_create_all_hosts: z.canCreateAllHosts, estimated_total_price: z.estimatedTotalPrice, ...(z.reason ? { reason: z.reason } : {}),
    }));

    return {
      resource_name_prefix: plan.resourceNamePrefix, zone_id: input.zoneId, vpc_cidr: plan.network.vpcCidr,
      secondary_vpc_cidrs: plan.network.secondaryVpcCidrs, entry_host_key: plan.entryHostKey,
      network_zones: plan.networkZones.map((z) => ({ key: z.key, name: z.name, cidr: z.cidr, purpose: z.purpose, is_public_entry: z.isPublicEntry })),
      hosts: plan.hostDefinitions.map((h) => ({
        key: h.key, name: h.name, ...(h.hostName?.trim() ? { host_name: h.hostName.trim() } : {}),
        zone_key: h.zoneKey, private_ip: h.privateIp, role: h.role, expose_public: h.exposePublic,
        instance_type: input.hostInstanceTypes[h.key] ?? input.instanceType,
        ...(input.hostSystemDiskSizes?.[h.key] !== undefined ? { system_disk_size: input.hostSystemDiskSizes[h.key] } : {}),
        ...(input.hostImageIds?.[h.key] ? { image_id: input.hostImageIds[h.key] } : {}),
        ...(input.hostCloudReleaseTimes?.[h.key] ? { auto_release_time: input.hostCloudReleaseTimes[h.key] } : {}),
      })),
      host_network_interfaces: plan.hostNetworkInterfaces.map((item) => ({
        host_key: item.hostKey,
        interfaces: item.interfaces.map((nic) => ({
          ...(nic.nicId ? { nic_id: nic.nicId } : {}), device_index: nic.deviceIndex, zone_key: nic.zoneKey, private_ip: nic.privateIp,
          ...(nic.secondaryIps ? { secondary_private_ips: nic.secondaryIps } : {}), ...(nic.description ? { description: nic.description } : {}),
        })),
      })),
      nat_gateways: plan.natGateways.map((n) => ({ key: n.key, name: n.name, zone_key: n.zoneKey, snat_enabled: n.snatEnabled })),
      eips: plan.eipDefinitions.map((e) => ({ key: e.key, name: e.name, bind_target_type: e.bindTargetType, bind_target_key: e.bindTargetKey, bandwidth_mbps: e.bandwidthMbps })),
      security_group_rules: plan.securityGroupRules.map((r) => ({
        key: r.key, name: r.name, target_host_key: r.targetHostKey,
        ...(r.targetDeviceIndex !== undefined ? { target_device_index: r.targetDeviceIndex } : {}),
        direction: r.direction, policy: r.policy, protocol: r.protocol, port_range: r.portRange, source_cidr: r.sourceCidr, priority: r.priority,
      })),
      acls: plan.aclDefinitions.map((a) => ({
        key: a.key, name: a.name, zone_key: a.zoneKey, direction: a.direction, policy: a.policy,
        protocol: a.protocol, port_range: a.portRange, source_cidr: a.sourceCidr, priority: a.priority,
      })),
      snat_entries: plan.snatEntries.map((e) => ({ key: e.key, name: e.name, nat_gateway_key: e.natGatewayKey, source_zone_key: e.sourceZoneKey, eip_key: e.eipKey })),
      dnat_entries: plan.dnatEntries.map((e) => ({
        key: e.key, name: e.name, nat_gateway_key: e.natGatewayKey, eip_key: e.eipKey, backend_host_key: e.backendHostKey,
        ...(e.backendPrivateIp ? { backend_private_ip: e.backendPrivateIp } : {}),
        external_port: e.externalPort, internal_port: e.internalPort, protocol: e.protocol,
      })),
      bootstrap_scripts: bootstrapScripts,
      runtime_selections: {
        image_policies: plan.runtimeSelections.imagePolicies, instance_type_policies: plan.runtimeSelections.instanceTypePolicies,
        ...(attemptedZones.length > 0 ? { attempted_zones: attemptedZones } : {}),
      },
      dmz_cidr: plan.network.dmzCidr, office_cidr: plan.network.officeCidr, server_cidr: plan.network.serverCidr,
      dmz_private_ip: plan.hosts.publicEntry.privateIp, office_private_ip: plan.hosts.officePrimary.privateIp, server_private_ip: plan.hosts.serverPrimary.privateIp,
      instance_type: input.instanceType, image_id: input.imageId, host_passwords: input.hostPasswords,
      instance_password: input.instancePassword, allowed_ingress_cidr: input.allowedIngressCidr,
      ...(input.internetMaxBandwidthOut !== undefined ? { internet_max_bandwidth_out: input.internetMaxBandwidthOut } : {}),
      ...(input.systemDiskCategory ? { system_disk_category: input.systemDiskCategory } : {}),
      ...(input.systemDiskSize !== undefined ? { system_disk_size: input.systemDiskSize } : {}),
      tags: input.tags,
    };
  }
}
