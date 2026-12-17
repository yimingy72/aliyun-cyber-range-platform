import { createHash } from 'node:crypto';
import type { CompiledContainerNode } from '@aliyun-cyber-range/scenario-runtime';
import { isOpenStackIdentifier } from '../../admin/openstack-types';
import {
  planRangeContainerHostPlacement,
  type ContainerHostFlavorTier,
  type OpenTofuContainerHostPortInput,
} from '../../container-runtime/container-host-placement-planner';
import type { OpenStackContainerNodeSpec } from '../../container-runtime/container-runtime.types';
import type { EnterpriseProvisionPlan } from '../enterprise-provision-plan';
import { buildOpenStackUserData } from '../openstack-user-data';
import type { ResolvedProvisioningRuntimeConfig } from '../provisioning.types';
import { buildWindowsDnsUserData } from './guest-dns-scripts';

const DEFAULT_OPENSTACK_DNS_NAMESERVERS = ['223.5.5.5', '114.114.114.114'];
const IPV4_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export type OpenStackRangeHostFlavorSelection = {
  flavorId?: string;
  flavorName?: string;
  instanceType?: string;
  vcpus?: number;
};

export type RenderOpenStackRangeVariablesInput = {
  plan: EnterpriseProvisionPlan;
  rangeInstanceId: string;
  account: ResolvedProvisioningRuntimeConfig;
  hostFlavors: Record<string, OpenStackRangeHostFlavorSelection>;
  hostImageIds: Record<string, string>;
  hostPasswords: Record<string, string>;
  hostUsernames?: Record<string, string>;
  hostWindows?: Record<string, boolean>;
  hostSystemDiskSizes?: Record<string, number>;
  hostBootFromVolume?: Record<string, boolean>;
  hostCustomUserData?: Record<string, string>;
  hostAllowedAddressPairs?: Record<string, Record<number, string[]>>;
  hostPortSecurityEnabled?: Record<string, Record<number, boolean>>;
  tags: Record<string, string>;
  externalNetworkId?: string;
  externalNetworkName?: string;
  bootFromVolume?: boolean;
  defaultDnsNameservers?: string[];
  nonSnatZoneMode?: 'isolated_router' | 'shared_router' | 'none';
  defaultConfigDrive?: boolean;
  defaultKeyPair?: string;
  systemDiskSize?: number;
  volumeType?: string;
  /** Set to false when Neutron has been checked and lacks `floating-ip-port-forwarding`. */
  portForwardingSupported?: boolean;
  /** Set to false when Neutron has been checked and lacks the `tag` extension (falls back to description metadata). */
  neutronTagsSupported?: boolean;
  /** Optional allow-list override if caller wants DROP rules suppressed with warning instead of throwing. */
  allowDropRuleSuppression?: boolean;
  /** Optional compiled container nodes for OpenStack hybrid VM+Container ranges. */
  compiledContainers?: CompiledContainerNode[];
  /** Optional container host flavor tiers used for elastic multi-host bin-packing. */
  containerHostFlavorTiers?: ContainerHostFlavorTier[];
};

export type RenderedOpenStackSecurityGroupRule = {
  key: string;
  host_key: string;
  device_index: number | null;
  nic_key: string;
  direction: 'ingress' | 'egress';
  action: 'ACCEPT' | 'DROP';
  protocol: 'tcp' | 'udp' | 'icmp' | 'all';
  port: string;
  port_range_min: number | null;
  port_range_max: number | null;
  cidr_block: string;
  remote_group_nic_key: string;
  priority: number;
  description: string;
};

