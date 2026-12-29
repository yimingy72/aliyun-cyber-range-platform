import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { SessionUserProfile } from '../auth/admin-auth.types';
import {
  assertIpv4AddressInCidr,
  resolveAlibabaCloudVpcCidrs,
  resolveOpenStackVpcCidrs,
} from '../provisioning/alibaba-cloud-vpc-cidrs';
import type {
  RangeTemplateCompiledSpec,
  RangeTemplateDirectoryRecord,
  RangeTemplateRecord,
  RangeTemplateTopologySpec,
  RangeTemplateVersionRecord,
} from './admin-record.types';

export type TemplateAuthenticatedUser = Pick<SessionUserProfile, 'id' | 'role' | 'isPlatformManager' | 'rbacMode' | 'permissions'>;
export type EcsImageSelection = {
  regionId: string;
  platformImageAssetId: string;
  imageId: string;
};
export type TemplateEcsImageValidationInput = {
  topologyGraph?: Record<string, unknown>;
  topologySpec?: RangeTemplateTopologySpec | null;
  scenarioTemplateSpec?: Record<string, unknown> | null;
  compiledProvisionSpec?: Record<string, unknown> | null;
  compiledSpec?: Record<string, unknown> | null;
};

export function isPublishedTemplate(template: RangeTemplateRecord): boolean {
  return template.visibility === 'platform' && Boolean(template.currentPublishedVersionId);
}

export function validateOptionalJsonObject(value: Record<string, unknown> | undefined, fieldName: string): void {
  if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
    throw new BadRequestException(`${fieldName} must be an object`);
  }
}

function readJsonObject(value: unknown, fieldName: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new BadRequestException(`${fieldName} must be an object`);
  return value as Record<string, unknown>;
}

function readJsonArray(value: unknown, fieldName: string): unknown[] {
  if (!Array.isArray(value)) throw new BadRequestException(`${fieldName} must be an array`);
  return value;
}

function readRequiredString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new BadRequestException(`${fieldName} must be a non-empty string`);
  return value;
}

function readNonEmptyString(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0 ? value : '';
}

function sameOrderedValues(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function assertTemplateContainerSecurityPolicy(
  input: {
    topologyGraph?: Record<string, unknown> | null;
    topologySpec?: RangeTemplateTopologySpec | null;
    scenarioTemplateSpec?: Record<string, unknown> | null;
    compiledProvisionSpec?: Record<string, unknown> | null;
  },
  currentUser?: TemplateAuthenticatedUser,
): void {
  const isPlatformManager = currentUser?.isPlatformManager === true;
  const containerRecords: Array<Record<string, unknown>> = [];
  const collectArray = (value: unknown, onlyContainerKind = false) => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (onlyContainerKind && rec.kind !== 'container' && rec.runtimeKind !== 'container') continue;
      containerRecords.push(rec);
    }
  };
  collectArray((input.topologyGraph as { nodes?: unknown } | null | undefined)?.nodes, true);
  collectArray((input.topologySpec as { containers?: unknown } | null | undefined)?.containers);
  collectArray((input.scenarioTemplateSpec as { containers?: unknown } | null | undefined)?.containers);
  collectArray((input.compiledProvisionSpec as { containers?: unknown } | null | undefined)?.containers);

  for (const container of containerRecords) {
    if (Array.isArray(container.bindMounts) && container.bindMounts.length > 0) {
      throw new BadRequestException('模板容器节点禁止配置宿主机目录挂载（bindMounts）。');
    }
    if (Array.isArray(container.devices) && container.devices.length > 0) {
      throw new BadRequestException('模板容器节点禁止配置宿主机设备透传（devices）。');
    }
    if (container.hostNetwork === true || container.hostPid === true || container.hostIpc === true) {
      throw new BadRequestException('模板容器节点禁止启用宿主机命名空间共享（hostNetwork / hostPid / hostIpc）。');
    }
    if (Array.isArray(container.capabilitiesDrop) && container.capabilitiesDrop.length > 0) {
      throw new BadRequestException('模板容器节点禁止覆写默认能力裁剪策略（capabilitiesDrop）。');
    }
    if (
      Array.isArray(container.ports) &&
      container.ports.some(
        (p) => p && typeof p === 'object' && ((p as Record<string, unknown>).hostIp !== undefined || (p as Record<string, unknown>).hostPort !== undefined),
      )
    ) {
      throw new BadRequestException('模板容器节点禁止指定宿主机端口映射（ports.hostIp / ports.hostPort）。');
    }
    const hasElevatedCaps = Array.isArray(container.capabilitiesAdd) && container.capabilitiesAdd.length > 0;
    if ((container.privileged === true || hasElevatedCaps) && !isPlatformManager) {
      throw new ForbiddenException('仅平台管理员可在模板中配置特权容器（privileged）或附加 Linux 能力（capabilitiesAdd）。');
    }
  }
}

