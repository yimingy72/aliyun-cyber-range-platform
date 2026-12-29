import fs from 'node:fs/promises';
import path from 'node:path';
import type { CompiledContainerNode } from '@aliyun-cyber-range/scenario-runtime';
import { isOpenStackIdentifier } from '../admin/openstack-types';
import type { ContainerHostFlavorTier } from '../container-runtime/container-host-placement-planner';
import type { EnterpriseProvisionPlan } from './enterprise-provision-plan';
import {
  assertOpenStackImagesAvailable,
  assertOpenStackNetworkAndVolumeQuotas,
  createOpenStackClientForProvisioning,
  estimateOpenStackRangeQuotaDemand,
  probeOpenStackCinderAvailability,
  selectOpenStackHostFlavors,
} from './openstack-flavor-scheduler';
import type { WorkspaceState } from './opentofu-state-evidence';
import type {
  RangeProvisionCreateInput,
  RangeProvisionDestroyInput,
  ResolvedProvisioningRuntimeConfig,
} from './provisioning.types';
import { renderOpenStackRangeVariables } from './renderers/openstack-range-renderer';
import {
  buildHostInstanceResolutionHints,
  resolveHostInstanceTypePolicy,
  type OpenTofuProvisionerEnv,
} from './open-tofu-aliyun-plan';
import {
  DESTROY_PLACEHOLDER_PASSWORD,
  requireRuntimePassword,
  resourceInstanceKey,
} from './open-tofu-evidence';

export function buildOpenStackWorkspaceIdentity(
  input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
) {
  const account = input.runtimeConfig;
  if (account?.provider !== 'openstack' || !account.cloudAccountContextId || !account.accountUid) {
    throw new Error('OpenStack workspace requires a verified frozen account');
  }
  return {
    provider: account.provider,
    cloudAccountContextId: account.cloudAccountContextId,
    cloudAccountUid: account.accountUid,
    regionId: account.defaultRegion,
    zoneId: account.defaultZoneId ?? '',
    rangeInstanceId: input.rangeInstanceId,
  };
}

export async function assertOpenStackWorkspaceIdentity(
  dir: string,
  input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
): Promise<void> {
  const actual = JSON.parse(await fs.readFile(path.join(dir, 'openstack-range-identity.json'), 'utf8'));
  if (JSON.stringify(actual) !== JSON.stringify(buildOpenStackWorkspaceIdentity(input))) {
    throw new Error('OpenStack workspace differs from frozen provider/account/region identity');
  }
}

