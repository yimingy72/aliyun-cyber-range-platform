import { validateHostDnsConfig } from './host-dns';
import type { CompiledDnatEntry, CompiledProvisionSpec } from './compiled-provision-spec';
import type {
  ScenarioTemplateAclRule,
  ScenarioTemplateDnatConfig,
  ScenarioTemplateSecurityGroupRule,
  ScenarioTemplateSpec,
} from './scenario-template-spec';

function compileSecurityGroupRule(rule: ScenarioTemplateSecurityGroupRule, includeDeviceIndex: boolean) {
  return {
    key: rule.key,
    targetHostKey: rule.targetHostKey,
    ...(includeDeviceIndex ? { targetDeviceIndex: rule.targetDeviceIndex } : {}),
    direction: rule.direction,
    protocol: rule.protocol,
    portRange: rule.portRange,
    sourceCidr: rule.sourceCidr,
    policy: rule.policy,
    priority: rule.priority ?? 1,
  };
}

function compileAclRule(rule: ScenarioTemplateAclRule) {
  return {
    key: rule.key,
    zoneKey: rule.zoneKey,
    direction: rule.direction,
    protocol: rule.protocol,
    portRange: rule.portRange,
    sourceCidr: rule.sourceCidr,
    policy: rule.policy,
    priority: rule.priority ?? 1,
  };
}

function compileEntityDnatEntries(
  key: string,
  dnat: ScenarioTemplateDnatConfig | undefined,
  fallbackBackend?: { ip: string; zoneKey: string },
): CompiledDnatEntry[] {
  if (!dnat?.enabled) return [];
  return (dnat.mappings ?? []).map((mapping) => ({
    key: `dnat-${key}-${mapping.protocol}-${mapping.externalPort}`,
    hostKey: key,
    ...(fallbackBackend
      ? {
          backendPrivateIp: mapping.backendPrivateIp ?? fallbackBackend.ip,
          backendZoneKey: mapping.backendZoneKey ?? fallbackBackend.zoneKey,
        }
      : mapping.backendPrivateIp
        ? { backendPrivateIp: mapping.backendPrivateIp, backendZoneKey: mapping.backendZoneKey }
        : {}),
    natGatewayKey: dnat.natGatewayKey ?? '',
    eipKey: dnat.eipKey ?? '',
    protocol: mapping.protocol,
    externalPort: mapping.externalPort,
    internalPort: mapping.internalPort,
  }));
}