export type OpenStackRangeRenderedVariables = {
  resource_name_prefix: string;
  range_instance_id: string;
  region: string;
  zone_id: string;
  external_network_id: string;
  external_network_name: string;
  default_dns_nameservers: string[];
  non_snat_zone_mode: 'isolated_router' | 'shared_router' | 'none';
  default_egress_allow_all: boolean;
  default_key_pair: string;
  default_config_drive: boolean;
  enable_neutron_tags: boolean;
  entry_host_key: string;
  network_zones: Array<{
    key: string;
    name: string;
    cidr: string;
    enable_snat: boolean;
    dns_nameservers: string[];
  }>;
  hosts: Array<{
    key: string;
    name: string;
    host_name: string;
    image_id: string;
    flavor_id: string;
    flavor_name: string;
    instance_type: string;
    availability_zone: string;
    zone_key: string;
    private_ip: string;
    boot_from_volume: boolean;
    system_disk_size: number;
    volume_type: string;
    key_pair: string;
    config_drive: boolean;
    user_data: string;
    creation_intent_id: string;
    metadata: Record<string, string>;
  }>;
  host_user_data: Record<string, string>;
  network_interfaces: Array<{
    key: string;
    host_key: string;
    device_index: number;
    zone_key: string;
    private_ip: string;
    secondary_ips: string[];
    allowed_address_pairs: string[];
    port_security_enabled: boolean;
    description: string;
  }>;
  reserved_ports: Array<{
    key: string;
    zone_key: string;
    ip_address: string;
    name: string;
    description: string;
  }>;
  container_host_ports?: OpenTofuContainerHostPortInput[];
  security_group_rules: RenderedOpenStackSecurityGroupRule[];
  snat_entries: Array<{
    key: string;
    zone_key: string;
    eip_key: string;
  }>;
  eips: Array<{
    key: string;
    name: string;
    mode: 'direct' | 'dnat';
    bind_host_key: string;
    bind_device_index: number;
    bind_nic_key: string;
    creation_intent_id: string;
  }>;
  dnat_entries: Array<{
    key: string;
    eip_key: string;
    host_key: string;
    nic_key: string;
    reserved_port_key?: string;
    device_index: number | null;
    private_ip: string;
    external_port: number;
    internal_port: number;
    protocol: 'tcp' | 'udp';
    description: string;
  }>;
  tags: Record<string, string>;
};

type ParsedPortSegment = {
  port: string;
  min: number | null;
  max: number | null;
};

function parseSinglePortSegment(rawSegment: string, protocol: 'tcp' | 'udp'): ParsedPortSegment {
  const segment = rawSegment.trim();
  const lowered = segment.toLowerCase();
  if (!segment || lowered === 'all' || lowered === '-1' || lowered === '-1/-1') {
    return { port: '', min: null, max: null };
  }

  const rangeMatch = segment.match(/^(\d+)[-/](\d+)$/);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
      throw new Error(`OpenStack 安全组端口范围无效（协议 ${protocol}）：${segment}`);
    }
    if (start === 1 && end === 65535) {
      return { port: '', min: null, max: null };
    }
    return {
      port: start === end ? String(start) : `${start}-${end}`,
      min: start,
      max: end,
    };
  }

  if (/^\d+$/.test(segment)) {
    const port = Number(segment);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`OpenStack 安全组端口无效（协议 ${protocol}）：${segment}`);
    }
    return { port: String(port), min: port, max: port };
  }

  throw new Error(`OpenStack 安全组端口格式不支持（协议 ${protocol}）：${segment}`);
}