export async function buildOpenStackRangeVariables(params: {
  input: RangeProvisionCreateInput | RangeProvisionDestroyInput;
  plan: EnterpriseProvisionPlan;
  account: ResolvedProvisioningRuntimeConfig;
  env: OpenTofuProvisionerEnv;
  requireRuntimePasswords: boolean;
  priorState?: WorkspaceState;
  priorVariables?: Record<string, any>;
  compiledContainers: CompiledContainerNode[];
  containerHostFlavorTiers: ContainerHostFlavorTier[];
}) {
  const { input, plan, account, env, priorState, priorVariables } = params;
  const hints = buildHostInstanceResolutionHints(input.compiledProvisionSpec, input.compiledSpec, input.topologyGraph);
  const deployedKeys = new Set(
    priorState?.instances
      .filter((r) => r.type === 'openstack_compute_instance_v2')
      .map((r) => resourceInstanceKey(r.address)) ?? [],
  );
  const addedHosts = plan.hostDefinitions.filter((h) => !deployedKeys.has(h.key));
  const images: Record<string, string> = Object.fromEntries(
    plan.hostDefinitions.map((h) => [h.key, hints.get(h.key)?.finalImageId ?? '']),
  );
  const bootFromVolume = account.providerConfig?.bootFromVolume === true;
  const defaultDiskSize = Number(env.OPENTOFU_SYSTEM_DISK_SIZE ?? 40);

  const openStackClient =
    params.requireRuntimePasswords || addedHosts.length > 0 || plan.dnatEntries.length > 0
      ? createOpenStackClientForProvisioning(account)
      : null;

  const [imageMetaResult, portForwardingResult, neutronTagsResult, cinderResult] = await Promise.allSettled([
    addedHosts.length > 0 && openStackClient
      ? assertOpenStackImagesAvailable(
          account,
          addedHosts.map((h) => images[h.key]),
          { client: openStackClient },
        )
      : Promise.resolve({} as Record<string, { minimumSystemDiskSize: number; isWindows: boolean }>),
    plan.dnatEntries.length > 0 && openStackClient
      ? openStackClient.hasExtension('floating-ip-port-forwarding', account.defaultRegion)
      : Promise.resolve(true),
    openStackClient
      ? openStackClient.hasExtension('tag', account.defaultRegion).catch(() => true)
      : Promise.resolve(priorVariables?.enable_neutron_tags !== false),
    addedHosts.length > 0 && openStackClient
      ? probeOpenStackCinderAvailability(openStackClient, account.defaultRegion)
      : Promise.resolve(undefined),
  ]);
  if (imageMetaResult.status === 'rejected') throw imageMetaResult.reason;
  if (portForwardingResult.status === 'rejected') throw portForwardingResult.reason;
  const imageMeta = imageMetaResult.value;
  const portForwardingSupported = portForwardingResult.value;
  const neutronTagsSupported = neutronTagsResult.status === 'fulfilled' ? neutronTagsResult.value : true;
  const cinderAvailable = cinderResult.status === 'fulfilled' ? cinderResult.value : undefined;

  const hostSystemDiskSizes: Record<string, number> = Object.fromEntries(
    plan.hostDefinitions.map((host) => {
      if (deployedKeys.has(host.key)) {
        const priorHost = priorVariables?.hosts?.find((old: any) => old.key === host.key);
        return [host.key, priorHost?.system_disk_size ?? defaultDiskSize];
      }
      const minDisk = imageMeta[images[host.key]]?.minimumSystemDiskSize ?? 0;
      const requestedDisk = hints.get(host.key)?.requestedSystemDiskGiB;
      return [host.key, Math.max(requestedDisk ?? defaultDiskSize, minDisk)];
    }),
  );

  const hostFlavors: Record<string, { flavorId?: string; flavorName?: string; instanceType?: string; vcpus?: number }> = {};
  const hostBootFromVolume: Record<string, boolean> = {};
  if (addedHosts.length > 0 && openStackClient) {
    const selected = await selectOpenStackHostFlavors(
      account,
      addedHosts.map((host) => {
        const hint = hints.get(host.key);
        const policy = resolveHostInstanceTypePolicy({
          runtimeHint: hint,
          runtimeSelections: plan.runtimeSelections.instanceTypePolicies,
        });
        const explicitFlavor = policy.fixedInstanceType ?? hint?.finalInstanceType;
        const requestedDisk = hint?.requestedSystemDiskGiB;
        const minDisk = imageMeta[images[host.key]]?.minimumSystemDiskSize ?? 0;
        return {
          key: host.key,
          vcpus: hint?.requestedCpu,
          memoryGiB: hint?.requestedMemoryGiB,
          systemDiskGiB: requestedDisk !== undefined || bootFromVolume ? hostSystemDiskSizes[host.key] : undefined,
          ...(requestedDisk === undefined && !bootFromVolume && minDisk > 0 ? { minimumDiskGiB: minDisk } : {}),
          ...(bootFromVolume ? { bootFromVolume: true } : {}),
          ...(explicitFlavor
            ? isOpenStackIdentifier(explicitFlavor)
              ? { flavorId: explicitFlavor }
              : { flavorName: explicitFlavor }
            : {}),
        };
      }),
      { client: openStackClient, cinderAvailable },
    );
    for (const [hostKey, flavor] of Object.entries(selected)) {
      hostFlavors[hostKey] = { flavorId: flavor.flavorId, flavorName: flavor.flavorName, vcpus: flavor.vcpus };
      hostBootFromVolume[hostKey] = flavor.bootFromVolume === true;
      if (!hostBootFromVolume[hostKey] && hints.get(hostKey)?.requestedSystemDiskGiB === undefined && flavor.diskGiB > 0) {
        hostSystemDiskSizes[hostKey] = flavor.diskGiB;
      }
    }
  }

  for (const old of priorVariables?.hosts ?? []) {
    if (deployedKeys.has(old.key) && plan.hostDefinitions.some((h) => h.key === old.key)) {
      images[old.key] = old.image_id;
      hostFlavors[old.key] = {
        flavorId: old.flavor_id || undefined,
        flavorName: old.flavor_name || undefined,
        instanceType: old.instance_type || undefined,
      };
      if (typeof old.boot_from_volume === 'boolean') {
        hostBootFromVolume[old.key] = old.boot_from_volume;
      }
    }
  }

  const hostPasswords = Object.fromEntries(
    plan.hostDefinitions.map((h) => [
      h.key,
      params.requireRuntimePasswords
        ? requireRuntimePassword(input.runtimeCredentials, h.key)
        : DESTROY_PLACEHOLDER_PASSWORD,
    ]),
  );
  const hostUsernames = Object.fromEntries(
    plan.hostDefinitions
      .map((h) => [h.key, input.runtimeCredentials?.[h.key]?.username ?? ''])
      .filter(([, u]) => Boolean(u)),
  );
  const hostWindows = Object.fromEntries(
    plan.hostDefinitions.map((h) => [
      h.key,
      deployedKeys.has(h.key)
        ? input.runtimeCredentials?.[h.key]?.username === 'Administrator'
        : Boolean(
            imageMeta[images[h.key]]?.isWindows || input.runtimeCredentials?.[h.key]?.username === 'Administrator',
          ),
    ]),
  );

  const { hostPortSecurityEnabled, hostAllowedAddressPairs } = extractOpenStackHostNicExtras({
    compiledProvisionSpec: input.compiledProvisionSpec,
    compiledSpec: input.compiledSpec,
    topologyGraph: input.topologyGraph,
  });

  const rendered = renderOpenStackRangeVariables({
    plan,
    rangeInstanceId: input.rangeInstanceId,
    account,
    hostFlavors,
    hostImageIds: images,
    hostPasswords,
    hostUsernames,
    hostWindows,
    hostSystemDiskSizes,
    hostBootFromVolume,
    hostPortSecurityEnabled,
    hostAllowedAddressPairs,
    tags: input.billingTags ?? {},
    externalNetworkId: account.providerConfig?.externalNetworkId,
    externalNetworkName: account.providerConfig?.externalNetworkName,
    bootFromVolume,
    defaultDnsNameservers: account.providerConfig?.dnsNameservers,
    systemDiskSize: defaultDiskSize,
    portForwardingSupported,
    neutronTagsSupported,
    compiledContainers: params.compiledContainers,
    containerHostFlavorTiers: params.containerHostFlavorTiers,
  });

  if (params.requireRuntimePasswords && openStackClient) {
    const fullDemand = estimateOpenStackRangeQuotaDemand(rendered);
    const priorDemand = priorVariables
      ? estimateOpenStackRangeQuotaDemand({
          network_zones: priorVariables.network_zones ?? [],
          non_snat_zone_mode: priorVariables.non_snat_zone_mode,
          hosts: priorVariables.hosts ?? [],
          network_interfaces: priorVariables.network_interfaces ?? [],
          reserved_ports: priorVariables.reserved_ports ?? [],
          security_group_rules: priorVariables.security_group_rules ?? [],
          default_egress_allow_all: priorVariables.default_egress_allow_all,
          eips: priorVariables.eips ?? [],
          dnat_entries: priorVariables.dnat_entries ?? [],
        })
      : null;
    const delta = (nextVal: number | undefined, prevVal: number | undefined) =>
      Math.max(0, (nextVal ?? 0) - (prevVal ?? 0));
    await assertOpenStackNetworkAndVolumeQuotas(
      account,
      {
        network: {
          router: delta(fullDemand.network.router, priorDemand?.network.router),
          network: delta(fullDemand.network.network, priorDemand?.network.network),
          subnet: delta(fullDemand.network.subnet, priorDemand?.network.subnet),
          port: delta(fullDemand.network.port, priorDemand?.network.port),
          floatingip: delta(fullDemand.network.floatingip, priorDemand?.network.floatingip),
          securityGroup: delta(fullDemand.network.securityGroup, priorDemand?.network.securityGroup),
          securityGroupRule: delta(fullDemand.network.securityGroupRule, priorDemand?.network.securityGroupRule),
        },
        volume: {
          volumes: delta(fullDemand.volume.volumes, priorDemand?.volume.volumes),
          gigabytes: delta(fullDemand.volume.gigabytes, priorDemand?.volume.gigabytes),
        },
      },
      { client: openStackClient },
    );
  }

  return rendered;
}

