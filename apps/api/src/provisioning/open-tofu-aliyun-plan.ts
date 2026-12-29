import { performAliyunRpcRequest as executeAliyunRpcRequest } from '../admin/aliyun-rpc-client';
import { readAliyunImageSystemDisk } from '../admin/aliyun-image-capacity';
import { isOpenStackIdentifier } from '../admin/openstack-types';
import type { RangeRuntimeCredentials, RangeTemplateCompiledSpec, SingleInstanceConfig, SingleInstanceNetworkProfileRecord } from '../admin/admin-record.types';
import { normalizeArrayValue, readOptionalString, readRecord, readStringArray } from '../common/value-parsers';
import { selectZoneAndHostInstanceTypes } from './aliyun-zone-instance-scheduler';
import type { EnterpriseProvisionPlan } from './enterprise-provision-plan';
import { resolvePreferredInstanceTypes } from './instance-type-catalog';
import type { WorkspaceState } from './opentofu-state-evidence';
import { runWithBoundedConcurrency } from './provision-perf.utils';
import type { ProvisioningAttemptedZoneSummary, RangeProvisionCreateInput, RangeProvisionDestroyInput, ResolvedProvisioningRuntimeConfig } from './provisioning.types';
import type { AlibabaCloudOpenTofuRenderer } from './renderers/alibaba-cloud-opentofu-renderer';
import { buildSingleInstanceRootWrapperFiles } from './single-instance-root-wrapper-template';
import { DESTROY_PLACEHOLDER_PASSWORD, requireRuntimePassword, resourceInstanceKey } from './open-tofu-evidence';

export type OpenTofuProvisionerEnv = Partial<Pick<NodeJS.ProcessEnv,
  | 'OPENSTACK_PROVIDER_ZIP_PATH' | 'OPENSTACK_PROVIDER_UNPACKED_MIRROR_ROOT'
  | 'ALICLOUD_ACCESS_KEY' | 'ALICLOUD_SECRET_KEY' | 'ALICLOUD_REGION' | 'ALICLOUD_ZONE_ID'
  | 'ALICLOUD_DNS_SKIP_IMAGE_OS_CHECK' | 'ALICLOUD_IMAGE_ID' | 'ALICLOUD_IMAGE_ID_PREFERENCES'
  | 'ALICLOUD_INSTANCE_TYPE' | 'ALICLOUD_INSTANCE_TYPE_PREFERENCES' | 'ALICLOUD_PROVIDER_ZIP_PATH'
  | 'OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT' | 'RANGE_PROVISIONER_MODE' | 'OPENTOFU_BINARY'
  | 'OPENTOFU_PARALLELISM' | 'OPENTOFU_RANGE_PARALLELISM' | 'OPENTOFU_WORKSPACES_ROOT'
  | 'PATH' | 'TF_CLI_CONFIG_FILE' | 'OPENTOFU_INSTANCE_TYPE' | 'OPENTOFU_INSTANCE_TYPE_PREFERENCES'
  | 'OPENTOFU_IMAGE_ID' | 'OPENTOFU_IMAGE_ID_PREFERENCES' | 'OPENTOFU_ALLOWED_INGRESS_CIDR'
  | 'OPENTOFU_SYSTEM_DISK_CATEGORY' | 'OPENTOFU_SYSTEM_DISK_SIZE' | 'OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT'
  | 'OPENTOFU_PASSTHROUGH_PROXY' | 'HTTPS_PROXY' | 'HTTP_PROXY' | 'ALL_PROXY'
  | 'https_proxy' | 'http_proxy' | 'all_proxy' | 'NO_PROXY' | 'no_proxy'
>>;

export type AvailableInstanceTypeResolverInput = {
  accessKey: string;
  secretKey: string;
  regionId: string;
  zoneId: string;
  systemDiskCategory?: string;
  preferredInstanceTypes: string[];
  strictPreferredInstanceTypes?: boolean;
};
export type AvailableInstanceTypeResolver = (input: AvailableInstanceTypeResolverInput) => Promise<string>;
export type AvailableImageIdResolverInput = {
  accessKey: string;
  secretKey: string;
  regionId: string;
  requestedImageId?: string;
  preferredImageIds: string[];
};
export type AvailableImageIdResolver = (input: AvailableImageIdResolverInput) => Promise<string>;
export type HostInstanceResolutionHint = {
  instanceTypePolicyKey?: string;
  requestedCpu?: number;
  requestedMemoryGiB?: number;
  requestedSystemDiskGiB?: number;
  finalInstanceType?: string;
  finalImageId?: string;
  instanceTypeStrategy?: { mode?: string; instanceType?: string; preferredInstanceTypes: string[] };
};