export function validateTopologySpec(topologySpec: RangeTemplateTopologySpec, cloudProvider?: string): void {
  try {
    const cidrInput = { vpcCidr: topologySpec.vpcCidr, networkZoneCidrs: topologySpec.networkZones.map((zone) => zone.cidr) };
    if (cloudProvider === 'openstack') resolveOpenStackVpcCidrs(cidrInput);
    else resolveAlibabaCloudVpcCidrs(cidrInput);
  } catch (error) {
    throw new BadRequestException(error instanceof Error ? error.message : 'VPC CIDR 校验失败');
  }
  const zoneKeys = new Set<string>();
  const networkZoneCidrs = new Map<string, string>();
  const hostKeys = new Set<string>();
  for (const zone of topologySpec.networkZones) {
    if (zoneKeys.has(zone.key)) throw new BadRequestException(`Duplicate network zone key: ${zone.key}`);
    zoneKeys.add(zone.key);
    networkZoneCidrs.set(zone.key, zone.cidr);
  }
  for (const host of topologySpec.hosts) {
    if (hostKeys.has(host.key)) throw new BadRequestException(`Duplicate host key: ${host.key}`);
    if (!zoneKeys.has(host.zoneKey)) throw new BadRequestException(`Host ${host.key} references unknown network zone: ${host.zoneKey}`);
    try {
      assertIpv4AddressInCidr(host.privateIp, networkZoneCidrs.get(host.zoneKey)!, `Host ${host.key} private IP`);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : '主机私网 IP 校验失败');
    }
    hostKeys.add(host.key);
  }
  const containerKeys = new Set(
    Array.isArray((topologySpec as { containers?: Array<{ key?: string }> }).containers)
      ? ((topologySpec as { containers?: Array<{ key?: string }> }).containers ?? []).map((c) => c?.key).filter((k): k is string => typeof k === 'string' && Boolean(k))
      : [],
  );
  if (!hostKeys.has(topologySpec.publicEntry.hostKey) && !containerKeys.has(topologySpec.publicEntry.hostKey)) {
    throw new BadRequestException(`Public entry host does not exist in hosts: ${topologySpec.publicEntry.hostKey}`);
  }
}

export function assertCompiledEcsImageSelections(
  input: TemplateEcsImageValidationInput,
  selections: Record<string, EcsImageSelection>,
): void {
  const assertHostSelection = (hostKey: string, value: unknown) => {
    const expected = selections[hostKey];
    if (!expected) return;
    const record = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    const imageStrategy = record?.imageStrategy && typeof record.imageStrategy === 'object' ? (record.imageStrategy as Record<string, unknown>) : null;
    if (
      !record ||
      record.platformImageAssetId !== expected.platformImageAssetId ||
      record.imageId !== expected.imageId ||
      (imageStrategy && imageStrategy.imageId !== expected.imageId)
    ) {
      throw new BadRequestException(`${hostKey} 的编译镜像配置与所选镜像不一致`);
    }
  };
  for (const hosts of [input.scenarioTemplateSpec?.hosts, input.compiledProvisionSpec?.hosts]) {
    if (!Array.isArray(hosts)) continue;
    for (const hostValue of hosts) {
      const host = hostValue && typeof hostValue === 'object' && !Array.isArray(hostValue) ? (hostValue as Record<string, unknown>) : null;
      if (typeof host?.key === 'string') assertHostSelection(host.key, host);
    }
  }
  const compiledResources = Array.isArray(input.compiledSpec?.resources) ? input.compiledSpec.resources : [];
  for (const resourceValue of compiledResources) {
    const resource = resourceValue && typeof resourceValue === 'object' && !Array.isArray(resourceValue) ? (resourceValue as Record<string, unknown>) : null;
    if (resource?.type === 'host' && typeof resource.id === 'string') assertHostSelection(resource.id, resource.config);
  }
}