export function compileScenarioTemplateSpec(template: ScenarioTemplateSpec): CompiledProvisionSpec {
  const imagePolicies = Object.fromEntries(template.runtimePreferences.imagePolicies.map((p) => [p.key, p]));
  const instanceTypePolicies = Object.fromEntries(template.runtimePreferences.instanceTypePolicies.map((p) => [p.key, p]));
  const bootstrapScripts = template.bootstrap.scripts.map((script) => ({
    key: script.key,
    name: script.name,
    type: script.type,
    content: script.content,
    targetHostKeys: template.hosts.filter((h) => h.bootstrapRef === script.key).map((h) => h.key),
  }));

  return {
    schemaVersion: '1.0.0',
    identity: {
      templateSlug: template.metadata.slug,
      templateVersion: template.metadata.version,
      cloudProvider: template.metadata.cloudProvider,
      iacType: template.metadata.iacType,
    },
    topology: {
      vpcCidr: template.topology.vpcCidr,
      ...(template.topology.secondaryVpcCidrs?.length ? { secondaryVpcCidrs: template.topology.secondaryVpcCidrs } : {}),
      entryHostKey: template.topology.entryHostKey,
    },
    networkZones: template.networkZones.map((zone) => ({
      key: zone.key,
      name: zone.name,
      cidr: zone.cidr,
      purpose: zone.purpose,
      isPublicEntry: Boolean(zone.isPublicEntry),
      routeRole: zone.routeRole ?? (zone.isPublicEntry ? 'entry' : 'internal'),
      natGatewayKey: zone.natGatewayKey ?? zone.snat?.natGatewayKey,
    })),
    hosts: template.hosts.map((host) => ({
      key: host.key,
      name: host.name,
      hostName: host.hostName,
      role: host.role,
      zoneKey: host.zoneKey,
      primaryPrivateIp: host.primaryPrivateIp,
      exposePublic: Boolean(host.exposePublic),
      platformImageAssetId: host.platformImageAssetId,
      imageId: host.imageId,
      ...(host.dns !== undefined
        ? { dns: validateHostDnsConfig(host.dns, (host.networkInterfaces ?? []).flatMap((nic) => (nic.nicId ? [nic.nicId] : [])), `hosts.${host.key}.dns`) }
        : {}),
      accountPreset: host.accountPreset
        ? { username: host.accountPreset.username, password: host.accountPreset.password }
        : undefined,
      networkInterfaces:
        host.networkInterfaces?.map((nic) => ({
          nicId: nic.nicId,
          deviceIndex: nic.deviceIndex,
          zoneKey: nic.zoneKey,
          privateIp: nic.privateIp,
          secondaryIps: nic.secondaryIps,
          description: nic.description,
        })) ?? [{ deviceIndex: 0, zoneKey: host.zoneKey, privateIp: host.primaryPrivateIp }],
      bootstrapScriptKey: host.bootstrapRef,
      imagePolicyKey: host.imagePolicyRef,
      instanceTypePolicyKey: host.instanceTypePolicyRef,
      tags: host.tags,
    })),
    ...(template.containers?.length
      ? {
          containers: template.containers.map((c) => ({
            key: c.key,
            name: c.name,
            image: c.image,
            zoneKey: c.zoneKey,
            fixedIp: c.fixedIp,
            ports: (c.ports ?? []).map((p) => ({
              containerPort: p.containerPort,
              protocol: p.protocol === 'udp' ? 'udp' : 'tcp',
              ...(p.hostPort !== undefined ? { hostPort: p.hostPort } : {}),
            })),
            env: { ...(c.env ?? {}) },
            ...(c.cpuLimit !== undefined ? { cpuLimit: c.cpuLimit } : {}),
            ...(c.memoryLimitMb !== undefined ? { memoryLimitMb: c.memoryLimitMb } : {}),
            ...(c.diskQuotaGb !== undefined ? { diskQuotaGb: c.diskQuotaGb } : {}),
            privileged: Boolean(c.privileged),
            capabilitiesAdd: [...(c.capabilitiesAdd ?? [])],
            publicAccess: c.publicAccess ?? { mode: 'none' as const },
            ...(c.command ? { command: [...c.command] } : {}),
            ...(c.entrypoint ? { entrypoint: [...c.entrypoint] } : {}),
            ...(c.securityGroupRules?.length
              ? { securityGroupRules: c.securityGroupRules.map((r) => compileSecurityGroupRule(r, false)) }
              : {}),
            ...(c.tags ? { tags: [...c.tags] } : {}),
          })),
        }
      : {}),
    natGateways: template.nat.natGateways.map(({ key, name, zoneKey }) => ({ key, name, zoneKey })),
    eips: template.nat.eips.map(({ key, name, bindTargetType, bindTargetKey, bandwidthMbps }) => ({
      key, name, bindTargetType, bindTargetKey, bandwidthMbps,
    })),
    snatEntries: template.networkZones
      .filter((z) => z.snat?.enabled && z.snat.natGatewayKey && z.snat.eipKey)
      .map((z) => ({ key: `snat-${z.key}`, zoneKey: z.key, natGatewayKey: z.snat!.natGatewayKey!, eipKey: z.snat!.eipKey! })),
    dnatEntries: [
      ...template.hosts.flatMap((h) => compileEntityDnatEntries(h.key, h.dnat)),
      ...(template.containers ?? []).flatMap((c) => compileEntityDnatEntries(c.key, c.dnat, { ip: c.fixedIp, zoneKey: c.zoneKey })),
    ],
    securityGroupRulesConfigured: true,
    securityGroupRules: [
      ...(template.access.securityGroupRules ?? []).map((r) => compileSecurityGroupRule(r, true)),
      ...template.hosts.flatMap((host) =>
        (host.portGroupRefs ?? []).flatMap((ref) => {
          const group = template.access.portGroups.find((c) => c.key === ref);
          if (!group) return [];
          return group.rules.map((r, i) => ({
            key: `${host.key}-${group.key}-${i + 1}`,
            targetHostKey: host.key,
            direction: 'ingress' as const,
            protocol: r.protocol,
            portRange: r.portRange,
            sourceCidr: r.sourceCidr,
            policy: 'accept' as const,
            priority: 1,
            derivedFromPortGroupKey: group.key,
          }));
        }),
      ),
    ],
    aclRules: (template.access.aclRules ?? []).map(compileAclRule),
    bootstrapScripts,
    runtimeSelections: { imagePolicies, instanceTypePolicies },
  };
}