const DEFAULT_AUTO_INSTANCE_TYPE_PREFERENCES = [
  'ecs.u1-c1m2.large', 'ecs.e-c1m2.large', 'ecs.t6-c1m2.large', 'ecs.c6t.large',
  'ecs.hfc6.large', 'ecs.sn1ne.large', 'ecs.sn1.medium', 'ecs.n1.medium',
  'ecs.c7.large', 'ecs.g7.large', 'ecs.c6.large', 'ecs.g6.large',
];
const DEFAULT_AUTO_IMAGE_ID_PREFERENCES = [
  'ubuntu_24_04_x64_20G_alibase_20260615.vhd', 'ubuntu_22_04_x64_20G_alibase_20260615.vhd',
  'debian_12_14_x64_20G_alibase_20260609.vhd', 'centos_stream_9_x64_20G_alibase_20260616.vhd',
];

function readCsvEnvPreferences(raw: string | null | undefined, fallback: string[]): string[] {
  const configured = readOptionalString(raw);
  const items = configured ? configured.split(',').map((item) => item.trim()).filter(Boolean) : [];
  return items.length > 0 ? items : fallback;
}

export const readInstanceTypePreferences = (env: OpenTofuProvisionerEnv) =>
  readCsvEnvPreferences(env.OPENTOFU_INSTANCE_TYPE_PREFERENCES ?? env.ALICLOUD_INSTANCE_TYPE_PREFERENCES, DEFAULT_AUTO_INSTANCE_TYPE_PREFERENCES);

export const readImageIdPreferences = (env: OpenTofuProvisionerEnv) =>
  readCsvEnvPreferences(env.OPENTOFU_IMAGE_ID_PREFERENCES ?? env.ALICLOUD_IMAGE_ID_PREFERENCES, DEFAULT_AUTO_IMAGE_ID_PREFERENCES);

export const buildSingleInstanceName = (config: SingleInstanceConfig) =>
  config.quantityIndex <= 1 ? config.baseName : `${config.baseName}-${String(config.quantityIndex).padStart(2, '0')}`;

export function buildHostInstanceResolutionHints(
  compiledProvisionSpec: Record<string, unknown> | null | undefined,
  compiledSpec: RangeTemplateCompiledSpec | null | undefined,
  topologyGraph: Record<string, unknown> | null | undefined,
): Map<string, HostInstanceResolutionHint> {
  const hints = new Map<string, HostInstanceResolutionHint>();
  const readDiskGiB = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.ceil(value) : undefined;
  const merge = (key: string, patch: HostInstanceResolutionHint) => hints.set(key, { ...(hints.get(key) ?? {}), ...patch });

  for (const hostValue of Array.isArray(compiledProvisionSpec?.hosts) ? compiledProvisionSpec.hosts : []) {
    const rec = readRecord(hostValue);
    if (!rec || typeof rec.key !== 'string') continue;
    const finalImageId = resolveFinalImageIdFromRecord(rec);
    const requestedSystemDiskGiB = readDiskGiB(rec.systemDiskSize);
    merge(rec.key, {
      ...(typeof rec.instanceTypePolicyKey === 'string' ? { instanceTypePolicyKey: rec.instanceTypePolicyKey } : {}),
      ...(typeof rec.instanceType === 'string' ? { finalInstanceType: rec.instanceType } : {}),
      ...(requestedSystemDiskGiB !== undefined ? { requestedSystemDiskGiB } : {}),
      ...(finalImageId ? { finalImageId } : {}),
    });
  }

  for (const resource of compiledSpec?.resources ?? []) {
    if (resource.type !== 'host') continue;
    const strategyRec = readRecord(resource.config.instanceTypeStrategy);
    const instanceTypeStrategy = strategyRec
      ? {
          ...(typeof strategyRec.mode === 'string' ? { mode: strategyRec.mode } : {}),
          ...(typeof strategyRec.instanceType === 'string' ? { instanceType: strategyRec.instanceType } : {}),
          preferredInstanceTypes: readStringArray(strategyRec.preferredInstanceTypes),
        }
      : undefined;
    const finalImageId = resolveFinalImageIdFromRecord(resource.config);
    const requestedSystemDiskGiB = readDiskGiB(resource.config.systemDiskSize);
    merge(resource.id, {
      ...(typeof resource.config.cpu === 'number' ? { requestedCpu: resource.config.cpu } : {}),
      ...(typeof resource.config.memory === 'number' ? { requestedMemoryGiB: resource.config.memory } : {}),
      ...(requestedSystemDiskGiB !== undefined ? { requestedSystemDiskGiB } : {}),
      ...(typeof resource.config.instanceType === 'string' ? { finalInstanceType: resource.config.instanceType } : {}),
      ...(finalImageId ? { finalImageId } : {}),
      ...(instanceTypeStrategy ? { instanceTypeStrategy } : {}),
    });
  }

  for (const nodeValue of Array.isArray(topologyGraph?.nodes) ? topologyGraph.nodes : []) {
    const node = readRecord(nodeValue);
    const nodeData = readRecord(node?.data) ?? node;
    if (!node || !nodeData || node.kind !== 'ecs' || typeof node.id !== 'string') continue;
    const finalImageId = resolveFinalImageIdFromRecord(nodeData);
    const requestedSystemDiskGiB = readDiskGiB(nodeData.systemDiskSize);
    merge(node.id, {
      ...(requestedSystemDiskGiB !== undefined ? { requestedSystemDiskGiB } : {}),
      ...(finalImageId ? { finalImageId } : {}),
    });
  }
  return hints;
}