function collectSpecTopologyKeys(spec: Record<string, unknown>, prefix: string, label: string, checkDuplicates: boolean) {
  const topology = readJsonObject(spec.topology, `${prefix}.topology`);
  const zoneKeys = new Set<string>();
  const hostKeys = new Set<string>();
  const containerKeys = new Set<string>();
  for (const raw of readJsonArray(spec.networkZones, `${prefix}.networkZones`)) {
    const zoneKey = readRequiredString(readJsonObject(raw, `${prefix}.networkZones[]`).key, `${prefix}.networkZones[].key`);
    if (checkDuplicates && zoneKeys.has(zoneKey)) throw new BadRequestException(`Duplicate ${label.toLowerCase()} network zone key: ${zoneKey}`);
    zoneKeys.add(zoneKey);
  }
  for (const raw of readJsonArray(spec.hosts, `${prefix}.hosts`)) {
    const host = readJsonObject(raw, `${prefix}.hosts[]`);
    const hostKey = readRequiredString(host.key, `${prefix}.hosts[].key`);
    const zoneKey = readRequiredString(host.zoneKey, `${prefix}.hosts[${hostKey}].zoneKey`);
    if (checkDuplicates && hostKeys.has(hostKey)) throw new BadRequestException(`Duplicate ${label.toLowerCase()} host key: ${hostKey}`);
    if (!zoneKeys.has(zoneKey)) throw new BadRequestException(`${label} host ${hostKey} references unknown network zone: ${zoneKey}`);
    hostKeys.add(hostKey);
  }
  for (const raw of Array.isArray(spec.containers) ? spec.containers : []) {
    const container = readJsonObject(raw, `${prefix}.containers[]`);
    const key = readRequiredString(container.key, `${prefix}.containers[].key`);
    const zoneKey = readRequiredString(container.zoneKey, `${prefix}.containers[${key}].zoneKey`);
    if (checkDuplicates && (hostKeys.has(key) || containerKeys.has(key))) throw new BadRequestException(`Duplicate ${label.toLowerCase()} container key: ${key}`);
    if (!zoneKeys.has(zoneKey)) throw new BadRequestException(`${label} container ${key} references unknown network zone: ${zoneKey}`);
    containerKeys.add(key);
  }
  const entryHostKey = readRequiredString(topology.entryHostKey, `${prefix}.topology.entryHostKey`);
  if (!hostKeys.has(entryHostKey) && !containerKeys.has(entryHostKey)) {
    throw new BadRequestException(`${label} entry host does not exist in hosts: ${entryHostKey}`);
  }
  return { topology, zoneKeys, hostKeys, containerKeys };
}