export function normalizeAndSplitOpenStackSecurityGroupRules(
  rules: EnterpriseProvisionPlan['securityGroupRules'],
  options: { allowDropRuleSuppression?: boolean } = {},
): RenderedOpenStackSecurityGroupRule[] {
  const rendered: RenderedOpenStackSecurityGroupRule[] = [];

  for (const rule of rules) {
    const rawDirection = rule.direction.trim().toLowerCase();
    let direction: 'ingress' | 'egress';
    if (rawDirection === 'ingress' || rawDirection === 'inbound') {
      direction = 'ingress';
    } else if (rawDirection === 'egress' || rawDirection === 'outbound') {
      direction = 'egress';
    } else {
      throw new Error(`OpenStack 安全组规则「${rule.key}」方向无效：${rule.direction}`);
    }

    const rawPolicy = rule.policy.trim().toLowerCase();
    const isDrop = rawPolicy === 'drop' || rawPolicy === 'deny';
    const isAllow = rawPolicy === 'accept' || rawPolicy === 'allow';
    if (!isAllow && !isDrop) {
      throw new Error(`OpenStack 安全组规则「${rule.key}」动作无效：${rule.policy}`);
    }
    if (isDrop && !options.allowDropRuleSuppression) {
      throw new Error(
        `OpenStack Neutron 安全组仅支持白名单放行（ACCEPT/ALLOW），不支持显式 DROP/DENY 规则（规则 ${rule.key}，方向 ${direction}）。请移除 DROP 规则并改用显式放行策略。`,
      );
    }

    const rawProto = (rule.protocol ?? 'all').trim().toLowerCase();
    let protocol: 'tcp' | 'udp' | 'icmp' | 'all';
    if (rawProto === '' || rawProto === 'all' || rawProto === 'any') {
      protocol = 'all';
    } else if (rawProto === 'tcp' || rawProto === 'udp' || rawProto === 'icmp') {
      protocol = rawProto;
    } else {
      throw new Error(`OpenStack 安全组规则「${rule.key}」协议不受支持：${rule.protocol}`);
    }

    const rawPortRange = (rule.portRange ?? '').trim();
    const loweredPort = rawPortRange.toLowerCase();
    const action: 'ACCEPT' | 'DROP' = isDrop ? 'DROP' : 'ACCEPT';

    if (protocol === 'all' || protocol === 'icmp') {
      if (
        rawPortRange &&
        !['all', '-1', '-1/-1', '1/65535', '1-65535'].includes(loweredPort)
      ) {
        throw new Error(
          `OpenStack 安全组规则「${rule.key}」使用 ${protocol.toUpperCase()} 协议时不能指定具体端口范围（当前为 ${rawPortRange}）。`,
        );
      }
      rendered.push({
        key: rule.key,
        host_key: rule.targetHostKey,
        device_index: rule.targetDeviceIndex ?? null,
        nic_key: '',
        direction,
        action,
        protocol,
        port: '',
        port_range_min: null,
        port_range_max: null,
        cidr_block: rule.sourceCidr,
        remote_group_nic_key: '',
        priority: rule.priority,
        description: rule.name.slice(0, 60),
      });
      continue;
    }

    // TCP/UDP: split comma-separated multi-port expressions (e.g. "80,443" or "80,443,8000-8080")
    // into individual contiguous OpenStack security group rules.
    const rawSegments = rawPortRange
      ? rawPortRange.split(',').map((part) => part.trim()).filter(Boolean)
      : ['all'];
    if (rawSegments.length === 0) {
      rawSegments.push('all');
    }

    const parsedSegments = rawSegments.map((segment) => parseSinglePortSegment(segment, protocol));
    for (const [index, segment] of parsedSegments.entries()) {
      const ruleKey = parsedSegments.length === 1 ? rule.key : `${rule.key}-p${index}`;
      rendered.push({
        key: ruleKey,
        host_key: rule.targetHostKey,
        device_index: rule.targetDeviceIndex ?? null,
        nic_key: '',
        direction,
        action,
        protocol,
        port: segment.port,
        port_range_min: segment.min,
        port_range_max: segment.max,
        cidr_block: rule.sourceCidr,
        remote_group_nic_key: '',
        priority: rule.priority,
        description: rule.name.slice(0, 60),
      });
    }
  }

  return rendered;
}

