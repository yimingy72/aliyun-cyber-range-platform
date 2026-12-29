import fs from 'node:fs/promises';
import path from 'node:path';
import type { HostCloudReleaseDeadline, RangeResourceSummary } from '../admin/admin-record.types';
import type { ContainerHostPoolPersistenceService } from '../container-runtime/container-host-pool-persistence.service';
import type { ContainerHostPoolService } from '../container-runtime/container-host-pool.service';
import { verifyCloudReleaseDeadlines } from './cloud-release-deadlines';
import type { EnterpriseProvisionPlan } from './enterprise-provision-plan';
import {
  deployHybridRangeContainers,
  type ContainerHostPortOutput,
  type readCompiledContainers,
} from './open-tofu-container-hybrid';
import { fileExists } from './opentofu-state-evidence';
import type {
  ProvisioningHostDnatEndpoint,
  ProvisioningHostInventoryDetail,
  ProvisioningResourceSummary,
  RangeProvisionCreateInput,
  RangeProvisionCreateResult,
} from './provisioning.types';

type OpenTofuOutputValue<T> = { value: T };

export type OpenTofuOutputs = {
  hosts?: OpenTofuOutputValue<
    Record<
      string,
      {
        instance_id?: string;
        name?: string;
        primary_private_ip?: string | null;
        private_ips?: string[];
        public_ip?: string | null;
        floating_ip_id?: string | null;
        floating_ip_address?: string | null;
        dnat_endpoints?: Array<{
          key?: string;
          port_forwarding_id?: string;
          eip_key?: string;
          floating_ip_id?: string;
          external_ip?: string;
          external_port?: number;
          internal_port_id?: string;
          internal_ip_address?: string;
          internal_port?: number;
          protocol?: string;
        }>;
      }
    >
  >;
  public_entry?: OpenTofuOutputValue<{
    host_role?: string;
    public_ip?: string | null;
    private_ip?: string | null;
    ssh?: string | null;
    url?: string;
    dnat_endpoints?: Array<{ key?: string; external_ip?: string; external_port?: number; internal_port?: number; protocol?: string }>;
  }>;
  reserved_port_ids?: OpenTofuOutputValue<Record<string, string>>;
  container_host_ports?: OpenTofuOutputValue<Record<string, ContainerHostPortOutput>>;
  container_dnat_endpoints?: OpenTofuOutputValue<
    Array<{ key?: string; reserved_port_key?: string; external_ip?: string; external_port?: number; internal_ip_address?: string; internal_port?: number; protocol?: string }>
  >;
  resource_summary?: OpenTofuOutputValue<{
    vpc_id?: string;
    network_ids?: Record<string, string>;
    route_table_ids?: Record<string, string>;
    subnet_ids?: Record<string, string>;
    router_id?: string | null;
    external_router_id?: string | null;
    internal_router_id?: string | null;
    network_acl_ids?: Record<string, string>;
    security_group_ids?: Record<string, string>;
    port_ids?: Record<string, string>;
    host_ids?: Record<string, string>;
    secondary_network_interface_ids?: Record<string, string>;
    nat_gateway_ids?: Record<string, string>;
    snat_entry_ids?: Record<string, string>;
    dnat_entry_ids?: Record<string, string>;
    eip_allocation_id?: string;
    eip_allocation_ids?: Record<string, string>;
    floating_ip_ids?: Record<string, string>;
    bootstrap_host_keys?: string[];
    runtime_selections?: Record<string, unknown>;
    selected_zone_id?: string;
    attempted_zones?: Array<{ zone_id?: string; can_create_all_hosts?: boolean; estimated_total_price?: number | null; reason?: string }>;
    resolved_instance_type?: string;
    resolved_image_id?: string;
    resolved_image_ids?: Record<string, string>;
  }>;
};