function normalizeExplicitFinalImageId(value: string | null | undefined): string | undefined {
  const normalized = readOptionalString(value);
  return normalized && (/\.vhd$/i.test(normalized) || /^(?:m|img)-[a-z0-9]+$/i.test(normalized) || isOpenStackIdentifier(normalized))
    ? normalized
    : undefined;
}

function resolveFinalImageIdFromRecord(record: Record<string, unknown>): string | undefined {
  const fixed = normalizeExplicitFinalImageId(typeof record.imageId === 'string' ? record.imageId : undefined);
  if (fixed) return fixed;
  const strategy = readRecord(record.imageStrategy);
  return strategy?.mode === 'fixed' && typeof strategy.imageId === 'string' ? normalizeExplicitFinalImageId(strategy.imageId) : undefined;
}

export function resolveHostInstanceTypePolicy(input: {
  runtimeSelections: Record<string, unknown>;
  runtimeHint: HostInstanceResolutionHint | undefined;
}) {
  const selection = input.runtimeHint?.instanceTypePolicyKey ? readRecord(input.runtimeSelections[input.runtimeHint.instanceTypePolicyKey]) : null;
  const strategy = input.runtimeHint?.instanceTypeStrategy;
  const mode = (typeof selection?.mode === 'string' ? selection.mode : undefined) ?? strategy?.mode ?? 'auto';
  const explicit = readOptionalString((typeof selection?.instanceType === 'string' ? selection.instanceType : undefined) ?? strategy?.instanceType);
  const preferred = [...new Set([...readStringArray(selection?.preferredInstanceTypes), ...(strategy?.preferredInstanceTypes ?? [])])];

  if (mode === 'fixed' && explicit) return { fixedInstanceType: explicit, preferredInstanceTypes: [] as string[], strictPreferredInstanceTypes: true };
  if (preferred.length > 0) return { preferredInstanceTypes: preferred, strictPreferredInstanceTypes: mode === 'fixed' };
  if (input.runtimeHint?.finalInstanceType) {
    return {
      fixedInstanceType: input.runtimeHint.finalInstanceType,
      preferredInstanceTypes: [] as string[],
      strictPreferredInstanceTypes: true,
    };
  }
  return {
    preferredInstanceTypes: [...resolvePreferredInstanceTypes(input.runtimeHint?.requestedCpu, input.runtimeHint?.requestedMemoryGiB)],
    strictPreferredInstanceTypes: false,
  };
}

export function resolveFinalHostImageIds(input: {
  hostProvisioningHints: Map<string, HostInstanceResolutionHint>;
  hostKeys: string[];
  preferredHostKey: string;
}): Record<string, string> | undefined {
  const resolved: Record<string, string> = {};
  for (const hostKey of input.hostKeys) {
    const imageId = input.hostProvisioningHints.get(hostKey)?.finalImageId;
    if (imageId) resolved[hostKey] = imageId;
  }
  if (!Object.keys(resolved).length) return undefined;
  const preferred = resolved[input.preferredHostKey];
  return preferred ? { [input.preferredHostKey]: preferred, ...resolved } : resolved;
}

export async function resolveAliyunWindowsDnsHostImages(input: {
  hosts: Array<{ key: string; dns?: unknown }>;
  hostImageIds: Record<string, string>;
  fallbackImageId: string;
  runtimeConfig: ResolvedProvisioningRuntimeConfig;
  skipImageOsCheck?: boolean;
}): Promise<Record<string, boolean> | undefined> {
  const hosts = input.hosts.filter((h) => h.dns);
  if (!hosts.length) return undefined;
  const uniqueImageIds = [...new Set(hosts.map((h) => input.hostImageIds[h.key] ?? input.fallbackImageId))];
  await runWithBoundedConcurrency(uniqueImageIds, 4, async (imageId) => {
    const payload = (await executeAliyunRpcRequest({
      service: 'ecs', accessKeyId: input.runtimeConfig.accessKeyId, accessKeySecret: input.runtimeConfig.accessKeySecret,
      regionId: input.runtimeConfig.defaultRegion, action: 'DescribeImages',
      parameters: { ImageId: imageId, PageSize: '100', PageNumber: '1' },
    })) as { TotalCount?: unknown; Images?: { Image?: Array<{ ImageId?: unknown; Status?: unknown; OSType?: unknown; Platform?: unknown }> } };
    const images = payload?.Images?.Image;
    if (payload?.TotalCount !== 1 || !Array.isArray(images) || images.length !== 1 || images[0]?.ImageId !== imageId || images[0]?.Status !== 'Available') {
      throw new Error(input.skipImageOsCheck ? 'Alibaba host DNS requires an available image' : 'Alibaba host DNS requires an available officially identified Windows image');
    }
    if (
      !input.skipImageOsCheck &&
      (images[0].OSType !== 'windows' || (images[0].Platform !== undefined && (typeof images[0].Platform !== 'string' || !/^(?:Microsoft\s+)?Windows\b/i.test(images[0].Platform))))
    ) {
      throw new Error('Alibaba host DNS requires an available officially identified Windows image');
    }
  });
  return Object.fromEntries(hosts.map((h) => [h.key, true]));
}