function validateCompiledProvisionSpec(compiledProvisionSpec: Record<string, unknown>, scenarioTemplateSpec?: Record<string, unknown> | null): void {
  const { topology, zoneKeys, hostKeys, containerKeys } = collectSpecTopologyKeys(compiledProvisionSpec, 'compiledProvisionSpec', 'Compiled provision', false);
  const collectKeySet = (arr: unknown, name: string) =>
    new Set(
      readJsonArray(arr, `compiledProvisionSpec.${name}`).map((v) =>
        readRequiredString(readJsonObject(v, `compiledProvisionSpec.${name}[]`).key, `compiledProvisionSpec.${name}[].key`),
      ),
    );
  const natGatewayKeys = collectKeySet(compiledProvisionSpec.natGateways, 'natGateways');
  const eipKeys = collectKeySet(compiledProvisionSpec.eips, 'eips');
  for (const raw of readJsonArray(compiledProvisionSpec.snatEntries, 'compiledProvisionSpec.snatEntries')) {
    const entry = readJsonObject(raw, 'compiledProvisionSpec.snatEntries[]');
    const zoneKey = readRequiredString(entry.zoneKey, 'compiledProvisionSpec.snatEntries[].zoneKey');
    const natGatewayKey = readRequiredString(entry.natGatewayKey, 'compiledProvisionSpec.snatEntries[].natGatewayKey');
    const eipKey = readRequiredString(entry.eipKey, 'compiledProvisionSpec.snatEntries[].eipKey');
    if (!zoneKeys.has(zoneKey)) throw new BadRequestException(`Compiled provision SNAT entry references unknown network zone: ${zoneKey}`);
    if (!natGatewayKeys.has(natGatewayKey)) throw new BadRequestException(`Compiled provision SNAT entry references unknown nat gateway: ${natGatewayKey}`);
    if (!eipKeys.has(eipKey)) throw new BadRequestException(`Compiled provision SNAT entry references unknown EIP: ${eipKey}`);
  }
  for (const raw of readJsonArray(compiledProvisionSpec.dnatEntries, 'compiledProvisionSpec.dnatEntries')) {
    const entry = readJsonObject(raw, 'compiledProvisionSpec.dnatEntries[]');
    const hostKey = readRequiredString(entry.hostKey, 'compiledProvisionSpec.dnatEntries[].hostKey');
    const natGatewayKey = readRequiredString(entry.natGatewayKey, 'compiledProvisionSpec.dnatEntries[].natGatewayKey');
    const eipKey = readRequiredString(entry.eipKey, 'compiledProvisionSpec.dnatEntries[].eipKey');
    if (!hostKeys.has(hostKey) && !containerKeys.has(hostKey)) throw new BadRequestException(`Compiled provision DNAT entry references unknown host: ${hostKey}`);
    if (!natGatewayKeys.has(natGatewayKey)) throw new BadRequestException(`Compiled provision DNAT entry references unknown nat gateway: ${natGatewayKey}`);
    if (!eipKeys.has(eipKey)) throw new BadRequestException(`Compiled provision DNAT entry references unknown EIP: ${eipKey}`);
  }
  if (scenarioTemplateSpec) {
    const scenarioVpcCidr = readRequiredString(readJsonObject(scenarioTemplateSpec.topology, 'scenarioTemplateSpec.topology').vpcCidr, 'scenarioTemplateSpec.topology.vpcCidr');
    const compiledVpcCidr = readRequiredString(topology.vpcCidr, 'compiledProvisionSpec.topology.vpcCidr');
    if (scenarioVpcCidr !== compiledVpcCidr) throw new BadRequestException('compiledProvisionSpec topology does not match scenarioTemplateSpec');
  }
}