export async function buildOpenTofuCreateResult(params: {
  input: RangeProvisionCreateInput;
  plan: EnterpriseProvisionPlan | null;
  workspaceDir: string;
  outputsFilePath: string;
  outputs: OpenTofuOutputs;
  stateResources: RangeResourceSummary | null;
  compiledContainers: ReturnType<typeof readCompiledContainers>;
  containerCloudWorkspaceId: string | null;
  pullHost: string | undefined;
  shouldDeployContainers: boolean;
  preApplyContainersCleaned: boolean;
  containerPool?: ContainerHostPoolService;
  containerPersistence?: ContainerHostPoolPersistenceService;
}): Promise<RangeProvisionCreateResult> {
  const { input, plan, outputs, stateResources } = params;
  const publicEntry = outputs.public_entry?.value ?? null;
  const resourceSummary = outputs.resource_summary?.value ?? null;
  const rawHostsOutput = outputs.hosts?.value ?? null;

  const mergeIds = (outMap: Record<string, string> | null | undefined, stateMap: Record<string, string> | null | undefined) => {
    for (const [key, id] of Object.entries(stateMap ?? {})) {
      if (outMap?.[key] && outMap[key] !== id) throw new Error('OpenTofu outputs conflict with persisted resource identity');
    }
    return outMap || stateMap ? { ...outMap, ...stateMap } : null;
  };
  if (resourceSummary?.vpc_id && stateResources?.vpcId && resourceSummary.vpc_id !== stateResources.vpcId && input.runtimeConfig?.provider !== 'openstack') {
    throw new Error('OpenTofu outputs conflict with persisted VPC identity');
  }

  const hostDetails: Record<string, ProvisioningHostInventoryDetail> | null = rawHostsOutput
    ? Object.fromEntries(
        Object.entries(rawHostsOutput).map(([hostKey, item]) => [
          hostKey,
          {
            instanceId: item.instance_id ?? stateResources?.hostIds?.[hostKey] ?? '',
            ...(item.name ? { name: item.name } : {}),
            privateIp: item.primary_private_ip ?? null,
            ...(Array.isArray(item.private_ips) ? { privateIps: item.private_ips } : {}),
            publicIp: item.public_ip ?? item.floating_ip_address ?? null,
            floatingIpId: item.floating_ip_id ?? null,
            dnatEndpoints: (item.dnat_endpoints ?? [])
              .filter((ep) => Boolean(ep?.external_ip))
              .map((ep): ProvisioningHostDnatEndpoint => ({
                key: ep.key ?? '',
                ...(ep.port_forwarding_id ? { portForwardingId: ep.port_forwarding_id } : {}),
                ...(ep.eip_key ? { eipKey: ep.eip_key } : {}),
                ...(ep.floating_ip_id ? { floatingIpId: ep.floating_ip_id } : {}),
                externalIp: ep.external_ip ?? '',
                externalPort: ep.external_port ?? 0,
                ...(ep.internal_port_id ? { internalPortId: ep.internal_port_id } : {}),
                ...(ep.internal_ip_address ? { internalIpAddress: ep.internal_ip_address } : {}),
                internalPort: ep.internal_port ?? 0,
                protocol: ep.protocol ?? 'tcp',
              })),
          },
        ]),
      )
    : null;

  const containerDnatEndpoints: ProvisioningHostDnatEndpoint[] = (outputs.container_dnat_endpoints?.value ?? [])
    .filter((ep) => Boolean(ep?.external_ip))
    .map((ep) => ({
      key: ep.key ?? '',
      externalIp: ep.external_ip ?? '',
      externalPort: ep.external_port ?? 0,
      ...(ep.internal_ip_address ? { internalIpAddress: ep.internal_ip_address } : {}),
      internalPort: ep.internal_port ?? 0,
      protocol: ep.protocol ?? 'tcp',
    }));
  const combinedDnatEndpoints = [
    ...(Array.isArray(publicEntry?.dnat_endpoints)
      ? publicEntry.dnat_endpoints
          .filter((ep) => Boolean(ep?.external_ip))
          .map((ep) => ({
            key: ep.key ?? '',
            externalIp: ep.external_ip ?? '',
            externalPort: ep.external_port ?? 0,
            internalPort: ep.internal_port ?? 0,
            protocol: ep.protocol ?? 'tcp',
          }))
      : []),
    ...containerDnatEndpoints,
  ];

  if (
    input.runtimeConfig?.provider === 'openstack' &&
    params.compiledContainers.length > 0 &&
    params.containerPool &&
    params.shouldDeployContainers
  ) {
    await deployHybridRangeContainers({
      input,
      plan,
      compiledContainers: params.compiledContainers,
      cloudWorkspaceId: params.containerCloudWorkspaceId,
      pullHost: params.pullHost,
      preApplyContainersCleaned: params.preApplyContainersCleaned,
      rawHostPorts: outputs.container_host_ports?.value ?? {},
      reservedPortIdsMap: outputs.reserved_port_ids?.value ?? {},
      resourceSummary,
      stateResources,
      containerDnatEndpoints,
      containerPool: params.containerPool,
      containerPersistence: params.containerPersistence,
    });
  }

  const openStackRouterIds =
    input.runtimeConfig?.provider === 'openstack'
      ? (() => {
          const routers: Record<string, string> = {};
          if (resourceSummary?.external_router_id) routers.external = resourceSummary.external_router_id;
          if (resourceSummary?.internal_router_id) routers.internal = resourceSummary.internal_router_id;
          if (!Object.keys(routers).length && resourceSummary?.router_id) routers.primary = resourceSummary.router_id;
          return Object.keys(routers).length ? routers : null;
        })()
      : null;

  const deadlineFile = path.join(params.workspaceDir, 'host-cloud-release-deadlines.json');
  const persistedDeadlines: Record<string, HostCloudReleaseDeadline> = (await fileExists(deadlineFile))
    ? JSON.parse(await fs.readFile(deadlineFile, 'utf8'))
    : input.knownResourceSummary?.cloudReleaseDeadlines ?? {};
  const cloudReleaseDeadlines =
    input.runtimeConfig && Object.keys(persistedDeadlines).length
      ? await verifyCloudReleaseDeadlines({
          account: input.runtimeConfig,
          hostIds: mergeIds(resourceSummary?.host_ids, stateResources?.hostIds) ?? {},
          deadlines: persistedDeadlines,
        })
      : persistedDeadlines;

  const entryHostRole = publicEntry?.host_role ?? plan?.entryHostKey ?? 'dmz';
  const entryUsername = input.runtimeCredentials?.[entryHostRole]?.username;
  const sshDisabledForWindows = input.runtimeConfig?.provider === 'openstack' && entryUsername === 'Administrator';
  const routeTableIds = mergeIds(resourceSummary?.route_table_ids, stateResources?.routeTableIds);
  const networkIds = mergeIds(resourceSummary?.network_ids, (stateResources as ProvisioningResourceSummary | null)?.networkIds);
  const portIds = mergeIds(resourceSummary?.port_ids, (stateResources as ProvisioningResourceSummary | null)?.portIds);

  return {
    accessEntry: {
      hostRole: entryHostRole,
      publicIp: publicEntry?.public_ip ?? null,
      privateIp: publicEntry?.private_ip ?? null,
      ssh: sshDisabledForWindows
        ? null
        : publicEntry?.ssh ?? (publicEntry?.public_ip ? `ssh ${entryUsername ?? 'root'}@${publicEntry.public_ip}` : null),
      ...(publicEntry?.url ? { url: publicEntry.url } : {}),
      ...(combinedDnatEndpoints.length > 0 ? { dnatEndpoints: combinedDnatEndpoints } : {}),
    },
    resourceSummary: {
      mode: 'opentofu',
      ...(Object.keys(cloudReleaseDeadlines).length ? { cloudReleaseDeadlines } : {}),
      workspaceDir: params.workspaceDir,
      outputFilePath: params.outputsFilePath,
      vpcId: resourceSummary?.vpc_id ?? stateResources?.vpcId ?? null,
      ...(routeTableIds ? { routeTableIds } : {}),
      subnetIds: mergeIds(resourceSummary?.subnet_ids, stateResources?.subnetIds),
      networkAclIds: mergeIds(resourceSummary?.network_acl_ids, stateResources?.networkAclIds),
      securityGroupIds: mergeIds(resourceSummary?.security_group_ids, stateResources?.securityGroupIds),
      hostIds: mergeIds(resourceSummary?.host_ids, stateResources?.hostIds),
      ...(stateResources?.systemDiskIds ? { systemDiskIds: stateResources.systemDiskIds } : {}),
      ...(stateResources?.dataDiskIds ? { dataDiskIds: stateResources.dataDiskIds } : {}),
      secondaryNetworkInterfaceIds: mergeIds(
        resourceSummary?.secondary_network_interface_ids,
        stateResources?.secondaryNetworkInterfaceIds,
      ),
      natGatewayIds: mergeIds(resourceSummary?.nat_gateway_ids ?? openStackRouterIds, stateResources?.natGatewayIds),
      snatEntryIds: mergeIds(resourceSummary?.snat_entry_ids, stateResources?.snatEntryIds),
      dnatEntryIds: mergeIds(resourceSummary?.dnat_entry_ids, stateResources?.dnatEntryIds),
      eipAllocationId: resourceSummary?.eip_allocation_id ?? null,
      eipAllocationIds: mergeIds(
        resourceSummary?.eip_allocation_ids ?? resourceSummary?.floating_ip_ids,
        stateResources?.eipAllocationIds,
      ),
      ...(resourceSummary?.floating_ip_ids ? { floatingIpIds: resourceSummary.floating_ip_ids } : {}),
      ...(openStackRouterIds ? { routerIds: openStackRouterIds } : {}),
      ...(networkIds ? { networkIds } : {}),
      ...(portIds ? { portIds } : {}),
      ...(hostDetails ? { hostDetails } : {}),
      bootstrapHostKeys: resourceSummary?.bootstrap_host_keys ?? null,
      runtimeSelections: resourceSummary?.runtime_selections ?? null,
      selectedZoneId: resourceSummary?.selected_zone_id ?? null,
      attemptedZones:
        resourceSummary?.attempted_zones?.map((zone) => ({
          zoneId: zone.zone_id ?? '',
          canCreateAllHosts: zone.can_create_all_hosts ?? false,
          estimatedTotalPrice: zone.estimated_total_price ?? null,
          ...(zone.reason ? { reason: zone.reason } : {}),
        })) ?? null,
      resolvedInstanceType: resourceSummary?.resolved_instance_type ?? null,
      resolvedImageId: resourceSummary?.resolved_image_id ?? null,
      resolvedImageIds: resourceSummary?.resolved_image_ids ?? null,
      ...(plan ? { topologySpec: plan.topologySummary } : {}),
    },
  };
}