export async function resolveAvailableAliyunInstanceType(input: AvailableInstanceTypeResolverInput): Promise<string> {
  const payload = await executeAliyunRpcRequest({
    service: 'ecs', accessKeyId: input.accessKey, accessKeySecret: input.secretKey,
    regionId: input.regionId, action: 'DescribeAvailableResource',
    parameters: {
      ZoneId: input.zoneId, DestinationResource: 'InstanceType', ResourceType: 'instance',
      InstanceChargeType: 'PostPaid', IoOptimized: 'optimized', NetworkCategory: 'vpc',
      ...(input.systemDiskCategory ? { SystemDiskCategory: input.systemDiskCategory } : {}),
    },
  });
  const available = extractAvailableInstanceTypes(payload);
  const selected = input.preferredInstanceTypes.find((c) => available.includes(c)) ?? available[0];
  if (!selected) throw new Error(`No saleable ECS instance type found for zone ${input.zoneId} in region ${input.regionId}`);
  if (input.strictPreferredInstanceTypes && input.preferredInstanceTypes.length > 0 && !input.preferredInstanceTypes.includes(selected)) {
    throw new Error(`No saleable ECS instance type matched requested preferences for zone ${input.zoneId} in region ${input.regionId}`);
  }
  return selected;
}

export async function resolveAvailableAliyunImageId(input: AvailableImageIdResolverInput): Promise<string> {
  const payload = await executeAliyunRpcRequest({
    service: 'ecs', accessKeyId: input.accessKey, accessKeySecret: input.secretKey,
    regionId: input.regionId, action: 'DescribeImages',
    parameters: { ImageOwnerAlias: 'system', Status: 'Available', OSType: 'linux', Architecture: 'x86_64', PageSize: '100' },
  });
  const available = extractAvailableImageIds(payload);
  if (input.requestedImageId) {
    if (!available.includes(input.requestedImageId)) throw new Error(`Configured image ID is not available in region ${input.regionId}: ${input.requestedImageId}`);
    return input.requestedImageId;
  }
  const selected = input.preferredImageIds.find((c) => available.includes(c)) ?? available[0];
  if (!selected) throw new Error(`No saleable ECS system image found in region ${input.regionId}`);
  return selected;
}

type SupportedResourceEntry = {
  Status?: string;
  Value?: string;
};
type AvailableResourceEntry = {
  Type?: string;
  SupportedResources?: { SupportedResource?: SupportedResourceEntry | SupportedResourceEntry[] };
};
type AvailableZoneEntry = { AvailableResources?: { AvailableResource?: AvailableResourceEntry | AvailableResourceEntry[] } };

function extractAvailableInstanceTypes(payload: unknown): string[] {
  const zones = normalizeArrayValue((payload as { AvailableZones?: { AvailableZone?: AvailableZoneEntry | AvailableZoneEntry[] } })?.AvailableZones?.AvailableZone);
  return [...new Set(
    zones.flatMap((z) =>
      normalizeArrayValue(z.AvailableResources?.AvailableResource)
        .filter((r) => r.Type === 'InstanceType')
        .flatMap((r) => normalizeArrayValue(r.SupportedResources?.SupportedResource))
        .filter((r) => r.Status === 'Available' && typeof r.Value === 'string')
        .map((r) => r.Value!.trim())
        .filter(Boolean),
    ),
  )];
}

function extractAvailableImageIds(payload: unknown): string[] {
  const images = normalizeArrayValue((payload as { Images?: { Image?: { ImageId?: string; Status?: string } | Array<{ ImageId?: string; Status?: string }> } })?.Images?.Image);
  return images.filter((img) => img.Status === 'Available' && typeof img.ImageId === 'string').map((img) => img.ImageId!.trim()).filter(Boolean);
}