function validateCompiledResourceCoverage(compiledSpec: RangeTemplateCompiledSpec, topologySpec: RangeTemplateTopologySpec): void {
  const issues: string[] = [];
  const zoneKeys = new Set(topologySpec.networkZones.map((z) => z.key));
  const hostKeys = new Set(topologySpec.hosts.map((h) => h.key));
  const containerKeys = new Set(
    (Array.isArray((topologySpec as { containers?: Array<{ key?: string }> }).containers) ? (topologySpec as { containers?: Array<{ key?: string }> }).containers ?? [] : [])
      .map((c) => c.key)
      .filter((k): k is string => typeof k === 'string' && k.length > 0),
  );
  const switchesByZone = new Map<string, Record<string, unknown>>();
  const hostsById = new Map<string, Record<string, unknown>>();
  const natById = new Map<string, Record<string, unknown>>();
  const eipById = new Map<string, Record<string, unknown>>();
  for (const r of compiledSpec.resources) {
    if (r.type === 'switch') {
      const z = readNonEmptyString(r.config?.zoneKey);
      if (z) switchesByZone.set(z, r.config);
    } else if (r.type === 'host') {
      hostsById.set(r.id, r.config);
    } else if (r.type === 'nat_gateway') {
      natById.set(r.id, r.config);
    } else if (r.type === 'eip') {
      eipById.set(r.id, r.config);
    }
  }
  const checkField = (actual: string, expected: string, missingMsg: string, mismatchMsg: string) => {
    if (!actual) issues.push(missingMsg);
    else if (actual !== expected) issues.push(mismatchMsg);
  };
  const checkRef = (val: string, set: { has(k: string): boolean }, missingMsg: string, unknownMsg: string) => {
    if (!val) issues.push(missingMsg);
    else if (!set.has(val)) issues.push(unknownMsg);
  };
  for (const zone of topologySpec.networkZones) {
    const cfg = switchesByZone.get(zone.key);
    if (!cfg) {
      issues.push(`Missing switch resource for network zone: ${zone.key}`);
      continue;
    }
    checkField(
      readNonEmptyString(cfg.cidr),
      zone.cidr,
      `Compiled switch resource is missing cidr for zone ${zone.key}`,
      `Compiled switch resource cidr mismatch for zone ${zone.key}`,
    );
  }
  for (const host of topologySpec.hosts) {
    const cfg = hostsById.get(host.key);
    if (!cfg) {
      issues.push(`Missing host resource for topology host: ${host.key}`);
      continue;
    }
    checkField(
      readNonEmptyString(cfg.zoneKey),
      host.zoneKey,
      `Compiled host resource is missing zoneKey for host ${host.key}`,
      `Compiled host resource zoneKey mismatch for host ${host.key}`,
    );
    checkField(
      readNonEmptyString(cfg.role),
      host.role,
      `Compiled host resource is missing role for host ${host.key}`,
      `Compiled host resource role mismatch for host ${host.key}`,
    );
    checkField(
      readNonEmptyString(cfg.privateIp),
      host.privateIp,
      `Compiled host resource is missing privateIp for host ${host.key}`,
      `Compiled host resource privateIp mismatch for host ${host.key}`,
    );
    if ((cfg.exposePublic === true) !== (host.exposePublic ?? (host.key === topologySpec.publicEntry.hostKey))) {
      issues.push(`Compiled host resource public access mismatch for host ${host.key}`);
    }
  }
  for (const r of compiledSpec.resources) {
    const c = r.config;
    if (r.type === 'nat_gateway') {
      const zoneKey = readNonEmptyString(c?.zoneKey);
      checkRef(zoneKey, zoneKeys, `Compiled nat gateway is missing zoneKey: ${r.id}`, `Compiled nat gateway references unknown network zone: ${zoneKey}`);
    } else if (r.type === 'acl') {
      const zoneKey = readNonEmptyString(c?.zoneKey);
      checkRef(zoneKey, zoneKeys, `Compiled ACL is missing zoneKey: ${r.id}`, `Compiled ACL references unknown network zone: ${zoneKey}`);
    } else if (r.type === 'security_group_rule') {
      const targetHostKey = readNonEmptyString(c?.targetHostKey);
      checkRef(
        targetHostKey,
        hostKeys,
        `Compiled security group rule is missing targetHostKey: ${r.id}`,
        `Compiled security group rule references unknown host target: ${targetHostKey}`,
      );
    } else if (r.type === 'eip') {
      const t = readNonEmptyString(c?.bindTargetType);
      const k = readNonEmptyString(c?.bindTargetKey);
      if (!t) issues.push(`Compiled EIP is missing bindTargetType: ${r.id}`);
      if (!k) issues.push(`Compiled EIP is missing bindTargetKey: ${r.id}`);
      else if (t === 'host' && !hostKeys.has(k)) issues.push(`Compiled EIP references unknown host target: ${k}`);
      else if (t === 'nat_gateway' && !natById.has(k)) issues.push(`Compiled EIP references unknown nat gateway target: ${k}`);
    } else if (r.type === 'snat_entry') {
      const natGatewayKey = readNonEmptyString(c?.natGatewayKey);
      const sourceZoneKey = readNonEmptyString(c?.sourceZoneKey);
      const eipKey = readNonEmptyString(c?.eipKey);
      checkRef(
        natGatewayKey,
        natById,
        `Compiled SNAT entry is missing natGatewayKey: ${r.id}`,
        `Compiled SNAT entry references unknown nat gateway target: ${natGatewayKey}`,
      );
      checkRef(
        sourceZoneKey,
        zoneKeys,
        `Compiled SNAT entry is missing sourceZoneKey: ${r.id}`,
        `Compiled SNAT entry references unknown source network zone: ${sourceZoneKey}`,
      );
      checkRef(
        eipKey,
        eipById,
        `Compiled SNAT entry is missing eipKey: ${r.id}`,
        `Compiled SNAT entry references unknown EIP target: ${eipKey}`,
      );
    } else if (r.type === 'dnat_entry') {
      const natGatewayKey = readNonEmptyString(c?.natGatewayKey);
      const eipKey = readNonEmptyString(c?.eipKey);
      checkRef(
        natGatewayKey,
        natById,
        `Compiled DNAT entry is missing natGatewayKey: ${r.id}`,
        `Compiled DNAT entry references unknown nat gateway target: ${natGatewayKey}`,
      );
      checkRef(
        eipKey,
        eipById,
        `Compiled DNAT entry is missing eipKey: ${r.id}`,
        `Compiled DNAT entry references unknown EIP target: ${eipKey}`,
      );
      const bh = readNonEmptyString(c?.backendHostKey);
      if (!bh) issues.push(`Compiled DNAT entry is missing backendHostKey: ${r.id}`);
      else if (!hostKeys.has(bh) && !containerKeys.has(bh)) issues.push(`Compiled DNAT entry references unknown backend host target: ${bh}`);
    }
  }
  if (issues.length > 0) throw new BadRequestException(issues);
}