export function renderOpenStackRangeVariables(
  input: RenderOpenStackRangeVariablesInput,
): OpenStackRangeRenderedVariables {
  const { plan, account } = input;
  if (
    account.provider !== 'openstack' ||
    !account.accountUid ||
    !account.cloudAccountContextId ||
    !account.defaultRegion?.trim()
  ) {
    throw new Error('OpenStack 编排渲染需要已核验的冻结云账号与区域上下文。');
  }
  if (!input.tags.PlatformCreateJobId) {
    throw new Error('OpenStack 编排渲染缺少持久化创建作业标识 PlatformCreateJobId。');
  }

  const externalNetworkId = (
    input.externalNetworkId ?? account.providerConfig?.externalNetworkId ?? ''
  ).trim();
  const externalNetworkName = (
    input.externalNetworkName ?? account.providerConfig?.externalNetworkName ?? ''
  ).trim();
  if (externalNetworkId && !isOpenStackIdentifier(externalNetworkId)) {
    throw new Error(`OpenStack 外部网络 ID 格式无效：${externalNetworkId}`);
  }

  const defaultDnsNameservers = (
    input.defaultDnsNameservers ??
    account.providerConfig?.dnsNameservers ??
    DEFAULT_OPENSTACK_DNS_NAMESERVERS
  ).map((ip) => ip.trim());
  for (const ip of defaultDnsNameservers) {
    if (!IPV4_PATTERN.test(ip)) {
      throw new Error(`OpenStack DNS 服务器 IP 格式无效：${ip}`);
    }
  }

  const networkKeys = new Set(plan.networkZones.map((zone) => zone.key));
  const hostKeys = new Set(plan.hostDefinitions.map((host) => host.key));
  const eipByKey = new Map(plan.eipDefinitions.map((eip) => [eip.key, eip]));

  if (plan.dnatEntries.length > 0 && input.portForwardingSupported === false) {
    throw new Error(
      '当前 OpenStack Neutron 环境未启用 floating-ip-port-forwarding 扩展，无法配置共享 EIP DNAT 端口转发规则。请改用直绑 Floating IP 或在 Neutron 中开启端口转发扩展。',
    );
  }

  // Build NIC definitions per host first so EIP / DNAT validation can resolve exact NICs and zones.
  const interfaces: OpenStackRangeRenderedVariables['network_interfaces'] = [];
  for (const host of plan.hostDefinitions) {
    const declaredNics =
      plan.hostNetworkInterfaces.find((item) => item.hostKey === host.key)?.interfaces ?? [
        {
          deviceIndex: 0,
          zoneKey: host.zoneKey,
          privateIp: host.privateIp,
        },
      ];
    if (
      new Set(declaredNics.map((nic) => nic.deviceIndex)).size !== declaredNics.length ||
      declaredNics.filter((nic) => nic.deviceIndex === 0).length !== 1
    ) {
      throw new Error(`OpenStack 主机 ${host.key} 的网卡 deviceIndex 重复或缺少主网卡（deviceIndex=0）。`);
    }
    const sortedNics = [...declaredNics].sort((a, b) => a.deviceIndex - b.deviceIndex);
    for (const nic of sortedNics) {
      if (!networkKeys.has(nic.zoneKey)) {
        throw new Error(`OpenStack 主机 ${host.key} 网卡 ${nic.deviceIndex} 引用了未知网段 ${nic.zoneKey}。`);
      }
      const extraAllowedPairs = input.hostAllowedAddressPairs?.[host.key]?.[nic.deviceIndex] ?? [];
      const portSecurityFlag =
        input.hostPortSecurityEnabled?.[host.key]?.[nic.deviceIndex] ??
        ((nic as { portSecurityEnabled?: boolean }).portSecurityEnabled !== false);
      interfaces.push({
        key: `${host.key}-${nic.deviceIndex}`,
        host_key: host.key,
        device_index: nic.deviceIndex,
        zone_key: nic.zoneKey,
        private_ip: nic.privateIp,
        secondary_ips: [...(nic.secondaryIps ?? [])],
        allowed_address_pairs: portSecurityFlag ? [...extraAllowedPairs] : [],
        port_security_enabled: portSecurityFlag,
        description: nic.description ?? '',
      });
    }
  }

  const compiledContainers = input.compiledContainers ?? [];
  const containerByKey = new Map(compiledContainers.map((c) => [c.key, c]));

  const reservedPorts: OpenStackRangeRenderedVariables['reserved_ports'] = compiledContainers.map((c) => ({
    key: c.key,
    zone_key: c.zoneKey,
    ip_address: c.fixedIp,
    name: `${plan.resourceNamePrefix}-ctr-${c.key}`.slice(0, 64),
    description: `RangeInstance=${input.rangeInstanceId} ContainerNode=${c.key}`,
  }));

  let containerHostPorts: OpenTofuContainerHostPortInput[] = [];
  if (compiledContainers.length > 0) {
    const flavorTiers: ContainerHostFlavorTier[] =
      input.containerHostFlavorTiers && input.containerHostFlavorTiers.length > 0
        ? input.containerHostFlavorTiers
        : [
            {
              tierKey: 'default',
              flavorName: 'cr.2c4g',
              vcpus: 2,
              memoryMb: 4096,
              diskGb: 40,
            },
          ];
    const zoneCidrByKey = new Map(plan.networkZones.map((z) => [z.key, z.cidr]));
    const rangeCidrs = [
      ...new Set(
        [
          plan.network.vpcCidr,
          ...(plan.network.secondaryVpcCidrs ?? []),
          ...plan.networkZones.map((z) => z.cidr),
        ].filter(Boolean),
      ),
    ];
    const placementNodes: OpenStackContainerNodeSpec[] = compiledContainers.map((c) => {
      const securityRules: NonNullable<OpenStackContainerNodeSpec['securityRules']> = [
        ...rangeCidrs.map((cidr) => ({
          direction: 'ingress' as const,
          action: 'accept' as const,
          protocol: 'all' as const,
          remoteIpPrefix: cidr,
          description: `Allow intra-range traffic from ${cidr}`,
        })),
        ...plan.dnatEntries
          .filter((entry) => entry.backendHostKey === c.key)
          .map((entry) => ({
            direction: 'ingress' as const,
            action: 'accept' as const,
            protocol: (entry.protocol.trim().toLowerCase() === 'udp' ? 'udp' : 'tcp') as 'tcp' | 'udp',
            portRangeMin: entry.internalPort,
            portRangeMax: entry.internalPort,
            remoteIpPrefix: '0.0.0.0/0',
            description: `Allow DNAT ingress ${entry.key}`,
          })),
      ];
      return {
        nodeKey: c.key,
        name: c.name,
        image: c.image,
        zoneKey: c.zoneKey,
        subnetCidr: zoneCidrByKey.get(c.zoneKey) ?? '10.20.1.0/24',
        fixedIp: c.fixedIp,
        ports: c.ports,
        env: c.env,
        cpuLimit: c.cpuLimit,
        memoryLimitMb: c.memoryLimitMb,
        diskQuotaGb: c.diskQuotaGb,
        privileged: c.privileged,
        capabilitiesAdd: c.capabilitiesAdd,
        command: c.command,
        entrypoint: c.entrypoint,
        securityRules,
      };
    });
    const placement = planRangeContainerHostPlacement({
      rangeInstanceId: input.rangeInstanceId,
      nodes: placementNodes,
      flavorTiers,
    });
    containerHostPorts = placement.openTofuContainerHostPorts;
  }

  // Validate SNAT / DNAT / EIP references.
  for (const entry of plan.snatEntries) {
    if (!networkKeys.has(entry.sourceZoneKey)) {
      throw new Error(`OpenStack SNAT 规则「${entry.key}」引用了未知网段 ${entry.sourceZoneKey}。`);
    }
  }

  const dnatEipKeys = new Set<string>();
  const dnatZoneKeys = new Set<string>();
  const dnatUniqueness = new Set<string>();
  const dnatEntries: OpenStackRangeRenderedVariables['dnat_entries'] = [];
  for (const entry of plan.dnatEntries) {
    if (!hostKeys.has(entry.backendHostKey) && !containerByKey.has(entry.backendHostKey)) {
      throw new Error(`OpenStack DNAT 规则「${entry.key}」引用了未知后端主机 ${entry.backendHostKey}。`);
    }
    const eip = eipByKey.get(entry.eipKey);
    if (!eip) {
      throw new Error(`OpenStack DNAT 规则「${entry.key}」引用了未知公网 EIP ${entry.eipKey}。`);
    }
    if (eip.bindTargetType === 'host') {
      throw new Error(
        `OpenStack Floating IP「${entry.eipKey}」已直绑到主机 ${eip.bindTargetKey}，不能同时用于 DNAT 端口转发。`,
      );
    }
    const protocol = entry.protocol.trim().toLowerCase();
    if (protocol !== 'tcp' && protocol !== 'udp') {
      throw new Error(`OpenStack DNAT 规则「${entry.key}」协议仅支持 tcp/udp，当前为 ${entry.protocol}。`);
    }
    if (
      !Number.isInteger(entry.externalPort) ||
      entry.externalPort < 1 ||
      entry.externalPort > 65535 ||
      !Number.isInteger(entry.internalPort) ||
      entry.internalPort < 1 ||
      entry.internalPort > 65535
    ) {
      throw new Error(`OpenStack DNAT 规则「${entry.key}」端口号超出 1..65535 范围。`);
    }
    const tuple = `${entry.eipKey}:${entry.externalPort}:${protocol}`;
    if (dnatUniqueness.has(tuple)) {
      throw new Error(`OpenStack DNAT 存在重复映射（${tuple}）。`);
    }
    dnatUniqueness.add(tuple);

    const targetContainer = containerByKey.get(entry.backendHostKey);
    if (targetContainer) {
      dnatEipKeys.add(entry.eipKey);
      dnatZoneKeys.add(targetContainer.zoneKey);
      dnatEntries.push({
        key: entry.key,
        eip_key: entry.eipKey,
        host_key: '',
        nic_key: '',
        reserved_port_key: targetContainer.key,
        device_index: null,
        private_ip: entry.backendPrivateIp ?? targetContainer.fixedIp,
        external_port: entry.externalPort,
        internal_port: entry.internalPort,
        protocol,
        description: entry.name.slice(0, 128),
      });
      continue;
    }

    const matchingNic = entry.backendPrivateIp
      ? interfaces.find(
          (nic) =>
            nic.host_key === entry.backendHostKey &&
            (nic.private_ip === entry.backendPrivateIp ||
              nic.secondary_ips.includes(entry.backendPrivateIp!)) &&
            (!entry.backendZoneKey || nic.zone_key === entry.backendZoneKey),
        )
      : interfaces.find(
          (nic) =>
            nic.host_key === entry.backendHostKey &&
            (entry.backendZoneKey ? nic.zone_key === entry.backendZoneKey : nic.device_index === 0),
        );
    if (!matchingNic) {
      throw new Error(
        `OpenStack DNAT 规则「${entry.key}」目标 IP/网段与主机 ${entry.backendHostKey} 网卡不匹配。`,
      );
    }

    dnatEipKeys.add(entry.eipKey);
    dnatZoneKeys.add(matchingNic.zone_key);
    dnatEntries.push({
      key: entry.key,
      eip_key: entry.eipKey,
      host_key: entry.backendHostKey,
      nic_key: matchingNic.key,
      device_index: matchingNic.device_index,
      private_ip: entry.backendPrivateIp ?? matchingNic.private_ip,
      external_port: entry.externalPort,
      internal_port: entry.internalPort,
      protocol,
      description: entry.name.slice(0, 128),
    });
  }

  // Classify EIPs into mode = "direct" (1:1 Floating IP on host NIC) vs mode = "dnat" (shared Floating IP for port forwarding).
  // NAT-gateway EIPs that are ONLY used for SNAT (not referenced by any DNAT entry) do not allocate a separate Floating IP
  // because Neutron external router gateway natively provides SNAT.
  const snatEipKeys = new Set(plan.snatEntries.map((entry) => entry.eipKey).filter(Boolean));
  const directEipZoneKeys = new Set<string>();
  const eips: OpenStackRangeRenderedVariables['eips'] = [];
  for (const eip of plan.eipDefinitions) {
    if (eip.bindTargetType === 'host') {
      if (!hostKeys.has(eip.bindTargetKey)) {
        throw new Error(`OpenStack 直绑 Floating IP「${eip.key}」引用了未知主机 ${eip.bindTargetKey}。`);
      }
      if (dnatEipKeys.has(eip.key)) {
        throw new Error(`OpenStack Floating IP「${eip.key}」不能同时配置为 direct 与 dnat 模式。`);
      }
      const primaryNic = interfaces.find(
        (nic) => nic.host_key === eip.bindTargetKey && nic.device_index === 0,
      );
      if (primaryNic) {
        directEipZoneKeys.add(primaryNic.zone_key);
      }
      const intent = createHash('sha256')
        .update(
          JSON.stringify([
            'openstack',
            'eip-direct',
            account.cloudAccountContextId,
            account.accountUid,
            input.rangeInstanceId,
            input.tags.PlatformCreateJobId,
            eip.key,
            eip.bindTargetKey,
          ]),
        )
        .digest('hex')
        .slice(0, 32);
      eips.push({
        key: eip.key,
        name: eip.name,
        mode: 'direct',
        bind_host_key: eip.bindTargetKey,
        bind_device_index: 0,
        bind_nic_key: primaryNic?.key ?? '',
        creation_intent_id: intent,
      });
      continue;
    }

    if (dnatEipKeys.has(eip.key) || !snatEipKeys.has(eip.key)) {
      const intent = createHash('sha256')
        .update(
          JSON.stringify([
            'openstack',
            'eip-dnat',
            account.cloudAccountContextId,
            account.accountUid,
            input.rangeInstanceId,
            input.tags.PlatformCreateJobId,
            eip.key,
          ]),
        )
        .digest('hex')
        .slice(0, 32);
      eips.push({
        key: eip.key,
        name: eip.name,
        mode: 'dnat',
        bind_host_key: '',
        bind_device_index: 0,
        bind_nic_key: '',
        creation_intent_id: intent,
      });
    }
  }

  // Determine per-zone SNAT / external router attachment.
  const explicitSnatZones = new Set(plan.snatEntries.map((entry) => entry.sourceZoneKey));
  const nonSnatZoneMode = input.nonSnatZoneMode ?? 'isolated_router';
  const networkZones = plan.networkZones.map((zone) => {
    const enableSnat =
      explicitSnatZones.size > 0
        ? explicitSnatZones.has(zone.key)
        : directEipZoneKeys.has(zone.key) || dnatZoneKeys.has(zone.key);
    return {
      key: zone.key,
      name: zone.name,
      cidr: zone.cidr,
      enable_snat: enableSnat,
      dns_nameservers: [...defaultDnsNameservers],
    };
  });

  // Verify direct FIP / DNAT targets reside on external-router-attached zones (matches module preconditions).
  if (nonSnatZoneMode !== 'shared_router') {
    const externalZoneKeys = new Set(
      networkZones.filter((zone) => zone.enable_snat).map((zone) => zone.key),
    );
    for (const zoneKey of [...directEipZoneKeys, ...dnatZoneKeys]) {
      if (!externalZoneKeys.has(zoneKey)) {
        throw new Error(
          `OpenStack 网段「${zoneKey}」包含直绑 Floating IP 或 DNAT 目标主机，必须启用 SNAT（连接外部路由器）或将 non_snat_zone_mode 设为 shared_router。`,
        );
      }
    }
  }

  const needsExternalRouter =
    networkZones.some((zone) => zone.enable_snat) || eips.length > 0 || dnatEntries.length > 0;
  if (needsExternalRouter && !externalNetworkId) {
    throw new Error(
      '当前 OpenStack 编排拓扑需要外网出口（SNAT / Floating IP / DNAT），请先在 OpenStack 云账号配置中指定 externalNetworkId。',
    );
  }

  const securityGroupRules = normalizeAndSplitOpenStackSecurityGroupRules(plan.securityGroupRules, {
    allowDropRuleSuppression: input.allowDropRuleSuppression,
  });

  const bootFromVolume = input.bootFromVolume ?? account.providerConfig?.bootFromVolume ?? false;
  const defaultConfigDrive = input.defaultConfigDrive ?? true;
  const defaultKeyPair = input.defaultKeyPair?.trim() ?? '';
  const defaultSystemDiskSize = input.systemDiskSize ?? 40;
  const defaultVolumeType = input.volumeType?.trim() ?? '';

  const hostUserData: Record<string, string> = Object.create(null);
  const hosts: OpenStackRangeRenderedVariables['hosts'] = plan.hostDefinitions.map((host) => {
    const imageId = input.hostImageIds[host.key]?.trim() ?? '';
    if (!isOpenStackIdentifier(imageId)) {
      throw new Error(`OpenStack 主机 ${host.key} 缺少有效的 Glance 镜像 UUID。`);
    }

    const flavor = input.hostFlavors[host.key];
    const flavorId = flavor?.flavorId?.trim() ?? '';
    const flavorName = flavor?.flavorName?.trim() ?? '';
    const instanceType = flavor?.instanceType?.trim() ?? '';
    if (!flavorId && !flavorName && !instanceType) {
      throw new Error(`OpenStack 主机 ${host.key} 未解析出可用的 Nova Flavor。`);
    }

    const password = input.hostPasswords[host.key];
    if (!password) {
      throw new Error(`OpenStack 主机 ${host.key} 缺少持久化登录密码。`);
    }

    const isWindows =
      input.hostWindows?.[host.key] === true ||
      input.hostUsernames?.[host.key] === 'Administrator';
    const username = input.hostUsernames?.[host.key]?.trim() || (isWindows ? 'Administrator' : 'root');
    const hostScripts = plan.bootstrapScripts
      .filter((script) => script.targetHostKeys.includes(host.key))
      .map((script) => ({
        key: script.key,
        name: script.name,
        type: script.type,
        content: script.content,
      }));
    let mergedScripts = hostScripts;
    const customUserDataParts: string[] = [];
    const existingCustomUserData = input.hostCustomUserData?.[host.key]?.trim()
      ? input.hostCustomUserData[host.key]
      : null;
    if (host.dns) {
      if (!isWindows) {
        throw new Error(`OpenStack 主机 ${host.key} 的 Windows DNS 启动配置需要已确认的 Windows 镜像。`);
      }
      const dnsInterfaces = (
        plan.hostNetworkInterfaces.find((item) => item.hostKey === host.key)?.interfaces ?? []
      )
        .filter((nic) => Boolean(nic.nicId))
        .map((nic) => ({ nicId: nic.nicId!, privateIp: nic.privateIp }));
      const dnsUserData = buildWindowsDnsUserData({
        provider: 'openstack',
        dns: host.dns,
        interfaces: dnsInterfaces,
        scripts: hostScripts,
      });
      mergedScripts = [];
      customUserDataParts.push(dnsUserData);
    }
    if (existingCustomUserData) {
      customUserDataParts.push(existingCustomUserData);
    }
    const renderedUserData = buildOpenStackUserData({
      username,
      password,
      isWindows,
      hostName: host.hostName ?? undefined,
      bootstrapScripts: mergedScripts,
      customUserData: customUserDataParts.length ? customUserDataParts : null,
    });
    hostUserData[host.key] = renderedUserData;

    const primaryNic = interfaces.find((nic) => nic.host_key === host.key && nic.device_index === 0)!;
    const hostBootFromVolume = input.hostBootFromVolume?.[host.key] ?? bootFromVolume;
    const diskSize = input.hostSystemDiskSizes?.[host.key] ?? defaultSystemDiskSize;
    if (hostBootFromVolume && (!Number.isInteger(diskSize) || diskSize < 10 || diskSize > 2048)) {
      throw new Error(`OpenStack 主机 ${host.key} 的卷启动系统盘容量无效：${diskSize} GiB`);
    }

    const creationIntentId = createHash('sha256')
      .update(
        JSON.stringify([
          'openstack',
          account.cloudAccountContextId,
          account.accountUid,
          account.defaultRegion,
          account.defaultZoneId ?? '',
          input.rangeInstanceId,
          input.tags.PlatformCreateJobId,
          host.key,
          imageId,
          flavorId || flavorName || instanceType,
          primaryNic.zone_key,
          primaryNic.private_ip,
          hostBootFromVolume,
          diskSize,
        ]),
      )
      .digest('hex')
      .slice(0, 32);

    return {
      key: host.key,
      name: Array.from(host.name).slice(0, 60).join(''),
      host_name: host.hostName ?? '',
      image_id: imageId,
      flavor_id: flavorId,
      flavor_name: flavorId ? '' : flavorName,
      instance_type: flavorId || flavorName ? '' : instanceType,
      availability_zone: '',
      zone_key: primaryNic.zone_key,
      private_ip: primaryNic.private_ip,
      boot_from_volume: hostBootFromVolume,
      system_disk_size: diskSize,
      volume_type: defaultVolumeType,
      key_pair: '',
      config_drive: defaultConfigDrive,
      user_data: '',
      creation_intent_id: creationIntentId,
      metadata: {},
    };
  });

  const tags: Record<string, string> = {
    ...input.tags,
    CloudProvider: 'openstack',
    CloudAccountUid: account.accountUid,
    CloudAccountContextId: account.cloudAccountContextId,
    RangeInstanceId: input.rangeInstanceId,
    CreatedBy: 'cyber-range-platform',
    PlatformManaged: 'true',
  };

  return {
    resource_name_prefix: plan.resourceNamePrefix.slice(0, 35),
    range_instance_id: input.rangeInstanceId,
    region: account.defaultRegion.trim(),
    zone_id: account.defaultZoneId?.trim() ?? '',
    external_network_id: externalNetworkId,
    external_network_name: externalNetworkName,
    default_dns_nameservers: defaultDnsNameservers,
    non_snat_zone_mode: nonSnatZoneMode,
    default_egress_allow_all: true,
    default_key_pair: defaultKeyPair,
    default_config_drive: defaultConfigDrive,
    enable_neutron_tags: input.neutronTagsSupported !== false,
    entry_host_key: hostKeys.has(plan.entryHostKey) ? plan.entryHostKey : (hosts[0]?.key ?? ''),
    network_zones: networkZones,
    hosts,
    host_user_data: hostUserData,
    network_interfaces: interfaces,
    reserved_ports: reservedPorts,
    ...(containerHostPorts.length ? { container_host_ports: containerHostPorts } : {}),
    security_group_rules: securityGroupRules,
    snat_entries: plan.snatEntries.map((entry) => ({
      key: entry.key,
      zone_key: entry.sourceZoneKey,
      eip_key: entry.eipKey,
    })),
    eips,
    dnat_entries: dnatEntries,
    tags,
  };
}