export async function resolveAliyunInstanceType(input: {
  env: OpenTofuProvisionerEnv;
  runtimeConfig: ResolvedProvisioningRuntimeConfig;
  availableInstanceTypeResolver: AvailableInstanceTypeResolver;
  preferredInstanceTypes?: readonly string[];
}): Promise<string> {
  const requested = readOptionalString(input.env.OPENTOFU_INSTANCE_TYPE ?? input.env.ALICLOUD_INSTANCE_TYPE);
  if (requested && requested.toLowerCase() !== 'auto') return requested;
  const systemDiskCategory = readOptionalString(input.env.OPENTOFU_SYSTEM_DISK_CATEGORY);
  return input.availableInstanceTypeResolver({
    accessKey: input.runtimeConfig.accessKeyId, secretKey: input.runtimeConfig.accessKeySecret,
    regionId: input.runtimeConfig.defaultRegion, zoneId: input.runtimeConfig.defaultZoneId,
    ...(systemDiskCategory ? { systemDiskCategory } : {}),
    preferredInstanceTypes: input.preferredInstanceTypes?.length ? [...input.preferredInstanceTypes] : readInstanceTypePreferences(input.env),
  });
}

async function resolveAliyunImageId(input: {
  env: OpenTofuProvisionerEnv;
  runtimeConfig: ResolvedProvisioningRuntimeConfig;
  availableImageIdResolver: AvailableImageIdResolver;
}): Promise<string> {
  const requested = readOptionalString(input.env.OPENTOFU_IMAGE_ID ?? input.env.ALICLOUD_IMAGE_ID);
  if (requested && requested.toLowerCase() !== 'auto') return requested;
  return input.availableImageIdResolver({
    accessKey: input.runtimeConfig.accessKeyId, secretKey: input.runtimeConfig.accessKeySecret,
    regionId: input.runtimeConfig.defaultRegion, preferredImageIds: readImageIdPreferences(input.env),
  });
}

function buildHostInstanceTypeRequests(input: {
  env: OpenTofuProvisionerEnv;
  plan: EnterpriseProvisionPlan;
  hostProvisioningHints: Map<string, HostInstanceResolutionHint>;
}) {
  const requested = readOptionalString(input.env.OPENTOFU_INSTANCE_TYPE ?? input.env.ALICLOUD_INSTANCE_TYPE);
  const defaultPreferences = readInstanceTypePreferences(input.env);
  const nicCountByHost = new Map(input.plan.hostNetworkInterfaces.map((item) => [item.hostKey, Math.max(1, item.interfaces.length)]));

  return input.plan.hostDefinitions.map((host) => {
    const hint = input.hostProvisioningHints.get(host.key);
    const networkInterfaceCount = nicCountByHost.get(host.key) ?? 1;
    const base = {
      hostKey: host.key,
      ...(typeof hint?.requestedCpu === 'number' ? { cpu: hint.requestedCpu } : {}),
      ...(typeof hint?.requestedMemoryGiB === 'number' ? { memoryGiB: hint.requestedMemoryGiB } : {}),
      networkInterfaceCount,
    };
    if (requested && requested.toLowerCase() !== 'auto') {
      return { ...base, preferredInstanceTypes: [requested], strictPreferredInstanceTypes: true };
    }
    const policy = resolveHostInstanceTypePolicy({ runtimeSelections: input.plan.runtimeSelections.instanceTypePolicies, runtimeHint: hint });
    const exactResources =
      !policy.fixedInstanceType && !policy.preferredInstanceTypes.length &&
      typeof hint?.requestedCpu === 'number' && Number.isSafeInteger(hint.requestedCpu) && hint.requestedCpu > 0 &&
      typeof hint?.requestedMemoryGiB === 'number' && Number.isSafeInteger(hint.requestedMemoryGiB) && hint.requestedMemoryGiB > 0;
    return {
      ...base,
      ...(exactResources ? { exactResources: true } : {}),
      ...(policy.strictPreferredInstanceTypes ? { strictPreferredInstanceTypes: true } : {}),
      preferredInstanceTypes: policy.fixedInstanceType
        ? [policy.fixedInstanceType]
        : policy.preferredInstanceTypes.length > 0 ? policy.preferredInstanceTypes : exactResources ? [] : [...defaultPreferences],
    };
  });
}