export function assertTemplateStateReadyForPublish(input: {
  scenarioTemplateSpec?: Record<string, unknown> | null;
  compiledProvisionSpec?: Record<string, unknown> | null;
  topologySpec?: RangeTemplateTopologySpec | null;
  compiledSpec?: RangeTemplateCompiledSpec | null;
  cloudProvider?: string;
}): void {
  const { scenarioTemplateSpec, compiledProvisionSpec, topologySpec, compiledSpec } = input;
  const scenarioMeta = scenarioTemplateSpec?.metadata && typeof scenarioTemplateSpec.metadata === 'object' && !Array.isArray(scenarioTemplateSpec.metadata)
    ? (scenarioTemplateSpec.metadata as Record<string, unknown>) : null;
  const effectiveCloudProvider = input.cloudProvider ?? (typeof scenarioMeta?.cloudProvider === 'string' ? scenarioMeta.cloudProvider : undefined);
  if (scenarioTemplateSpec) collectSpecTopologyKeys(scenarioTemplateSpec, 'scenarioTemplateSpec', 'Scenario', true);
  if (topologySpec) validateTopologySpec(topologySpec, effectiveCloudProvider);
  if (compiledProvisionSpec) validateCompiledProvisionSpec(compiledProvisionSpec, scenarioTemplateSpec);
  if (compiledSpec?.topology && topologySpec) {
    const ct = compiledSpec.topology;
    const matches = ct.vpcCidr === topologySpec.vpcCidr && ct.publicEntryHostKey === topologySpec.publicEntry.hostKey
      && sameOrderedValues(ct.networkZoneKeys, topologySpec.networkZones.map((z) => z.key))
      && sameOrderedValues(ct.hostKeys, topologySpec.hosts.map((h) => h.key));
    if (!matches) throw new BadRequestException('compiledSpec topology does not match topologySpec');
  }
  if (compiledSpec?.resources && topologySpec) validateCompiledResourceCoverage(compiledSpec, topologySpec);
}

