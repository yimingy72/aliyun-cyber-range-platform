import {
  OPENSTACK_TEMPLATE_MODULE_PATH,
  type ImageMappingFile,
  type VmImageMappingEntry,
} from './types';

export type TemplateJsonPayload = {
  topologyGraph: unknown;
  topologySpec: unknown;
  scenarioTemplateSpec: unknown;
  compiledProvisionSpec: unknown;
  compiledSpec: unknown;
};

export type TemplateScanResult = {
  vmImageIds: Set<string>;
  containerImageRefs: Set<string>;
  instanceTypes: Set<string>;
};

export type ResolvedVmImageTarget = {
  oldImageId: string;
  imageId: string;
  platformImageAssetId?: string;
  displayName?: string;
  osType?: string;
};

export type TemplateRewriteContext = {
  imageMapping: ImageMappingFile;
  targetRegionId: string;
  targetZoneId: string;
  resolveVmImageTarget: (oldImageId: string, oldAssetId?: string) => ResolvedVmImageTarget | null;
  resolveContainerImageTarget: (oldRef: string) => string | null;
  onUnmappedVmImage?: (oldImageId: string) => void;
  onUnmappedContainerImage?: (oldRef: string) => void;
  onWarning?: (message: string) => void;
};

export type TemplateRewriteResult = TemplateJsonPayload & {
  modulePathOrRef: string;
  cloudProvider: 'openstack';
  remappedVmImageCount: number;
  remappedContainerImageCount: number;
  clearedInstanceTypes: string[];
  mappedFlavors: Array<{ from: string; to: string }>;
};

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function isCloudSpecificInstanceType(instanceType: string): boolean {
  const normalized = instanceType.trim();
  // Alibaba Cloud ecs.* families (e.g. ecs.g7.large, ecs.c6.xlarge, ecs.t6-c1m2.large)
  if (/^ecs\./i.test(normalized)) return true;
  // Tencent Cloud CVM families (e.g. S5.MEDIUM4, SA2.LARGE8, C3.2XLARGE16)
  if (/^(?:S\d|SA\d|SN\d|C\d|M\d|GN\d|IT\d|D\d)[A-Z0-9]*\.[A-Z0-9]+$/i.test(normalized)) return true;
  return false;
}

function addIfString(target: Set<string>, value: unknown) {
  const text = nonEmptyString(value);
  if (text) target.add(text);
}