async function resolveHostInstanceTypes(input: {
  env: OpenTofuProvisionerEnv;
  plan: EnterpriseProvisionPlan;
  hostProvisioningHints: Map<string, HostInstanceResolutionHint>;
  runtimeConfig: ResolvedProvisioningRuntimeConfig;
  availableInstanceTypeResolver: AvailableInstanceTypeResolver;
}): Promise<Record<string, string>> {
  const requested = readOptionalString(input.env.OPENTOFU_INSTANCE_TYPE ?? input.env.ALICLOUD_INSTANCE_TYPE);
  if (requested && requested.toLowerCase() !== 'auto') {
    return Object.fromEntries(input.plan.hostDefinitions.map((h) => [h.key, requested]));
  }
  const systemDiskCategory = readOptionalString(input.env.OPENTOFU_SYSTEM_DISK_CATEGORY);
  const defaultPreferences = readInstanceTypePreferences(input.env);
  const cache = new Map<string, Promise<string>>();
  const resolved: Record<string, string> = {};

  for (const host of input.plan.hostDefinitions) {
    const policy = resolveHostInstanceTypePolicy({
      runtimeSelections: input.plan.runtimeSelections.instanceTypePolicies,
      runtimeHint: input.hostProvisioningHints.get(host.key),
    });
    if (policy.fixedInstanceType) {
      resolved[host.key] = policy.fixedInstanceType;
      continue;
    }
    const preferred = policy.preferredInstanceTypes.length > 0 ? policy.preferredInstanceTypes : defaultPreferences;
    const cacheKey = `${policy.strictPreferredInstanceTypes ? 'strict' : 'loose'}:${preferred.join(',')}`;
    let promise = cache.get(cacheKey);
    if (!promise) {
      promise = input.availableInstanceTypeResolver({
        accessKey: input.runtimeConfig.accessKeyId, secretKey: input.runtimeConfig.accessKeySecret,
        regionId: input.runtimeConfig.defaultRegion, zoneId: input.runtimeConfig.defaultZoneId,
        ...(systemDiskCategory ? { systemDiskCategory } : {}),
        preferredInstanceTypes: preferred,
        ...(policy.strictPreferredInstanceTypes ? { strictPreferredInstanceTypes: true } : {}),
      });
      cache.set(cacheKey, promise);
    }
    resolved[host.key] = await promise;
  }
  return resolved;
}