export function toPublicTemplateView(
  template: RangeTemplateRecord & { createdBy?: string },
  topologyOverride?: RangeTemplateVersionRecord,
  currentUser?: TemplateAuthenticatedUser,
) {
  const topology = topologyOverride ?? template.currentDraftVersion ?? template.currentPublishedVersion;
  return {
    id: template.id,
    name: template.name,
    createdBy: template.createdBy,
    ownerUserId: template.ownerUserId,
    description: template.description,
    slug: template.slug,
    cloudProvider: template.cloudProvider,
    iacType: template.iacType,
    visibility: template.visibility,
    ...(currentUser
      ? {
          canManage:
            template.ownerUserId === currentUser.id &&
            (currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.template.write')),
        }
      : {}),
    status: template.visibility === 'platform' && Boolean(template.currentPublishedVersionId) ? ('published' as const) : ('private' as const),
    revision: template.revision,
    topologySpec: topology?.topologySpec ?? (topologyOverride ? undefined : template.topologySpec),
    topologyGraph: topology?.topologyGraph ?? (topologyOverride ? undefined : template.topologyGraph) ?? null,
    scenarioTemplateSpec: topology?.scenarioTemplateSpec ?? (topologyOverride ? undefined : template.scenarioTemplateSpec) ?? null,
    compiledProvisionSpec: topology?.compiledProvisionSpec ?? (topologyOverride ? undefined : template.compiledProvisionSpec) ?? null,
    compiledSpec: topology?.compiledSpec ?? (topologyOverride ? undefined : template.compiledSpec) ?? null,
    variableSchema: topology?.variableSchema ?? (topologyOverride ? undefined : template.variableSchema),
    outputSchema: topology?.outputSchema ?? (topologyOverride ? undefined : template.outputSchema),
    defaultNetworkPolicy: topology?.defaultNetworkPolicy ?? (topologyOverride ? undefined : template.defaultNetworkPolicy),
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
  };
}

export function toRangeTemplateListItem(template: RangeTemplateDirectoryRecord, currentUser?: TemplateAuthenticatedUser) {
  const externallyPublished = template.visibility === 'platform' && Boolean(template.currentPublishedVersionId);
  const visibleVersion = externallyPublished ? template.currentPublishedVersion : template.currentDraftVersion ?? template.currentPublishedVersion;
  const topologyGraph = visibleVersion?.topologyGraph ?? (externallyPublished ? null : template.topologyGraph ?? null);
  const topologySpec = visibleVersion?.topologySpec ?? (externallyPublished ? null : template.topologySpec ?? null);
  return {
    id: template.id,
    name: template.name,
    createdBy: template.createdBy,
    creatorUserId: template.creatorUserId ?? null,
    ownerUserId: template.ownerUserId,
    description: template.description,
    slug: template.slug,
    cloudProvider: template.cloudProvider,
    iacType: template.iacType,
    visibility: template.visibility,
    ...(currentUser
      ? {
          canManage:
            template.ownerUserId === currentUser.id &&
            (currentUser.rbacMode !== 'enforce' || currentUser.permissions?.includes('range.template.write')),
        }
      : {}),
    status: externallyPublished ? ('published' as const) : ('private' as const),
    revision: template.revision,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
    nodeCount: topologyGraph && typeof topologyGraph === 'object' && Array.isArray(topologyGraph.nodes) ? topologyGraph.nodes.length : 0,
    zoneCount: Array.isArray(topologySpec?.networkZones) ? topologySpec.networkZones.length : 0,
    hostCount: Array.isArray(topologySpec?.hosts) ? topologySpec.hosts.length : 0,
  };
}
