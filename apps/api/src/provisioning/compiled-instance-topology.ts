import type { RangeTemplateCompiledSpec, RangeTemplateTopologySpec } from '../admin/admin-record.types';

export function compiledInstanceTopology(provision: Record<string, unknown> | null | undefined, compiled: RangeTemplateCompiledSpec | null | undefined) {
  return fromProvisionSpec(provision) ?? fromResourceSpec(compiled);
}

function fromProvisionSpec(
  compiledProvisionSpec: Record<string, unknown> | null | undefined,
): RangeTemplateTopologySpec | null {
  if (!compiledProvisionSpec) {
    return null;
  }

  const topology = readJsonObject(compiledProvisionSpec.topology);
  const networkZones = readJsonArray(compiledProvisionSpec.networkZones);
  const hosts = readJsonArray(compiledProvisionSpec.hosts);
  const entryHostKey = typeof topology?.entryHostKey === 'string' ? topology.entryHostKey : null;
  const vpcCidr = typeof topology?.vpcCidr === 'string' ? topology.vpcCidr : null;

  if (!entryHostKey || !vpcCidr || networkZones.length === 0 || hosts.length === 0) {
    return null;
  }

  return {
    vpcCidr,
    networkZones: networkZones.flatMap((zoneValue) => {
      const zone = readJsonObject(zoneValue);
      if (!zone || typeof zone.key !== 'string' || typeof zone.name !== 'string' || typeof zone.cidr !== 'string') {
        return [];
      }

      return [{
        key: zone.key,
        name: zone.name,
        purpose: typeof zone.purpose === 'string' ? zone.purpose : zone.key,
        cidr: zone.cidr,
        ...(zone.isPublicEntry === true ? { isPublicEntry: true } : {}),
      }];
    }),
    hosts: hosts.flatMap((hostValue) => {
      const host = readJsonObject(hostValue);
      if (
        !host ||
        typeof host.key !== 'string' ||
        typeof host.name !== 'string' ||
        typeof host.zoneKey !== 'string' ||
        typeof host.role !== 'string'
      ) {
        return [];
      }

      const privateIp = readCompiledProvisionHostPrivateIp(host);

      if (!privateIp) {
        return [];
      }

      return [{
        key: host.key,
        name: host.name,
        zoneKey: host.zoneKey,
        role: host.role,
        privateIp,
        ...(host.exposePublic === true ? { exposePublic: true } : {}),
      }];
    }),
    publicEntry: {
      hostKey: entryHostKey,
      protocols: [{ protocol: 'ssh', port: 22 }],
    },
  };
}

function fromResourceSpec(
  compiledSpec: RangeTemplateCompiledSpec | null | undefined,
): RangeTemplateTopologySpec | null {
  if (!compiledSpec) {
    return null;
  }

  if (compiledSpec.topologySpec) {
    return compiledSpec.topologySpec;
  }

  const switchResources = compiledSpec.resources.filter((resource) => resource.type === 'switch');
  const hostResources = compiledSpec.resources.filter((resource) => resource.type === 'host');
  const vpcCidr = compiledSpec.topology?.vpcCidr;

  if (!vpcCidr || switchResources.length === 0 || hostResources.length === 0) {
    return null;
  }

  const publicEntryHostKey =
    compiledSpec.topology?.publicEntryHostKey ??
    hostResources.find((resource) => resource.config.exposePublic === true)?.id ??
    hostResources.find((resource) => resource.config.role === 'entry')?.id;

  if (!publicEntryHostKey) {
    return null;
  }

  const publicEntryHost = hostResources.find((resource) => resource.id === publicEntryHostKey);

  if (!publicEntryHost?.config.zoneKey) {
    return null;
  }

  return {
    vpcCidr,
    networkZones: switchResources.flatMap((resource) => {
      const zoneKey = typeof resource.config.zoneKey === 'string' ? resource.config.zoneKey : null;
      const name = typeof resource.config.label === 'string' ? resource.config.label : null;
      const cidr = typeof resource.config.cidr === 'string' ? resource.config.cidr : null;

      if (!zoneKey || !name || !cidr) {
        return [];
      }

      return [{
        key: zoneKey,
        name,
        purpose: typeof resource.config.purpose === 'string' ? resource.config.purpose : zoneKey,
        cidr,
        ...(zoneKey === publicEntryHost.config.zoneKey ? { isPublicEntry: true } : {}),
      }];
    }),
    hosts: hostResources.flatMap((resource) => {
      const zoneKey = typeof resource.config.zoneKey === 'string' ? resource.config.zoneKey : null;
      const role = typeof resource.config.role === 'string' ? resource.config.role : null;
      const privateIp = typeof resource.config.privateIp === 'string' ? resource.config.privateIp : null;

      if (!zoneKey || !role || !privateIp) {
        return [];
      }

      return [{
        key: resource.id,
        name: typeof resource.config.label === 'string' ? resource.config.label : resource.id,
        zoneKey,
        role,
        privateIp,
        ...(typeof resource.config.exposePublic === 'boolean'
          ? { exposePublic: resource.config.exposePublic }
          : {}),
      }];
    }),
    publicEntry: {
      hostKey: publicEntryHostKey,
      protocols: [{ protocol: 'ssh', port: 22 }],
    },
  };
}

function readCompiledProvisionHostPrivateIp(host: Record<string, unknown>) {
  if (typeof host.primaryPrivateIp === 'string') {
    return host.primaryPrivateIp;
  }

  const primaryInterface = readJsonObject(readJsonArray(host.networkInterfaces)[0]);

  if (typeof primaryInterface?.privateIp === 'string') {
    return primaryInterface.privateIp;
  }

  return null;
}

function readJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function readJsonArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}