export async function buildAliyunRangeVariables(params: {
  input: RangeProvisionCreateInput | RangeProvisionDestroyInput;
  plan: EnterpriseProvisionPlan;
  runtimeConfig: ResolvedProvisioningRuntimeConfig;
  env: OpenTofuProvisionerEnv;
  enableZoneScheduling: boolean;
  renderer: AlibabaCloudOpenTofuRenderer;
  availableInstanceTypeResolver: AvailableInstanceTypeResolver;
  availableImageIdResolver: AvailableImageIdResolver;
  requireRuntimePasswords: boolean;
  priorState?: WorkspaceState;
  priorVariables?: Record<string, any>;
}) {
  const { input, plan, runtimeConfig, env, priorState, priorVariables } = params;
  const hostProvisioningHints = buildHostInstanceResolutionHints(input.compiledProvisionSpec, input.compiledSpec, input.topologyGraph);
  let zoneId = priorVariables?.zone_id ?? runtimeConfig.defaultZoneId;
  const requestedInstanceType = readOptionalString(env.OPENTOFU_INSTANCE_TYPE ?? env.ALICLOUD_INSTANCE_TYPE);
  const systemDiskCategory = readOptionalString(env.OPENTOFU_SYSTEM_DISK_CATEGORY);
  const deployedKeys = new Set(priorState?.instances.filter((r) => r.type === 'alicloud_instance').map((r) => resourceInstanceKey(r.address)) ?? []);
  const newPlan = { ...plan, hostDefinitions: plan.hostDefinitions.filter((h) => !deployedKeys.has(h.key)) };
  const hostRequests = buildHostInstanceTypeRequests({ env, plan: newPlan, hostProvisioningHints });

  const hostImageIds = resolveFinalHostImageIds({
    hostProvisioningHints, hostKeys: plan.hostDefinitions.map((h) => h.key), preferredHostKey: plan.entryHostKey,
  });
  for (const host of priorVariables?.hosts ?? []) {
    if (deployedKeys.has(host.key) && hostImageIds) hostImageIds[host.key] = host.image_id ?? priorVariables!.image_id;
  }
  const preResolvedImageId = hostImageIds?.[plan.entryHostKey] ?? Object.values(hostImageIds ?? {})[0] ?? priorVariables?.image_id ?? null;

  const schedulePromise = (async () => {
    const shouldZoneSchedule =
      hostRequests.length > 0 &&
      (hostRequests.some((h) => (h.networkInterfaceCount ?? 1) > 2 || h.exactResources) ||
        (params.enableZoneScheduling && (!requestedInstanceType || requestedInstanceType.toLowerCase() === 'auto')));
    if (shouldZoneSchedule) {
      const selection = await selectZoneAndHostInstanceTypes({
        regionId: runtimeConfig.defaultRegion, defaultZoneId: zoneId,
        ...(systemDiskCategory ? { systemDiskCategory } : {}),
        hostRequests, account: { accessKeyId: runtimeConfig.accessKeyId, accessKeySecret: runtimeConfig.accessKeySecret },
      });
      if (priorState && selection.selectedZoneId !== zoneId) {
        throw new Error('No compatible new-host instance type is available in the original deployed zone; existing hosts were preserved');
      }
      return { zoneId: selection.selectedZoneId, attemptedZones: selection.attemptedZones, hostInstanceTypes: selection.hostInstanceTypes };
    }
    return {
      zoneId,
      attemptedZones: [] as ProvisioningAttemptedZoneSummary[],
      hostInstanceTypes: await resolveHostInstanceTypes({
        env, plan: newPlan, hostProvisioningHints,
        runtimeConfig: { ...runtimeConfig, defaultZoneId: zoneId },
        availableInstanceTypeResolver: params.availableInstanceTypeResolver,
      }),
    };
  })();

  const resolveImageMetadata = async (resolvedImageId: string) => {
    const uniqueNewImageIds = params.requireRuntimePasswords
      ? [...new Set(newPlan.hostDefinitions.map((h) => hostImageIds?.[h.key] ?? resolvedImageId))]
      : [];
    const [windowsDnsImages, diskCapacities] = await Promise.all([
      params.requireRuntimePasswords
        ? resolveAliyunWindowsDnsHostImages({
            hosts: newPlan.hostDefinitions, hostImageIds: hostImageIds ?? {}, fallbackImageId: resolvedImageId,
            runtimeConfig, skipImageOsCheck: env.ALICLOUD_DNS_SKIP_IMAGE_OS_CHECK === 'true',
          })
        : Promise.resolve(undefined),
      params.requireRuntimePasswords
        ? runWithBoundedConcurrency(uniqueNewImageIds, 4, async (id) => [id, (await readAliyunImageSystemDisk(runtimeConfig, id)).minimumSystemDiskSize] as const)
        : Promise.resolve([] as Array<readonly [string, number]>),
    ]);
    return { imageId: resolvedImageId, windowsDnsImages, capacities: new Map<string, number>(diskCapacities) };
  };

  let scheduleResult: Awaited<typeof schedulePromise>;
  let imageMetadata: Awaited<ReturnType<typeof resolveImageMetadata>>;
  if (preResolvedImageId) {
    const [scheduleOutcome, imageOutcome] = await Promise.allSettled([schedulePromise, resolveImageMetadata(preResolvedImageId)]);
    if (scheduleOutcome.status === 'rejected') throw scheduleOutcome.reason;
    if (imageOutcome.status === 'rejected') throw imageOutcome.reason;
    scheduleResult = scheduleOutcome.value;
    imageMetadata = imageOutcome.value;
  } else {
    scheduleResult = await schedulePromise;
    imageMetadata = await resolveImageMetadata(await resolveAliyunImageId({ env, runtimeConfig, availableImageIdResolver: params.availableImageIdResolver }));
  }

  zoneId = scheduleResult.zoneId;
  const hostInstanceTypes = scheduleResult.hostInstanceTypes;
  for (const host of priorVariables?.hosts ?? []) {
    if (deployedKeys.has(host.key)) hostInstanceTypes[host.key] = host.instance_type ?? priorVariables!.instance_type;
  }

  const instanceType =
    hostInstanceTypes[plan.entryHostKey] ?? hostInstanceTypes[plan.hostDefinitions[0]?.key ?? ''] ?? priorVariables?.instance_type ??
    (await resolveAliyunInstanceType({ env, runtimeConfig: { ...runtimeConfig, defaultZoneId: zoneId }, availableInstanceTypeResolver: params.availableInstanceTypeResolver }));
  const imageId = imageMetadata.imageId;
  const hostWindows = params.requireRuntimePasswords
    ? { ...Object.fromEntries(plan.hostDefinitions.filter((h) => deployedKeys.has(h.key) && h.dns).map((h) => [h.key, true])), ...imageMetadata.windowsDnsImages }
    : undefined;
  const hostPasswords = Object.fromEntries(
    plan.hostDefinitions.map((h) => [h.key, params.requireRuntimePasswords ? requireRuntimePassword(input.runtimeCredentials, h.key) : DESTROY_PLACEHOLDER_PASSWORD]),
  );
  const passwordHostKey = plan.hostDefinitions.some((h) => h.key === plan.entryHostKey) ? plan.entryHostKey : plan.hostDefinitions[0]?.key;
  const instancePassword = params.requireRuntimePasswords && passwordHostKey ? requireRuntimePassword(input.runtimeCredentials, passwordHostKey) : DESTROY_PLACEHOLDER_PASSWORD;

  const hostSystemDiskSizes: Record<string, number> = {};
  if (params.requireRuntimePasswords) {
    const defaultSize = Number(env.OPENTOFU_SYSTEM_DISK_SIZE ?? 40);
    for (const host of newPlan.hostDefinitions) {
      const cap = imageMetadata.capacities.get(hostImageIds?.[host.key] ?? imageId)!;
      if (cap > defaultSize) hostSystemDiskSizes[host.key] = cap;
    }
  }
  for (const host of plan.hostDefinitions.filter((h) => deployedKeys.has(h.key))) {
    const size = priorVariables?.hosts.find((old: any) => old.key === host.key)?.system_disk_size ?? priorVariables?.system_disk_size;
    if (size !== undefined) hostSystemDiskSizes[host.key] = size;
  }

  return params.renderer.render({
    plan, rangeInstanceId: input.rangeInstanceId, zoneId, attemptedZones: scheduleResult.attemptedZones,
    instanceType, hostInstanceTypes, imageId, hostImageIds,
    ...(Object.keys(hostSystemDiskSizes).length ? { hostSystemDiskSizes } : {}),
    ...(hostWindows ? { hostWindows } : {}),
    hostPasswords, instancePassword,
    tags: { range_instance_id: input.rangeInstanceId, ...(input.billingTags ?? {}) },
    allowedIngressCidr: env.OPENTOFU_ALLOWED_INGRESS_CIDR ?? '0.0.0.0/0',
    ...(env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT ? { internetMaxBandwidthOut: Number(env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT) } : {}),
    ...(systemDiskCategory ? { systemDiskCategory } : {}),
    ...(env.OPENTOFU_SYSTEM_DISK_SIZE ? { systemDiskSize: Number(env.OPENTOFU_SYSTEM_DISK_SIZE) } : {}),
  });
}