export function scanTemplatePayloadReferences(payload: TemplateJsonPayload): TemplateScanResult {
  const vmImageIds = new Set<string>();
  const containerImageRefs = new Set<string>();
  const instanceTypes = new Set<string>();

  // 1. topologyGraph
  if (isRecord(payload.topologyGraph) && Array.isArray(payload.topologyGraph.nodes)) {
    for (const rawNode of payload.topologyGraph.nodes) {
      if (!isRecord(rawNode)) continue;
      const data = isRecord(rawNode.data) ? rawNode.data : rawNode;
      const kind = nonEmptyString(rawNode.kind) ?? nonEmptyString(data.kind);
      if (kind === 'ecs') {
        const primaryImageId = nonEmptyString(data.imageId);
        addIfString(vmImageIds, primaryImageId);
        // P1-3: Also scan ECS node.image when it holds an image ID (or differs from display name and lacks imageId)
        const nodeImage = nonEmptyString(data.image);
        if (nodeImage && (!primaryImageId || nodeImage === primaryImageId || /^(?:m-|img-|ami-|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(nodeImage))) {
          addIfString(vmImageIds, nodeImage);
        }
        if (isRecord(data.imageStrategy)) {
          addIfString(vmImageIds, data.imageStrategy.imageId);
          if (Array.isArray(data.imageStrategy.preferredImageIds)) {
            for (const preferred of data.imageStrategy.preferredImageIds) addIfString(vmImageIds, preferred);
          }
        }
        addIfString(instanceTypes, data.instanceType);
        if (isRecord(data.instanceTypeStrategy)) {
          addIfString(instanceTypes, data.instanceTypeStrategy.instanceType);
          if (Array.isArray(data.instanceTypeStrategy.preferredInstanceTypes)) {
            for (const preferred of data.instanceTypeStrategy.preferredInstanceTypes) addIfString(instanceTypes, preferred);
          }
        }
      } else if (kind === 'container') {
        addIfString(containerImageRefs, data.image);
      }
    }
  }

  // 2. topologySpec
  if (isRecord(payload.topologySpec)) {
    if (Array.isArray(payload.topologySpec.hosts)) {
      for (const host of payload.topologySpec.hosts) {
        if (!isRecord(host)) continue;
        addIfString(vmImageIds, host.imageId);
        addIfString(instanceTypes, host.instanceType);
      }
    }
    if (Array.isArray(payload.topologySpec.containers)) {
      for (const container of payload.topologySpec.containers) {
        if (!isRecord(container)) continue;
        addIfString(containerImageRefs, container.image);
      }
    }
  }

  // 3. scenarioTemplateSpec
  if (isRecord(payload.scenarioTemplateSpec)) {
    if (Array.isArray(payload.scenarioTemplateSpec.hosts)) {
      for (const host of payload.scenarioTemplateSpec.hosts) {
        if (!isRecord(host)) continue;
        addIfString(vmImageIds, host.imageId);
      }
    }
    if (Array.isArray(payload.scenarioTemplateSpec.containers)) {
      for (const container of payload.scenarioTemplateSpec.containers) {
        if (!isRecord(container)) continue;
        addIfString(containerImageRefs, container.image);
      }
    }
    if (isRecord(payload.scenarioTemplateSpec.runtimePreferences)) {
      const prefs = payload.scenarioTemplateSpec.runtimePreferences;
      if (Array.isArray(prefs.imagePolicies)) {
        for (const policy of prefs.imagePolicies) {
          if (!isRecord(policy)) continue;
          addIfString(vmImageIds, policy.imageId);
          if (Array.isArray(policy.preferredImageIds)) {
            for (const preferred of policy.preferredImageIds) addIfString(vmImageIds, preferred);
          }
        }
      }
      if (Array.isArray(prefs.instanceTypePolicies)) {
        for (const policy of prefs.instanceTypePolicies) {
          if (!isRecord(policy)) continue;
          addIfString(instanceTypes, policy.instanceType);
          if (Array.isArray(policy.preferredInstanceTypes)) {
            for (const preferred of policy.preferredInstanceTypes) addIfString(instanceTypes, preferred);
          }
        }
      }
    }
  }

  // 4. compiledProvisionSpec
  if (isRecord(payload.compiledProvisionSpec)) {
    if (Array.isArray(payload.compiledProvisionSpec.hosts)) {
      for (const host of payload.compiledProvisionSpec.hosts) {
        if (!isRecord(host)) continue;
        addIfString(vmImageIds, host.imageId);
      }
    }
    if (Array.isArray(payload.compiledProvisionSpec.containers)) {
      for (const container of payload.compiledProvisionSpec.containers) {
        if (!isRecord(container)) continue;
        addIfString(containerImageRefs, container.image);
      }
    }
    if (isRecord(payload.compiledProvisionSpec.runtimeSelections)) {
      const selections = payload.compiledProvisionSpec.runtimeSelections;
      if (isRecord(selections.imagePolicies)) {
        for (const policy of Object.values(selections.imagePolicies)) {
          if (!isRecord(policy)) continue;
          addIfString(vmImageIds, policy.imageId);
          if (Array.isArray(policy.preferredImageIds)) {
            for (const preferred of policy.preferredImageIds) addIfString(vmImageIds, preferred);
          }
        }
      }
      if (isRecord(selections.instanceTypePolicies)) {
        for (const policy of Object.values(selections.instanceTypePolicies)) {
          if (!isRecord(policy)) continue;
          addIfString(instanceTypes, policy.instanceType);
          if (Array.isArray(policy.preferredInstanceTypes)) {
            for (const preferred of policy.preferredInstanceTypes) addIfString(instanceTypes, preferred);
          }
        }
      }
    }
  }

  // 5. compiledSpec
  if (isRecord(payload.compiledSpec) && Array.isArray(payload.compiledSpec.resources)) {
    for (const resource of payload.compiledSpec.resources) {
      if (!isRecord(resource) || !isRecord(resource.config)) continue;
      if (resource.type === 'host') {
        const cfg = resource.config;
        const primaryImageId = nonEmptyString(cfg.imageId);
        addIfString(vmImageIds, primaryImageId);
        const cfgImage = nonEmptyString(cfg.image);
        if (cfgImage && (!primaryImageId || cfgImage === primaryImageId || /^(?:m-|img-|ami-|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(cfgImage))) {
          addIfString(vmImageIds, cfgImage);
        }
        if (isRecord(cfg.imageStrategy)) {
          addIfString(vmImageIds, cfg.imageStrategy.imageId);
          if (Array.isArray(cfg.imageStrategy.preferredImageIds)) {
            for (const preferred of cfg.imageStrategy.preferredImageIds) addIfString(vmImageIds, preferred);
          }
        }
        addIfString(instanceTypes, cfg.instanceType);
        if (isRecord(cfg.instanceTypeStrategy)) {
          addIfString(instanceTypes, cfg.instanceTypeStrategy.instanceType);
          if (Array.isArray(cfg.instanceTypeStrategy.preferredInstanceTypes)) {
            for (const preferred of cfg.instanceTypeStrategy.preferredInstanceTypes) addIfString(instanceTypes, preferred);
          }
        }
      } else if (resource.type === 'container') {
        addIfString(containerImageRefs, resource.config.image);
      }
    }
  }

  return { vmImageIds, containerImageRefs, instanceTypes };
}

function rewriteVmImageFields(
  target: Record<string, any>,
  ctx: TemplateRewriteContext,
  stats: { vmRemapped: number },
  options: { includeNameFields?: boolean } = {},
) {
  const oldImageId = nonEmptyString(target.imageId);
  const oldAssetId = nonEmptyString(target.platformImageAssetId) ?? undefined;
  const oldNodeImage = nonEmptyString(target.image);
  let resolvedPrimary: ResolvedVmImageTarget | null = null;

  if (oldImageId) {
    const mapped = ctx.resolveVmImageTarget(oldImageId, oldAssetId);
    if (mapped) {
      resolvedPrimary = mapped;
      target.imageId = mapped.imageId;
      if (mapped.platformImageAssetId) {
        target.platformImageAssetId = mapped.platformImageAssetId;
      } else if ('platformImageAssetId' in target) {
        delete target.platformImageAssetId;
      }
      if (options.includeNameFields && mapped.displayName) {
        if ('imageName' in target) target.imageName = mapped.displayName;
        if (typeof target.image === 'string' && target.image === oldImageId) {
          target.image = mapped.imageId;
        }
      }
      stats.vmRemapped += 1;
    } else {
      // P1-3: Never leak stale source-workspace platformImageAssetId even in non-strict mode
      if ('platformImageAssetId' in target) delete target.platformImageAssetId;
      ctx.onUnmappedVmImage?.(oldImageId);
    }
  } else if (oldAssetId) {
    // Clear stale source-workspace assetId if no imageId matched
    const mapped = ctx.resolveVmImageTarget('', oldAssetId);
    if (mapped?.platformImageAssetId) {
      target.platformImageAssetId = mapped.platformImageAssetId;
    } else {
      delete target.platformImageAssetId;
    }
  }

  // P1-3: Also rewrite ECS node `image` field if it holds a mapped image ID (even when imageId was omitted or distinct)
  if (oldNodeImage && (!resolvedPrimary || oldNodeImage !== oldImageId)) {
    const mappedNodeImage = ctx.resolveVmImageTarget(oldNodeImage, oldAssetId);
    if (mappedNodeImage) {
      target.image = mappedNodeImage.imageId;
      stats.vmRemapped += 1;
    } else if (!oldImageId && /^(?:m-|img-|ami-|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(oldNodeImage)) {
      ctx.onUnmappedVmImage?.(oldNodeImage);
    }
  }

  if (isRecord(target.imageStrategy)) {
    const stratImageId = nonEmptyString(target.imageStrategy.imageId);
    if (stratImageId) {
      const mapped = ctx.resolveVmImageTarget(stratImageId, oldAssetId);
      if (mapped) {
        target.imageStrategy.imageId = mapped.imageId;
        stats.vmRemapped += 1;
      } else {
        ctx.onUnmappedVmImage?.(stratImageId);
      }
    }
    if (Array.isArray(target.imageStrategy.preferredImageIds)) {
      target.imageStrategy.preferredImageIds = target.imageStrategy.preferredImageIds.map((item: unknown) => {
        const id = nonEmptyString(item);
        if (!id) return item;
        const mapped = ctx.resolveVmImageTarget(id);
        if (mapped) {
          stats.vmRemapped += 1;
          return mapped.imageId;
        }
        ctx.onUnmappedVmImage?.(id);
        return id;
      });
    }
  }

  if (Array.isArray(target.preferredImageIds)) {
    target.preferredImageIds = target.preferredImageIds.map((item: unknown) => {
      const id = nonEmptyString(item);
      if (!id) return item;
      const mapped = ctx.resolveVmImageTarget(id);
      if (mapped) {
        stats.vmRemapped += 1;
        return mapped.imageId;
      }
      ctx.onUnmappedVmImage?.(id);
      return id;
    });
  }
}

function rewriteContainerImageField(
  target: Record<string, any>,
  ctx: TemplateRewriteContext,
  stats: { containerRemapped: number },
) {
  const oldRef = nonEmptyString(target.image);
  if (!oldRef) return;
  const mapped = ctx.resolveContainerImageTarget(oldRef);
  if (mapped) {
    target.image = mapped;
    stats.containerRemapped += 1;
  } else {
    ctx.onUnmappedContainerImage?.(oldRef);
  }
}

function rewriteInstanceTypeAndStrategy(
  target: Record<string, any>,
  flavorMapping: Record<string, string>,
  clearedSet: Set<string>,
  mappedFlavors: Map<string, string>,
) {
  const currentType = nonEmptyString(target.instanceType);
  if (currentType) {
    if (flavorMapping[currentType]) {
      const mapped = flavorMapping[currentType]!;
      target.instanceType = mapped;
      mappedFlavors.set(currentType, mapped);
    } else if (isCloudSpecificInstanceType(currentType)) {
      delete target.instanceType;
      clearedSet.add(currentType);
    }
  }

  if (isRecord(target.instanceTypeStrategy)) {
    const strategy = target.instanceTypeStrategy;
    const stratType = nonEmptyString(strategy.instanceType);
    const preferred = Array.isArray(strategy.preferredInstanceTypes)
      ? strategy.preferredInstanceTypes.map(nonEmptyString).filter((v): v is string => Boolean(v))
      : [];

    if (stratType && flavorMapping[stratType]) {
      const mapped = flavorMapping[stratType]!;
      strategy.instanceType = mapped;
      mappedFlavors.set(stratType, mapped);
      // P1-3: Clean/remap stale preferredInstanceTypes on the same strategy object
      if (Array.isArray(strategy.preferredInstanceTypes)) {
        const cleanedPreferred = preferred
          .map((item) => {
            if (flavorMapping[item]) {
              mappedFlavors.set(item, flavorMapping[item]!);
              return flavorMapping[item]!;
            }
            if (isCloudSpecificInstanceType(item)) {
              clearedSet.add(item);
              return null;
            }
            return item;
          })
          .filter((item): item is string => Boolean(item));
        if (cleanedPreferred.length > 0) {
          strategy.preferredInstanceTypes = cleanedPreferred;
        } else {
          delete strategy.preferredInstanceTypes;
        }
      }
    } else if (
      (stratType && isCloudSpecificInstanceType(stratType)) ||
      strategy.mode === 'prefer-family' ||
      preferred.some((item) => isCloudSpecificInstanceType(item) && !flavorMapping[item])
    ) {
      if (stratType && isCloudSpecificInstanceType(stratType)) clearedSet.add(stratType);
      for (const item of preferred) {
        if (isCloudSpecificInstanceType(item) && !flavorMapping[item]) clearedSet.add(item);
      }
      target.instanceTypeStrategy = { mode: 'auto' };
    } else if (preferred.length > 0 && preferred.some((item) => Boolean(flavorMapping[item]))) {
      strategy.preferredInstanceTypes = preferred.map((item) => {
        if (flavorMapping[item]) {
          mappedFlavors.set(item, flavorMapping[item]!);
          return flavorMapping[item]!;
        }
        return item;
      });
    }
  }
}

function rewriteInstanceTypePolicy(
  policy: Record<string, any>,
  flavorMapping: Record<string, string>,
  clearedSet: Set<string>,
  mappedFlavors: Map<string, string>,
) {
  const currentType = nonEmptyString(policy.instanceType);
  const preferred = Array.isArray(policy.preferredInstanceTypes)
    ? policy.preferredInstanceTypes.map(nonEmptyString).filter((v): v is string => Boolean(v))
    : [];

  if (currentType && flavorMapping[currentType]) {
    const mapped = flavorMapping[currentType]!;
    policy.instanceType = mapped;
    mappedFlavors.set(currentType, mapped);
    // P1-3: Clean/remap stale preferredInstanceTypes on the same policy object
    if (Array.isArray(policy.preferredInstanceTypes)) {
      const cleanedPreferred = preferred
        .map((item) => {
          if (flavorMapping[item]) {
            mappedFlavors.set(item, flavorMapping[item]!);
            return flavorMapping[item]!;
          }
          if (isCloudSpecificInstanceType(item)) {
            clearedSet.add(item);
            return null;
          }
          return item;
        })
        .filter((item): item is string => Boolean(item));
      if (cleanedPreferred.length > 0) {
        policy.preferredInstanceTypes = cleanedPreferred;
      } else {
        delete policy.preferredInstanceTypes;
      }
    }
    return;
  }

  if (
    (currentType && isCloudSpecificInstanceType(currentType)) ||
    policy.mode === 'prefer-family' ||
    preferred.some((item) => isCloudSpecificInstanceType(item) && !flavorMapping[item])
  ) {
    if (currentType && isCloudSpecificInstanceType(currentType)) clearedSet.add(currentType);
    for (const item of preferred) {
      if (isCloudSpecificInstanceType(item) && !flavorMapping[item]) clearedSet.add(item);
    }
    policy.mode = 'auto';
    delete policy.instanceType;
    delete policy.preferredInstanceTypes;
    return;
  }

  if (preferred.length > 0 && preferred.some((item) => Boolean(flavorMapping[item]))) {
    policy.preferredInstanceTypes = preferred.map((item) => {
      if (flavorMapping[item]) {
        mappedFlavors.set(item, flavorMapping[item]!);
        return flavorMapping[item]!;
      }
      return item;
    });
  }
}

export function rewriteTemplatePayloadForOpenStack(
  payload: TemplateJsonPayload,
  ctx: TemplateRewriteContext,
): TemplateRewriteResult {
  const cloned: TemplateJsonPayload = structuredClone(payload);
  const flavorMapping = ctx.imageMapping.flavorMapping ?? {};
  const stats = { vmRemapped: 0, containerRemapped: 0 };
  const clearedSet = new Set<string>();
  const mappedFlavors = new Map<string, string>();

  // 1. topologyGraph
  if (isRecord(cloned.topologyGraph) && Array.isArray(cloned.topologyGraph.nodes)) {
    for (const rawNode of cloned.topologyGraph.nodes) {
      if (!isRecord(rawNode)) continue;
      const target = isRecord(rawNode.data) ? rawNode.data : rawNode;
      const kind = nonEmptyString(rawNode.kind) ?? nonEmptyString(target.kind);
      if (kind === 'ecs') {
        rewriteVmImageFields(target, ctx, stats, { includeNameFields: true });
        rewriteInstanceTypeAndStrategy(target, flavorMapping, clearedSet, mappedFlavors);
      } else if (kind === 'container') {
        rewriteContainerImageField(target, ctx, stats);
      }
    }
  }

  // 2. topologySpec
  if (isRecord(cloned.topologySpec)) {
    if (Array.isArray(cloned.topologySpec.hosts)) {
      for (const host of cloned.topologySpec.hosts) {
        if (!isRecord(host)) continue;
        rewriteVmImageFields(host, ctx, stats, { includeNameFields: true });
        rewriteInstanceTypeAndStrategy(host, flavorMapping, clearedSet, mappedFlavors);
      }
    }
    if (Array.isArray(cloned.topologySpec.containers)) {
      for (const container of cloned.topologySpec.containers) {
        if (!isRecord(container)) continue;
        rewriteContainerImageField(container, ctx, stats);
      }
    }
  }

  // 3. scenarioTemplateSpec
  if (isRecord(cloned.scenarioTemplateSpec)) {
    if (isRecord(cloned.scenarioTemplateSpec.metadata)) {
      cloned.scenarioTemplateSpec.metadata.cloudProvider = 'openstack';
    }
    if (isRecord(cloned.scenarioTemplateSpec.topology)) {
      if (ctx.targetRegionId) {
        cloned.scenarioTemplateSpec.topology.defaultRegion = ctx.targetRegionId;
      }
      if (ctx.targetZoneId) {
        cloned.scenarioTemplateSpec.topology.defaultZoneId = ctx.targetZoneId;
      }
    }
    if (Array.isArray(cloned.scenarioTemplateSpec.hosts)) {
      for (const host of cloned.scenarioTemplateSpec.hosts) {
        if (!isRecord(host)) continue;
        rewriteVmImageFields(host, ctx, stats, { includeNameFields: true });
      }
    }
    if (Array.isArray(cloned.scenarioTemplateSpec.containers)) {
      for (const container of cloned.scenarioTemplateSpec.containers) {
        if (!isRecord(container)) continue;
        rewriteContainerImageField(container, ctx, stats);
      }
    }
    if (isRecord(cloned.scenarioTemplateSpec.runtimePreferences)) {
      const prefs = cloned.scenarioTemplateSpec.runtimePreferences;
      if (Array.isArray(prefs.imagePolicies)) {
        for (const policy of prefs.imagePolicies) {
          if (!isRecord(policy)) continue;
          rewriteVmImageFields(policy, ctx, stats);
        }
      }
      if (Array.isArray(prefs.instanceTypePolicies)) {
        for (const policy of prefs.instanceTypePolicies) {
          if (!isRecord(policy)) continue;
          rewriteInstanceTypePolicy(policy, flavorMapping, clearedSet, mappedFlavors);
        }
      }
    }
  }

  // 4. compiledProvisionSpec
  if (isRecord(cloned.compiledProvisionSpec)) {
    if (isRecord(cloned.compiledProvisionSpec.identity)) {
      cloned.compiledProvisionSpec.identity.cloudProvider = 'openstack';
    }
    if (Array.isArray(cloned.compiledProvisionSpec.hosts)) {
      for (const host of cloned.compiledProvisionSpec.hosts) {
        if (!isRecord(host)) continue;
        rewriteVmImageFields(host, ctx, stats);
      }
    }
    if (Array.isArray(cloned.compiledProvisionSpec.containers)) {
      for (const container of cloned.compiledProvisionSpec.containers) {
        if (!isRecord(container)) continue;
        rewriteContainerImageField(container, ctx, stats);
      }
    }
    if (isRecord(cloned.compiledProvisionSpec.runtimeSelections)) {
      const selections = cloned.compiledProvisionSpec.runtimeSelections;
      if (isRecord(selections.imagePolicies)) {
        for (const policy of Object.values(selections.imagePolicies)) {
          if (!isRecord(policy)) continue;
          rewriteVmImageFields(policy, ctx, stats);
        }
      }
      if (isRecord(selections.instanceTypePolicies)) {
        for (const policy of Object.values(selections.instanceTypePolicies)) {
          if (!isRecord(policy)) continue;
          rewriteInstanceTypePolicy(policy, flavorMapping, clearedSet, mappedFlavors);
        }
      }
    }
  }

  // 5. compiledSpec
  if (isRecord(cloned.compiledSpec) && Array.isArray(cloned.compiledSpec.resources)) {
    for (const resource of cloned.compiledSpec.resources) {
      if (!isRecord(resource)) continue;
      if ('provider' in resource) {
        resource.provider = 'openstack';
      }
      if (!isRecord(resource.config)) continue;
      if (resource.type === 'host') {
        rewriteVmImageFields(resource.config, ctx, stats, { includeNameFields: true });
        rewriteInstanceTypeAndStrategy(resource.config, flavorMapping, clearedSet, mappedFlavors);
      } else if (resource.type === 'container') {
        rewriteContainerImageField(resource.config, ctx, stats);
      }
    }
  }

  return {
    ...cloned,
    cloudProvider: 'openstack',
    modulePathOrRef: OPENSTACK_TEMPLATE_MODULE_PATH,
    remappedVmImageCount: stats.vmRemapped,
    remappedContainerImageCount: stats.containerRemapped,
    clearedInstanceTypes: [...clearedSet].sort(),
    mappedFlavors: [...mappedFlavors.entries()].map(([from, to]) => ({ from, to })),
  };
}

export function extractTemplateHostNodes(topologyGraph: unknown): Array<{
  key: string;
  name: string;
  imageId: string | null;
  platformImageAssetId: string | null;
}> {
  if (!isRecord(topologyGraph) || !Array.isArray(topologyGraph.nodes)) return [];
  const hosts: Array<{
    key: string;
    name: string;
    imageId: string | null;
    platformImageAssetId: string | null;
  }> = [];
  for (const rawNode of topologyGraph.nodes) {
    if (!isRecord(rawNode)) continue;
    const data = isRecord(rawNode.data) ? rawNode.data : rawNode;
    const kind = nonEmptyString(rawNode.kind) ?? nonEmptyString(data.kind);
    if (kind !== 'ecs') continue;
    const key = nonEmptyString(rawNode.id) ?? nonEmptyString(data.id);
    const name = nonEmptyString(rawNode.label) ?? nonEmptyString(data.label) ?? key;
    if (!key || !name) continue;
    hosts.push({
      key,
      name,
      imageId: nonEmptyString(data.imageId),
      platformImageAssetId: nonEmptyString(data.platformImageAssetId),
    });
  }
  return hosts;
}

export function parseContainerImageReference(
  imageRef: string,
  options?: { defaultRegistryUrl?: string },
): {
  registryUrl: string;
  repository: string;
  tag: string;
  normalizedRef: string;
} {
  const raw = imageRef.trim();
  const explicitSchemeMatch = /^(https?):\/\//i.exec(raw);
  const stripped = raw.replace(/^https?:\/\//i, '');
  const slashIndex = stripped.indexOf('/');
  const hostCandidate = slashIndex > 0 ? stripped.slice(0, slashIndex) : '';
  const hasExplicitRegistry =
    hostCandidate.includes('.') || hostCandidate.includes(':') || hostCandidate === 'localhost';
  const configuredDefault =
    options?.defaultRegistryUrl?.trim() ||
    process.env.OPENSTACK_REGISTRY_URL?.trim() ||
    process.env.PRIVATE_REGISTRY_URL?.trim() ||
    '';

  let defaultScheme: 'http' | 'https' = 'https';
  let defaultHost = 'registry.local:5000';
  if (configuredDefault) {
    try {
      const parsedDefault = new URL(configuredDefault);
      defaultScheme = parsedDefault.protocol === 'http:' ? 'http' : 'https';
      defaultHost = parsedDefault.host;
    } catch {
      // Keep fallback defaults if env URL is malformed
    }
  }

  const registryHost = hasExplicitRegistry ? hostCandidate : defaultHost;
  const pathWithTag = hasExplicitRegistry ? stripped.slice(slashIndex + 1) : stripped;

  const withoutDigest = pathWithTag.split('@')[0] ?? pathWithTag;
  const lastColon = withoutDigest.lastIndexOf(':');
  const lastSlash = withoutDigest.lastIndexOf('/');
  const hasTag = lastColon > lastSlash;
  const repository = (hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest).toLowerCase();
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) : 'latest';

  let scheme: 'http' | 'https' = explicitSchemeMatch
    ? (explicitSchemeMatch[1]!.toLowerCase() as 'http' | 'https')
    : registryHost.toLowerCase() === defaultHost.toLowerCase()
      ? defaultScheme
      : 'https';
  if (!explicitSchemeMatch && /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(registryHost) && !configuredDefault) {
    scheme = 'http';
  }
  const registryUrl = `${scheme}://${registryHost}`;
  return {
    registryUrl,
    repository,
    tag,
    normalizedRef: `${registryHost}/${repository}:${tag}`,
  };
}

export function lookupVmImageMapping(
  mapping: ImageMappingFile,
  oldImageId: string,
): VmImageMappingEntry | null {
  return mapping.vmImages[oldImageId] ?? null;
}