export function extractOpenStackHostNicExtras(input: {
  compiledProvisionSpec?: Record<string, unknown> | null;
  compiledSpec?: { resources?: Array<{ id?: string; type?: string; config?: Record<string, unknown> }> } | null;
  topologyGraph?: Record<string, unknown> | null;
}): {
  hostPortSecurityEnabled: Record<string, Record<number, boolean>>;
  hostAllowedAddressPairs: Record<string, Record<number, string[]>>;
} {
  const hostPortSecurityEnabled: Record<string, Record<number, boolean>> = {};
  const hostAllowedAddressPairs: Record<string, Record<number, string[]>> = {};

  const recordNic = (hostKey: string, deviceIndex: number, nic: Record<string, unknown>) => {
    if (!hostKey || !Number.isInteger(deviceIndex) || deviceIndex < 0) return;
    const rawPortSec = nic.portSecurityEnabled ?? nic.port_security_enabled;
    if (typeof rawPortSec === 'boolean') {
      (hostPortSecurityEnabled[hostKey] ??= {})[deviceIndex] = rawPortSec;
    }
    const rawPairs = nic.allowedAddressPairs ?? nic.allowed_address_pairs;
    if (Array.isArray(rawPairs)) {
      const pairs = rawPairs
        .filter((e): e is string => typeof e === 'string' && e.trim().length > 0)
        .map((e) => e.trim());
      if (pairs.length > 0) {
        const existing = (hostAllowedAddressPairs[hostKey] ??= {})[deviceIndex] ?? [];
        hostAllowedAddressPairs[hostKey][deviceIndex] = [...new Set([...existing, ...pairs])];
      }
    }
  };

  const recordNicList = (hostKey: string, nics: unknown) => {
    if (!hostKey || !Array.isArray(nics)) return;
    nics.forEach((nic, idx) => {
      if (!nic || typeof nic !== 'object') return;
      const rec = nic as Record<string, unknown>;
      const devIdx =
        typeof rec.deviceIndex === 'number'
          ? rec.deviceIndex
          : typeof rec.device_index === 'number'
            ? rec.device_index
            : idx;
      recordNic(hostKey, devIdx, rec);
    });
  };

  for (const node of Array.isArray(input.topologyGraph?.nodes) ? input.topologyGraph.nodes : []) {
    if (!node || typeof node !== 'object') continue;
    const rec = node as Record<string, unknown>;
    const hostKey =
      typeof rec.hostKey === 'string' ? rec.hostKey : typeof rec.key === 'string' ? rec.key : typeof rec.id === 'string' ? rec.id : '';
    recordNicList(hostKey, rec.nics);
  }

  for (const resource of Array.isArray(input.compiledSpec?.resources) ? input.compiledSpec.resources : []) {
    if (resource?.type === 'host' && resource.config && typeof resource.config === 'object') {
      recordNicList(typeof resource.id === 'string' ? resource.id : '', resource.config.nics);
    }
  }

  const spec = input.compiledProvisionSpec;
  const specNics = Array.isArray(spec?.networkInterfaces)
    ? spec.networkInterfaces
    : Array.isArray(spec?.network_interfaces)
      ? spec.network_interfaces
      : [];
  for (const nic of specNics) {
    if (!nic || typeof nic !== 'object') continue;
    const rec = nic as Record<string, unknown>;
    const hostKey = typeof rec.hostKey === 'string' ? rec.hostKey : typeof rec.host_key === 'string' ? rec.host_key : '';
    const devIdx =
      typeof rec.deviceIndex === 'number' ? rec.deviceIndex : typeof rec.device_index === 'number' ? rec.device_index : 0;
    recordNic(hostKey, devIdx, rec);
  }
  for (const group of Array.isArray(spec?.hostNetworkInterfaces) ? spec.hostNetworkInterfaces : []) {
    if (!group || typeof group !== 'object') continue;
    const rec = group as Record<string, unknown>;
    const hostKey = typeof rec.hostKey === 'string' ? rec.hostKey : typeof rec.host_key === 'string' ? rec.host_key : '';
    recordNicList(hostKey, rec.interfaces);
  }

  return { hostPortSecurityEnabled, hostAllowedAddressPairs };
}