export async function buildSingleInstanceWorkspaceFiles(params: {
  env: OpenTofuProvisionerEnv;
  resolveRuntimeConfig: (config?: ResolvedProvisioningRuntimeConfig) => ResolvedProvisioningRuntimeConfig;
  availableInstanceTypeResolver: AvailableInstanceTypeResolver;
  moduleSource: string;
  rangeInstanceId: string;
  runtimeConfig?: ResolvedProvisioningRuntimeConfig;
  runtimeCredentials?: RangeRuntimeCredentials;
  requireRuntimePasswords?: boolean;
  singleInstanceConfig: SingleInstanceConfig;
  singleNetworkProfile: SingleInstanceNetworkProfileRecord;
  billingTags?: Record<string, string>;
}) {
  const assignedVswitchId = params.singleInstanceConfig.assignedVswitchId?.trim() || params.singleNetworkProfile.vswitchIds[0];
  const assignedVswitchIndex = params.singleNetworkProfile.vswitchIds.indexOf(assignedVswitchId);
  if (assignedVswitchIndex < 0) throw new Error(`Assigned single-instance vSwitch not found in persisted profile: ${assignedVswitchId}`);

  const instancePassword = params.requireRuntimePasswords === false
    ? DESTROY_PLACEHOLDER_PASSWORD
    : requireRuntimePassword(params.runtimeCredentials, params.singleInstanceConfig.hostKey);
  const requested = readOptionalString(params.env.OPENTOFU_INSTANCE_TYPE ?? params.env.ALICLOUD_INSTANCE_TYPE);
  const singleRuntimeConfig = params.resolveRuntimeConfig(
    params.runtimeConfig ?? {
      accessKeyId: params.env.ALICLOUD_ACCESS_KEY ?? '', accessKeySecret: params.env.ALICLOUD_SECRET_KEY ?? '',
      defaultRegion: params.singleNetworkProfile.regionId, defaultZoneId: params.singleNetworkProfile.zoneId,
    },
  );
  const instanceType = requested && requested.toLowerCase() !== 'auto'
    ? requested
    : await resolveAliyunInstanceType({
        env: params.env, runtimeConfig: singleRuntimeConfig,
        availableInstanceTypeResolver: params.availableInstanceTypeResolver,
        preferredInstanceTypes: resolvePreferredInstanceTypes(params.singleInstanceConfig.cpu, params.singleInstanceConfig.memory),
      });
  const systemDiskCategory = readOptionalString(params.env.OPENTOFU_SYSTEM_DISK_CATEGORY);

  return {
    ...buildSingleInstanceRootWrapperFiles(params.moduleSource),
    'terraform.tfvars.json': JSON.stringify({
      resource_name_prefix: params.rangeInstanceId,
      instance_name: buildSingleInstanceName(params.singleInstanceConfig),
      host_name: params.singleInstanceConfig.hostName, host_key: params.singleInstanceConfig.hostKey,
      zone_id: params.singleNetworkProfile.zoneId, vpc_cidr: params.singleNetworkProfile.vpcCidr,
      vswitch_cidr: params.singleNetworkProfile.vswitchCidrs[assignedVswitchIndex],
      existing_vpc_id: params.singleNetworkProfile.vpcId, existing_vswitch_id: assignedVswitchId,
      existing_security_group_id: params.singleNetworkProfile.securityGroupId,
      image_id: params.singleInstanceConfig.imageId, instance_type: instanceType, instance_password: instancePassword,
      ...(params.env.OPENTOFU_ALLOWED_INGRESS_CIDR ? { allowed_ingress_cidr: params.env.OPENTOFU_ALLOWED_INGRESS_CIDR } : {}),
      ...(params.env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT ? { internet_max_bandwidth_out: Number(params.env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT) } : {}),
      ...(systemDiskCategory ? { system_disk_category: systemDiskCategory } : {}),
      system_disk_size: params.singleInstanceConfig.systemDiskSize,
      tags: {
        instance_mode: 'single', host_key: params.singleInstanceConfig.hostKey,
        base_name: params.singleInstanceConfig.baseName, ...(params.billingTags ?? {}),
      },
    }),
  };
}
