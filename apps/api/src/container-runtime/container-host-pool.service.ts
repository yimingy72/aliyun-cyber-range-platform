import { Inject, Injectable, Optional } from '@nestjs/common';

import {
  planRangeContainerIpvlan,
  planSingleContainerIsolation,
} from './container-ipvlan-planner';
import type {
  AttachedZoneHostInterface,
  ContainerHostPlacement,
  ContainerHostPoolConfig,
  ContainerHostRecord,
  ContainerSnapshotResult,
  DockerRegistryAuth,
  ManagedContainerDeployment,
  OpenStackContainerNetworkZoneSpec,
  OpenStackContainerNodeSpec,
  OpenStackContainerPortExposure,
  PlannedContainerNftablesPolicy,
  PlannedSingleContainerExternalAccess,
  PoolInfrastructureContract,
  PrecreatedOpenTofuHostZonePort,
  RangeContainersDeploymentResult,
  SingleContainerDeploymentResult,
} from './container-runtime.types';
import {
  evaluateSharedHostCompatibility,
  type DockerMtlsClientLike,
} from './docker-mtls-client';

export const CONTAINER_HOST_POOL_CONFIG = Symbol('CONTAINER_HOST_POOL_CONFIG');
export const OPENSTACK_CONTAINER_HOST_DRIVER = Symbol('OPENSTACK_CONTAINER_HOST_DRIVER');
export const DOCKER_MTLS_CLIENT_FACTORY = Symbol('DOCKER_MTLS_CLIENT_FACTORY');

const DEFAULT_PROXY_PORT_MIN = 30000;
const DEFAULT_PROXY_PORT_MAX = 59999;

export interface ProvisionWarmHostRequest {
  poolId: string;
  hostKey: string;
  role: 'warm' | 'shared_single' | 'dedicated';
  infrastructure?: PoolInfrastructureContract;
  metadata: Record<string, string>;
}

export interface AttachedInterfaceResult {
  portId: string;
  macAddress: string;
  linuxInterfaceName?: string;
}

/**
 * Redlines #6 & #7 OpenStack driver contract:
 * - Pool VMs are created/destroyed/reconciled dynamically via Nova API (never in OpenTofu pool state).
 * - Range Neutron zone ports and reserved container IP ports are owned EXCLUSIVELY by OpenTofu range state;
 *   runtime NEVER creates or deletes range Neutron ports — it only hot-attaches and detaches them via Nova.
 */
export interface OpenStackContainerHostDriver {
  provisionWarmHost(request: ProvisionWarmHostRequest): Promise<ContainerHostRecord>;
  destroyHost(host: ContainerHostRecord): Promise<void>;
  attachPortToHost(instanceId: string, portId: string): Promise<AttachedInterfaceResult>;
  detachPortFromHost(instanceId: string, portId: string): Promise<void>;
  /**
   * Redline #9: Match hot-attached NIC strictly by MAC address, flush any accidental IP/route,
   * execute `ip link set <dev> up` (NO DHCP, NO default route), and return the Linux interface name.
   */
  prepareIpvlanParentByMac?(host: ContainerHostRecord, macAddress: string): Promise<string>;
  /**
   * Redline #8: Apply and remove per-container nftables filter chains on the host.
   */
  applyContainerNftables?(host: ContainerHostRecord, policies: PlannedContainerNftablesPolicy[]): Promise<void>;
  removeContainerNftables?(host: ContainerHostRecord, policies: PlannedContainerNftablesPolicy[]): Promise<void>;
}

export type DockerMtlsClientFactory = (host: ContainerHostRecord) => DockerMtlsClientLike;

export interface LeaseHostForRangeRequest {
  rangeInstanceId: string;
  ownerId?: string;
  networkZones: OpenStackContainerNetworkZoneSpec[];
  containerNodes: OpenStackContainerNodeSpec[];
  /**
   * Redline #6: Pre-created Neutron host zone ports owned by OpenTofu range state (keyed by zoneKey).
   * Runtime attaches these existing ports to the leased host via Nova and detaches them before tofu destroy.
   */
  precreatedHostZonePorts: Record<string, PrecreatedOpenTofuHostZonePort>;
  pullImages?: boolean;
  registryAuth?: DockerRegistryAuth;
}

export interface ScheduleSingleContainerRequest {
  singleInstanceId: string;
  ownerId: string;
  node: OpenStackContainerNodeSpec;
  internalOnly?: boolean;
  subnetCidr?: string;
  pullImage?: boolean;
  registryAuth?: DockerRegistryAuth;
}

export interface ContainerNodeReference {
  instanceId: string;
  nodeKey?: string;
}

export interface SnapshotContainerOptions {
  targetRepo: string;
  targetTag: string;
  comment?: string;
  author?: string;
  push?: boolean;
  registryAuth?: DockerRegistryAuth;
}

export interface PoolReconcileSummary {
  reclaimedHostKeys: string[];
  provisionedHostKeys: string[];
  warmHostCount: number;
  sharedSingleHostCount: number;
  leasedRangeHostCount: number;
  leasedDedicatedSingleHostCount: number;
  totalActiveHosts: number;
}

export interface ContainerHostPoolStats {
  poolId: string;
  warm: number;
  leasedRange: number;
  leasedDedicatedSingle: number;
  sharedSingle: number;
  draining: number;
  totalActive: number;
  activeSingleContainers: number;
  activeRangeDeployments: number;
}

interface RangeLeaseState {
  rangeInstanceId: string;
  hostKey: string;
  attachedZones: AttachedZoneHostInterface[];
  appliedNftablesPolicies: PlannedContainerNftablesPolicy[];
  deployments: Map<string, ManagedContainerDeployment>;
}

@Injectable()
export class ContainerHostPoolService {
  private readonly hosts = new Map<string, ContainerHostRecord>();
  private readonly rangeLeases = new Map<string, RangeLeaseState>();
  private readonly singleDeployments = new Map<string, ManagedContainerDeployment>();
  private hostSequence = 0;

  constructor(
    @Inject(CONTAINER_HOST_POOL_CONFIG)
    private readonly config: ContainerHostPoolConfig,
    @Inject(OPENSTACK_CONTAINER_HOST_DRIVER)
    private readonly driver: OpenStackContainerHostDriver,
    @Inject(DOCKER_MTLS_CLIENT_FACTORY)
    private readonly dockerClientFactory: DockerMtlsClientFactory,
    @Optional()
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.validateConfig(config);
  }

  private validateConfig(config: ContainerHostPoolConfig): void {
    if (!config.poolId?.trim()) {
      throw new Error('ContainerHostPoolConfig.poolId is required.');
    }
    if (!Number.isInteger(config.minWarmHosts) || config.minWarmHosts < 0) {
      throw new Error('ContainerHostPoolConfig.minWarmHosts must be a non-negative integer.');
    }
    if (!Number.isInteger(config.maxPoolHosts) || config.maxPoolHosts < 1 || config.maxPoolHosts < config.minWarmHosts) {
      throw new Error('ContainerHostPoolConfig.maxPoolHosts must be >= 1 and >= minWarmHosts.');
    }
    if (!Number.isInteger(config.idleTtlMs) || config.idleTtlMs < 1_000) {
      throw new Error('ContainerHostPoolConfig.idleTtlMs must be an integer >= 1000.');
    }
    if (!Number.isInteger(config.maxSingleContainersPerHost) || config.maxSingleContainersPerHost < 1) {
      throw new Error('ContainerHostPoolConfig.maxSingleContainersPerHost must be an integer >= 1.');
    }
  }

  registerHost(host: ContainerHostRecord): void {
    this.hosts.set(host.hostKey, {
      ...host,
      leasedSingleInstanceId: host.leasedSingleInstanceId ?? null,
      activeSingleContainerIds: [...host.activeSingleContainerIds],
      allocatedHostPorts: { ...(host.allocatedHostPorts ?? {}) },
      attachedZonePorts: { ...host.attachedZonePorts },
    });
  }

  getHost(hostKey: string): ContainerHostRecord | undefined {
    const host = this.hosts.get(hostKey);
    return host ? this.cloneHost(host) : undefined;
  }

  listHosts(): ContainerHostRecord[] {
    return [...this.hosts.values()].map((host) => this.cloneHost(host));
  }

  getPoolStats(): ContainerHostPoolStats {
    let warm = 0;
    let leasedRange = 0;
    let leasedDedicatedSingle = 0;
    let sharedSingle = 0;
    let draining = 0;
    let activeSingleContainers = 0;

    for (const host of this.hosts.values()) {
      if (host.state === 'destroyed') continue;
      if (host.state === 'warm') warm += 1;
      else if (host.state === 'leased_range') leasedRange += 1;
      else if (host.state === 'leased_dedicated_single') leasedDedicatedSingle += 1;
      else if (host.state === 'shared_single') sharedSingle += 1;
      else if (host.state === 'draining') draining += 1;
      activeSingleContainers += host.activeSingleContainerIds.length;
    }

    return {
      poolId: this.config.poolId,
      warm,
      leasedRange,
      leasedDedicatedSingle,
      sharedSingle,
      draining,
      totalActive: warm + leasedRange + leasedDedicatedSingle + sharedSingle + draining,
      activeSingleContainers,
      activeRangeDeployments: this.rangeLeases.size,
    };
  }

  async leaseHostForRange(request: LeaseHostForRangeRequest): Promise<RangeContainersDeploymentResult> {
    if (this.rangeLeases.has(request.rangeInstanceId)) {
      throw new Error(`Range instance "${request.rangeInstanceId}" already owns a leased container host.`);
    }

    const plan = planRangeContainerIpvlan({
      rangeInstanceId: request.rangeInstanceId,
      ownerId: request.ownerId,
      networkZones: request.networkZones,
      containerNodes: request.containerNodes,
      managementSubnetCidr:
        this.config.managementSubnetCidr ?? this.config.infrastructure?.managementSubnetCidr,
      controlPlaneCidrs:
        this.config.controlPlaneCidrs ?? this.config.infrastructure?.controlPlaneCidrs,
    });

    // Redline #6: Every container-bearing zone must reference an OpenTofu-created Neutron host port (noFixedIp=true).
    for (const attachment of plan.zoneAttachments) {
      const precreated = request.precreatedHostZonePorts?.[attachment.zoneKey];
      if (!precreated || !precreated.portId?.trim()) {
        throw new Error(
          `Redline #6 violation: zone "${attachment.zoneKey}" is missing its OpenTofu-created precreatedHostZonePorts entry.`,
        );
      }
      if (precreated.noFixedIp !== true) {
        throw new Error(
          `Redline #6 violation: host zone port "${precreated.portId}" in zone "${attachment.zoneKey}" must set noFixedIp=true so it does not consume topology IPs.`,
        );
      }
    }

    const host = await this.acquireWarmHostForRange(request.rangeInstanceId);
    const client = this.dockerClientFactory(host);

    const attachedPortIds: string[] = [];
    const createdDockerNetworkIds: string[] = [];
    const createdContainerIds: string[] = [];
    let nftablesApplied = false;
    const attachedZones: AttachedZoneHostInterface[] = [];
    const deployments = new Map<string, ManagedContainerDeployment>();

    try {
      const networkIdByName = new Map<string, string>();

      for (const zoneAttachment of plan.zoneAttachments) {
        const precreated = request.precreatedHostZonePorts[zoneAttachment.zoneKey];
        const allowedIps = zoneAttachment.allowedAddressPairs.map((pair) => pair.cidr);

        // Redline #6: Hot-attach OpenTofu-owned Neutron port via Nova (never create Neutron ports here!).
        const attached = await this.driver.attachPortToHost(host.instanceId, precreated.portId);
        attachedPortIds.push(precreated.portId);

        // Redline #9: Match hot-attached NIC strictly by MAC and bring link UP without DHCP or default route.
        const resolvedMac = attached.macAddress || precreated.macAddress;
        const linuxInterfaceName = await this.resolveParentInterfaceName(
          host,
          zoneAttachment.parentInterfaceHint,
          { ...attached, macAddress: resolvedMac },
        );

        const dockerNetwork = await client.createIpvlanNetwork({
          ...zoneAttachment.dockerIpvlanNetwork,
          parentInterface: linuxInterfaceName,
        });
        createdDockerNetworkIds.push(dockerNetwork.id);
        networkIdByName.set(zoneAttachment.dockerIpvlanNetwork.name, dockerNetwork.id);

        const attachedZone: AttachedZoneHostInterface = {
          zoneKey: zoneAttachment.zoneKey,
          networkId: precreated.networkId,
          subnetId: precreated.subnetId,
          portId: precreated.portId,
          macAddress: resolvedMac,
          noFixedIp: true,
          portOwner: 'opentofu_range_state',
          linuxInterfaceName,
          allowedAddressPairs: allowedIps,
          reservedContainerPortIds: precreated.reservedContainerPortIds ?? [],
          dockerNetworkName: zoneAttachment.dockerIpvlanNetwork.name,
          dockerNetworkId: dockerNetwork.id,
        };
        attachedZones.push(attachedZone);
        host.attachedZonePorts[zoneAttachment.zoneKey] = attachedZone;
      }

      // Redline #8: Apply per-container nftables policies on the host BEFORE starting containers.
      if (this.driver.applyContainerNftables && plan.containerNftablesPolicies.length > 0) {
        await this.driver.applyContainerNftables(host, plan.containerNftablesPolicies);
        nftablesApplied = true;
      }

      const pulledImages = new Set<string>();
      for (const binding of plan.containerBindings) {
        if (request.pullImages !== false && !pulledImages.has(binding.spec.image)) {
          await client.pullImage(binding.spec.image, request.registryAuth);
          pulledImages.add(binding.spec.image);
        }

        const created = await client.createContainer({
          name: binding.containerName,
          image: binding.spec.image,
          instanceId: request.rangeInstanceId,
          nodeKey: binding.nodeKey,
          ownerId: request.ownerId ?? 'platform',
          hostPlacement: 'dedicated_range',
          networkName: binding.dockerNetworkName,
          fixedIp: binding.fixedIp,
          ports: binding.spec.ports,
          env: binding.spec.env,
          command: binding.spec.command,
          entrypoint: binding.spec.entrypoint,
          workingDir: binding.spec.workingDir,
          cpuLimit: binding.spec.cpuLimit,
          memoryLimitMb: binding.spec.memoryLimitMb,
          pidLimit: binding.spec.pidLimit,
          storageQuotaGb: binding.spec.storageQuotaGb,
          privileged: binding.spec.privileged,
          hostNetwork: binding.spec.hostNetwork,
          hostPid: binding.spec.hostPid,
          hostIpc: binding.spec.hostIpc,
          bindMounts: binding.spec.bindMounts,
          devices: binding.spec.devices,
          capabilitiesAdd: binding.spec.capabilitiesAdd,
          capabilitiesDrop: binding.spec.capabilitiesDrop,
          readonlyRootfs: binding.spec.readonlyRootfs,
          labels: binding.labels,
        });
        createdContainerIds.push(created.id);
        await client.startContainer(created.id);

        const deployment: ManagedContainerDeployment = {
          deploymentMode: 'range_hybrid',
          instanceId: request.rangeInstanceId,
          ownerId: request.ownerId ?? 'platform',
          hostKey: host.hostKey,
          nodeKey: binding.nodeKey,
          zoneKey: binding.zoneKey,
          containerId: created.id,
          containerName: binding.containerName,
          dockerNetworkName: binding.dockerNetworkName,
          dockerNetworkId: networkIdByName.get(binding.dockerNetworkName) ?? '',
          fixedIp: binding.fixedIp,
          spec: binding.spec,
          status: 'running',
        };
        deployments.set(binding.nodeKey, deployment);
      }

      host.lastUsedAt = this.clock().toISOString();
      this.rangeLeases.set(request.rangeInstanceId, {
        rangeInstanceId: request.rangeInstanceId,
        hostKey: host.hostKey,
        attachedZones,
        appliedNftablesPolicies: plan.containerNftablesPolicies,
        deployments,
      });

      return {
        rangeInstanceId: request.rangeInstanceId,
        hostKey: host.hostKey,
        hostInstanceId: host.instanceId,
        plan,
        attachedZones: [...attachedZones],
        containers: [...deployments.values()],
        appliedNftablesPolicies: [...plan.containerNftablesPolicies],
        floatingIpBindings: [...plan.floatingIpBindings],
      };
    } catch (error) {
      await this.rollbackRangeLease({
        host,
        client,
        createdContainerIds,
        nftablesPolicies: nftablesApplied ? plan.containerNftablesPolicies : [],
        createdDockerNetworkIds,
        attachedPortIds,
      });
      throw error;
    }
  }

  /**
   * Redline #6 strict teardown sequence before `tofu destroy`:
   * 1. Stop & remove all containers
   * 2. Remove host container-level nftables rules
   * 3. Remove Docker ipvlan networks
   * 4. Detach ALL OpenTofu-owned Neutron zone ports via Nova (NEVER delete them here!)
   * 5. Destroy leased host VM (strictly no reuse across range instances)
   */
  async destroyRangeContainers(rangeInstanceId: string): Promise<{
    destroyedHostKey: string;
    detachedPortIds: string[];
    readyForOpenTofuDestroy: true;
  }> {
    const lease = this.rangeLeases.get(rangeInstanceId);
    if (!lease) {
      throw new Error(`No leased container host found for range instance "${rangeInstanceId}".`);
    }

    const host = this.requireHost(lease.hostKey);
    const client = this.dockerClientFactory(host);
    const detachedPortIds: string[] = [];

    for (const deployment of lease.deployments.values()) {
      await this.safeIgnoreNotFound(() => client.stopContainer(deployment.containerId, 5));
      await this.safeIgnoreNotFound(() =>
        client.removeContainer(deployment.containerId, { force: true, removeVolumes: true }),
      );
      deployment.status = 'removed';
    }

    if (this.driver.removeContainerNftables && lease.appliedNftablesPolicies.length > 0) {
      await this.safeIgnoreNotFound(() =>
        this.driver.removeContainerNftables!(host, lease.appliedNftablesPolicies),
      );
    }

    for (const zone of lease.attachedZones) {
      if (zone.dockerNetworkId) {
        await this.safeIgnoreNotFound(() => client.removeNetwork(zone.dockerNetworkId!));
      }
      // Redline #6: Detach ONLY — OpenTofu range state owns port deletion during `tofu destroy`.
      await this.safeIgnoreNotFound(() => this.driver.detachPortFromHost(host.instanceId, zone.portId));
      detachedPortIds.push(zone.portId);
    }

    await this.driver.destroyHost(host);
    host.state = 'destroyed';
    host.leasedRangeInstanceId = null;
    host.attachedZonePorts = {};
    this.hosts.delete(host.hostKey);
    this.rangeLeases.delete(rangeInstanceId);

    return {
      destroyedHostKey: host.hostKey,
      detachedPortIds,
      readyForOpenTofuDestroy: true,
    };
  }

  async scheduleSingleContainer(
    request: ScheduleSingleContainerRequest,
  ): Promise<SingleContainerDeploymentResult> {
    if (this.singleDeployments.has(request.singleInstanceId)) {
      throw new Error(`Single container instance "${request.singleInstanceId}" already exists.`);
    }

    if (request.node.publicAccess?.mode === 'reserved_port_floating_ip') {
      throw new Error(
        'publicAccess.mode="reserved_port_floating_ip" is for hybrid range containers; single containers must use "http_proxy", "tcp_port_forward", or "none".',
      );
    }

    const plan = planSingleContainerIsolation({
      singleInstanceId: request.singleInstanceId,
      ownerId: request.ownerId,
      node: request.node,
      internalOnly: request.internalOnly,
      subnetCidr: request.subnetCidr,
    });

    // Redline #5: Automatically route high-risk container specs to a dedicated host instead of shared_single.
    const sharedCompatibility = evaluateSharedHostCompatibility(request.node);
    const requiresDedicatedHost = !sharedCompatibility.allowed;
    const host = requiresDedicatedHost
      ? await this.acquireDedicatedHostForSingle(request.singleInstanceId)
      : await this.acquireSharedSingleHost();

    const hostPlacement: ContainerHostPlacement = requiresDedicatedHost ? 'dedicated_single' : 'shared_single';
    const client = this.dockerClientFactory(host);
    let createdNetworkId: string | undefined;
    let createdContainerId: string | undefined;
    let allocatedHostPort: number | undefined;

    try {
      const { externalAccess, portExposures, hostPort } = this.planSingleContainerExternalAccess(
        host,
        request.singleInstanceId,
        request.ownerId,
        request.node,
      );
      allocatedHostPort = hostPort;

      const network = await client.createIsolatedBridgeNetwork(plan.network);
      createdNetworkId = network.id;

      if (request.pullImage !== false) {
        await client.pullImage(plan.spec.image, request.registryAuth);
      }

      const created = await client.createContainer({
        name: plan.containerName,
        image: plan.spec.image,
        instanceId: request.singleInstanceId,
        nodeKey: plan.spec.nodeKey,
        ownerId: request.ownerId,
        hostPlacement,
        networkName: plan.network.name,
        ports: portExposures,
        env: plan.spec.env,
        command: plan.spec.command,
        entrypoint: plan.spec.entrypoint,
        workingDir: plan.spec.workingDir,
        cpuLimit: plan.spec.cpuLimit,
        memoryLimitMb: plan.spec.memoryLimitMb,
        pidLimit: plan.spec.pidLimit,
        storageQuotaGb: plan.spec.storageQuotaGb,
        privileged: plan.spec.privileged,
        hostNetwork: plan.spec.hostNetwork,
        hostPid: plan.spec.hostPid,
        hostIpc: plan.spec.hostIpc,
        bindMounts: plan.spec.bindMounts,
        devices: plan.spec.devices,
        capabilitiesAdd: plan.spec.capabilitiesAdd,
        capabilitiesDrop: plan.spec.capabilitiesDrop,
        readonlyRootfs: plan.spec.readonlyRootfs,
        labels: {
          ...plan.labels,
          'cyber-range.single-placement': requiresDedicatedHost ? 'dedicated_fallback' : 'shared_single',
        },
      });
      createdContainerId = created.id;
      await client.startContainer(created.id);

      const deployment: ManagedContainerDeployment = {
        deploymentMode: requiresDedicatedHost ? 'single_dedicated_fallback' : 'single_isolated',
        instanceId: request.singleInstanceId,
        ownerId: request.ownerId,
        hostKey: host.hostKey,
        nodeKey: plan.spec.nodeKey,
        zoneKey: plan.spec.zoneKey,
        containerId: created.id,
        containerName: plan.containerName,
        dockerNetworkName: plan.network.name,
        dockerNetworkId: network.id,
        allocatedHostPort,
        spec: {
          ...plan.spec,
          ports: portExposures,
        },
        status: 'running',
      };

      host.activeSingleContainerIds.push(created.id);
      host.lastUsedAt = this.clock().toISOString();
      this.singleDeployments.set(request.singleInstanceId, deployment);

      return {
        singleInstanceId: request.singleInstanceId,
        ownerId: request.ownerId,
        hostKey: host.hostKey,
        hostInstanceId: host.instanceId,
        placement: requiresDedicatedHost ? 'dedicated_fallback' : 'shared_single',
        isolationFallbackReasons: sharedCompatibility.reasons,
        externalAccess,
        plan,
        container: deployment,
      };
    } catch (error) {
      if (createdContainerId) {
        await this.safeIgnoreNotFound(() =>
          client.removeContainer(createdContainerId!, { force: true, removeVolumes: true }),
        );
      }
      if (createdNetworkId) {
        await this.safeIgnoreNotFound(() => client.removeNetwork(createdNetworkId!));
      }
      if (allocatedHostPort !== undefined && host.allocatedHostPorts) {
        delete host.allocatedHostPorts[request.singleInstanceId];
      }
      if (requiresDedicatedHost) {
        await this.safeIgnoreNotFound(() => this.driver.destroyHost(host));
        host.state = 'destroyed';
        this.hosts.delete(host.hostKey);
      }
      throw error;
    }
  }

  async destroySingleContainer(singleInstanceId: string): Promise<void> {
    const deployment = this.singleDeployments.get(singleInstanceId);
    if (!deployment) {
      throw new Error(`Single container instance "${singleInstanceId}" not found.`);
    }

    const host = this.requireHost(deployment.hostKey);
    const client = this.dockerClientFactory(host);

    await this.safeIgnoreNotFound(() => client.stopContainer(deployment.containerId, 5));
    await this.safeIgnoreNotFound(() =>
      client.removeContainer(deployment.containerId, { force: true, removeVolumes: true }),
    );
    await this.safeIgnoreNotFound(() => client.removeNetwork(deployment.dockerNetworkId));

    if (host.allocatedHostPorts) {
      delete host.allocatedHostPorts[singleInstanceId];
    }
    host.activeSingleContainerIds = host.activeSingleContainerIds.filter((id) => id !== deployment.containerId);
    host.lastUsedAt = this.clock().toISOString();
    deployment.status = 'removed';
    this.singleDeployments.delete(singleInstanceId);

    // High-risk single containers that fell back to a dedicated host destroy that dedicated host on teardown.
    if (deployment.deploymentMode === 'single_dedicated_fallback' || host.state === 'leased_dedicated_single') {
      await this.driver.destroyHost(host);
      host.state = 'destroyed';
      host.leasedSingleInstanceId = null;
      this.hosts.delete(host.hostKey);
    }
  }

  async startContainerNode(ref: ContainerNodeReference): Promise<ManagedContainerDeployment> {
    const { deployment, client } = this.resolveDeployment(ref);
    await client.startContainer(deployment.containerId);
    deployment.status = 'running';
    return { ...deployment };
  }

  async stopContainerNode(ref: ContainerNodeReference, timeoutSec = 10): Promise<ManagedContainerDeployment> {
    const { deployment, client } = this.resolveDeployment(ref);
    await client.stopContainer(deployment.containerId, timeoutSec);
    deployment.status = 'stopped';
    return { ...deployment };
  }

  async restartContainerNode(ref: ContainerNodeReference, timeoutSec = 10): Promise<ManagedContainerDeployment> {
    const { deployment, client } = this.resolveDeployment(ref);
    await client.restartContainer(deployment.containerId, timeoutSec);
    deployment.status = 'running';
    return { ...deployment };
  }

  async resetContainerNode(
    ref: ContainerNodeReference,
    options?: { pullImage?: boolean; registryAuth?: DockerRegistryAuth },
  ): Promise<ManagedContainerDeployment> {
    const { deployment, host, client } = this.resolveDeployment(ref);
    const oldContainerId = deployment.containerId;

    await this.safeIgnoreNotFound(() => client.stopContainer(oldContainerId, 5));
    await this.safeIgnoreNotFound(() =>
      client.removeContainer(oldContainerId, { force: true, removeVolumes: true }),
    );

    if (options?.pullImage) {
      await client.pullImage(deployment.spec.image, options.registryAuth);
    }

    const hostPlacement: ContainerHostPlacement =
      deployment.deploymentMode === 'single_isolated'
        ? 'shared_single'
        : deployment.deploymentMode === 'single_dedicated_fallback'
          ? 'dedicated_single'
          : 'dedicated_range';

    const recreated = await client.createContainer({
      name: deployment.containerName,
      image: deployment.spec.image,
      instanceId: deployment.instanceId,
      nodeKey: deployment.nodeKey,
      ownerId: deployment.ownerId,
      hostPlacement,
      networkName: deployment.dockerNetworkName,
      fixedIp: deployment.fixedIp,
      ports: deployment.spec.ports,
      env: deployment.spec.env,
      command: deployment.spec.command,
      entrypoint: deployment.spec.entrypoint,
      workingDir: deployment.spec.workingDir,
      cpuLimit: deployment.spec.cpuLimit,
      memoryLimitMb: deployment.spec.memoryLimitMb,
      pidLimit: deployment.spec.pidLimit,
      storageQuotaGb: deployment.spec.storageQuotaGb,
      privileged: deployment.spec.privileged,
      hostNetwork: deployment.spec.hostNetwork,
      hostPid: deployment.spec.hostPid,
      hostIpc: deployment.spec.hostIpc,
      bindMounts: deployment.spec.bindMounts,
      devices: deployment.spec.devices,
      capabilitiesAdd: deployment.spec.capabilitiesAdd,
      capabilitiesDrop: deployment.spec.capabilitiesDrop,
      readonlyRootfs: deployment.spec.readonlyRootfs,
      labels: {
        ...(deployment.spec.labels ?? {}),
        'cyber-range.mode': deployment.deploymentMode,
        ...(deployment.fixedIp ? { 'cyber-range.fixed-ip': deployment.fixedIp } : {}),
      },
    });
    await client.startContainer(recreated.id);

    deployment.containerId = recreated.id;
    deployment.status = 'running';

    if (deployment.deploymentMode !== 'range_hybrid') {
      host.activeSingleContainerIds = host.activeSingleContainerIds.map((id) =>
        id === oldContainerId ? recreated.id : id,
      );
    }
    host.lastUsedAt = this.clock().toISOString();

    return { ...deployment };
  }

  async snapshotContainerNode(
    ref: ContainerNodeReference,
    options: SnapshotContainerOptions,
  ): Promise<ContainerSnapshotResult> {
    const { deployment, client } = this.resolveDeployment(ref);
    const qualifiedRepo = this.qualifyRegistryRepo(options.targetRepo);

    const commit = await client.commitContainer({
      containerId: deployment.containerId,
      repo: qualifiedRepo,
      tag: options.targetTag,
      comment: options.comment ?? `Snapshot for ${deployment.instanceId}/${deployment.nodeKey}`,
      author: options.author ?? 'cyber-range-platform',
      pause: true,
    });

    let digest: string | undefined;
    if (options.push !== false) {
      const pushed = await client.pushImage({
        repo: qualifiedRepo,
        tag: options.targetTag,
        registryAuth: options.registryAuth,
      });
      digest = pushed.digest;
    }

    return {
      instanceId: deployment.instanceId,
      nodeKey: deployment.nodeKey,
      containerId: deployment.containerId,
      commitId: commit.id,
      imageRef: commit.imageRef,
      digest,
    };
  }

  async reconcileIdlePool(now = this.clock()): Promise<PoolReconcileSummary> {
    const nowMs = now.getTime();
    const reclaimedHostKeys: string[] = [];
    const provisionedHostKeys: string[] = [];

    // 1. Reclaim empty idle shared_single hosts past idleTtlMs
    for (const host of [...this.hosts.values()]) {
      if (host.state !== 'shared_single') continue;
      if (host.activeSingleContainerIds.length > 0) continue;
      const idleMs = nowMs - new Date(host.lastUsedAt).getTime();
      if (idleMs >= this.config.idleTtlMs) {
        await this.driver.destroyHost(host);
        host.state = 'destroyed';
        this.hosts.delete(host.hostKey);
        reclaimedHostKeys.push(host.hostKey);
      }
    }

    // 2. Reclaim surplus idle warm hosts above minWarmHosts past idleTtlMs
    const warmHosts = [...this.hosts.values()]
      .filter((h) => h.state === 'warm')
      .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

    let remainingWarm = warmHosts.length;
    for (const host of warmHosts) {
      if (remainingWarm <= this.config.minWarmHosts) break;
      const idleMs = nowMs - new Date(host.lastUsedAt).getTime();
      if (idleMs >= this.config.idleTtlMs) {
        await this.driver.destroyHost(host);
        host.state = 'destroyed';
        this.hosts.delete(host.hostKey);
        reclaimedHostKeys.push(host.hostKey);
        remainingWarm -= 1;
      }
    }

    // 3. Replenish warm hosts up to minWarmHosts within maxPoolHosts via Nova API (Redline #7)
    while (this.countByState('warm') < this.config.minWarmHosts && this.countActiveHosts() < this.config.maxPoolHosts) {
      const hostKey = this.nextHostKey('warm');
      const created = await this.driver.provisionWarmHost({
        poolId: this.config.poolId,
        hostKey,
        role: 'warm',
        infrastructure: this.config.infrastructure,
        metadata: this.buildHostMetadata(hostKey, 'warm'),
      });
      this.registerHost({
        ...created,
        state: 'warm',
        leasedRangeInstanceId: null,
        leasedSingleInstanceId: null,
      });
      provisionedHostKeys.push(created.hostKey);
    }

    return {
      reclaimedHostKeys,
      provisionedHostKeys,
      warmHostCount: this.countByState('warm'),
      sharedSingleHostCount: this.countByState('shared_single'),
      leasedRangeHostCount: this.countByState('leased_range'),
      leasedDedicatedSingleHostCount: this.countByState('leased_dedicated_single'),
      totalActiveHosts: this.countActiveHosts(),
    };
  }

  getDeployment(ref: ContainerNodeReference): ManagedContainerDeployment | undefined {
    const single = this.singleDeployments.get(ref.instanceId);
    if (single && (!ref.nodeKey || single.nodeKey === ref.nodeKey)) {
      return { ...single };
    }
    const lease = this.rangeLeases.get(ref.instanceId);
    if (!lease || !ref.nodeKey) return undefined;
    const found = lease.deployments.get(ref.nodeKey);
    return found ? { ...found } : undefined;
  }

  private planSingleContainerExternalAccess(
    host: ContainerHostRecord,
    singleInstanceId: string,
    ownerId: string,
    node: OpenStackContainerNodeSpec,
  ): {
    externalAccess: PlannedSingleContainerExternalAccess;
    portExposures: OpenStackContainerPortExposure[];
    hostPort?: number;
  } {
    const basePorts = [...(node.ports ?? [])];
    const access = node.publicAccess;

    if (!access || access.mode === 'none') {
      return {
        externalAccess: { mode: 'none' },
        portExposures: basePorts,
      };
    }

    const containerPort = access.containerPort ?? basePorts[0]?.containerPort ?? 80;
    const protocol = access.protocol ?? 'tcp';
    const hostPort = this.allocateHostHighPort(host, singleInstanceId);

    const updatedPorts: OpenStackContainerPortExposure[] = [
      ...basePorts.filter((p) => p.containerPort !== containerPort),
      {
        containerPort,
        protocol,
        hostIp: host.managementIp,
        hostPort,
      },
    ];

    if (access.mode === 'http_proxy') {
      return {
        hostPort,
        portExposures: updatedPorts,
        externalAccess: {
          mode: 'http_proxy',
          singleInstanceId,
          ownerId,
          targetHostIp: host.managementIp,
          hostPort,
          containerPort,
          upstreamUrl: `http://${host.managementIp}:${hostPort}`,
          pathPrefix: access.pathPrefix ?? `/containers/${singleInstanceId}`,
          requirePlatformUserAuth: true,
        },
      };
    }

    return {
      hostPort,
      portExposures: updatedPorts,
      externalAccess: {
        mode: 'tcp_port_forward',
        singleInstanceId,
        ownerId,
        hostManagementPortId: host.managementPortId,
        hostFloatingIp: host.managementFloatingIp ?? null,
        internalIp: host.managementIp,
        internalPort: hostPort,
        externalPort: access.externalPort ?? hostPort,
        containerPort,
        protocol,
      },
    };
  }

  private allocateHostHighPort(host: ContainerHostRecord, singleInstanceId: string): number {
    const minPort =
      this.config.singleContainerProxyPortMin ??
      this.config.infrastructure?.singleContainerProxyPortMin ??
      DEFAULT_PROXY_PORT_MIN;
    const maxPort =
      this.config.singleContainerProxyPortMax ??
      this.config.infrastructure?.singleContainerProxyPortMax ??
      DEFAULT_PROXY_PORT_MAX;

    if (!host.allocatedHostPorts) {
      host.allocatedHostPorts = {};
    }
    const used = new Set(Object.values(host.allocatedHostPorts));

    for (let port = minPort; port <= maxPort; port += 1) {
      if (!used.has(port)) {
        host.allocatedHostPorts[singleInstanceId] = port;
        return port;
      }
    }
    throw new Error(`No free single-container proxy high ports (${minPort}-${maxPort}) available on host "${host.hostKey}".`);
  }

  private async acquireWarmHostForRange(rangeInstanceId: string): Promise<ContainerHostRecord> {
    const warmCandidates = [...this.hosts.values()]
      .filter((h) => h.state === 'warm' && h.healthy && h.activeSingleContainerIds.length === 0)
      .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

    for (const candidate of warmCandidates) {
      const ok = await this.checkHostHealth(candidate);
      if (ok) {
        candidate.state = 'leased_range';
        candidate.leasedRangeInstanceId = rangeInstanceId;
        candidate.lastUsedAt = this.clock().toISOString();
        return candidate;
      }
      candidate.healthy = false;
    }

    if (this.countActiveHosts() >= this.config.maxPoolHosts) {
      throw new Error(
        `Container host pool "${this.config.poolId}" exhausted (maxPoolHosts=${this.config.maxPoolHosts}); no warm host available for range "${rangeInstanceId}".`,
      );
    }

    const hostKey = this.nextHostKey('range');
    const created = await this.driver.provisionWarmHost({
      poolId: this.config.poolId,
      hostKey,
      role: 'warm',
      infrastructure: this.config.infrastructure,
      metadata: this.buildHostMetadata(hostKey, 'warm'),
    });
    const hostRecord: ContainerHostRecord = {
      ...created,
      state: 'leased_range',
      leasedRangeInstanceId: rangeInstanceId,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedHostPorts: {},
      attachedZonePorts: {},
      lastUsedAt: this.clock().toISOString(),
    };
    this.hosts.set(hostRecord.hostKey, hostRecord);
    return hostRecord;
  }

  private async acquireDedicatedHostForSingle(singleInstanceId: string): Promise<ContainerHostRecord> {
    const warmCandidates = [...this.hosts.values()]
      .filter((h) => h.state === 'warm' && h.healthy && h.activeSingleContainerIds.length === 0)
      .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

    for (const candidate of warmCandidates) {
      if (await this.checkHostHealth(candidate)) {
        candidate.state = 'leased_dedicated_single';
        candidate.leasedSingleInstanceId = singleInstanceId;
        candidate.lastUsedAt = this.clock().toISOString();
        return candidate;
      }
      candidate.healthy = false;
    }

    if (this.countActiveHosts() >= this.config.maxPoolHosts) {
      throw new Error(
        `Container host pool "${this.config.poolId}" exhausted (maxPoolHosts=${this.config.maxPoolHosts}); cannot allocate dedicated host for privileged/high-risk single container "${singleInstanceId}".`,
      );
    }

    const hostKey = this.nextHostKey('dedicated');
    const created = await this.driver.provisionWarmHost({
      poolId: this.config.poolId,
      hostKey,
      role: 'dedicated',
      infrastructure: this.config.infrastructure,
      metadata: this.buildHostMetadata(hostKey, 'dedicated'),
    });
    const hostRecord: ContainerHostRecord = {
      ...created,
      state: 'leased_dedicated_single',
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: singleInstanceId,
      activeSingleContainerIds: [],
      allocatedHostPorts: {},
      attachedZonePorts: {},
      lastUsedAt: this.clock().toISOString(),
    };
    this.hosts.set(hostRecord.hostKey, hostRecord);
    return hostRecord;
  }

  private async acquireSharedSingleHost(): Promise<ContainerHostRecord> {
    const sharedCandidates = [...this.hosts.values()]
      .filter(
        (h) =>
          h.state === 'shared_single' &&
          h.healthy &&
          h.activeSingleContainerIds.length < this.config.maxSingleContainersPerHost,
      )
      .sort((a, b) => b.activeSingleContainerIds.length - a.activeSingleContainerIds.length);

    for (const candidate of sharedCandidates) {
      if (await this.checkHostHealth(candidate)) {
        return candidate;
      }
      candidate.healthy = false;
    }

    const warmCandidates = [...this.hosts.values()]
      .filter((h) => h.state === 'warm' && h.healthy && h.activeSingleContainerIds.length === 0)
      .sort((a, b) => new Date(a.lastUsedAt).getTime() - new Date(b.lastUsedAt).getTime());

    for (const candidate of warmCandidates) {
      if (await this.checkHostHealth(candidate)) {
        candidate.state = 'shared_single';
        candidate.lastUsedAt = this.clock().toISOString();
        return candidate;
      }
      candidate.healthy = false;
    }

    if (this.countActiveHosts() >= this.config.maxPoolHosts) {
      throw new Error(
        `Container host pool "${this.config.poolId}" has reached capacity (maxPoolHosts=${this.config.maxPoolHosts}, maxSingleContainersPerHost=${this.config.maxSingleContainersPerHost}).`,
      );
    }

    const hostKey = this.nextHostKey('single');
    const created = await this.driver.provisionWarmHost({
      poolId: this.config.poolId,
      hostKey,
      role: 'shared_single',
      infrastructure: this.config.infrastructure,
      metadata: this.buildHostMetadata(hostKey, 'shared_single'),
    });
    const hostRecord: ContainerHostRecord = {
      ...created,
      state: 'shared_single',
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedHostPorts: {},
      attachedZonePorts: {},
      lastUsedAt: this.clock().toISOString(),
    };
    this.hosts.set(hostRecord.hostKey, hostRecord);
    return hostRecord;
  }

  private async resolveParentInterfaceName(
    host: ContainerHostRecord,
    hint: string | undefined,
    attached: AttachedInterfaceResult,
  ): Promise<string> {
    if (hint?.trim()) return hint.trim();
    if (this.driver.prepareIpvlanParentByMac && attached.macAddress) {
      const resolved = await this.driver.prepareIpvlanParentByMac(host, attached.macAddress);
      if (resolved?.trim()) return resolved.trim();
    }
    if (attached.linuxInterfaceName?.trim()) return attached.linuxInterfaceName.trim();
    throw new Error(
      `Unable to resolve Linux parent interface name by MAC for host "${host.hostKey}" port "${attached.portId}" (MAC ${attached.macAddress || 'unknown'}).`,
    );
  }

  private async rollbackRangeLease(context: {
    host: ContainerHostRecord;
    client: DockerMtlsClientLike;
    createdContainerIds: string[];
    nftablesPolicies: PlannedContainerNftablesPolicy[];
    createdDockerNetworkIds: string[];
    attachedPortIds: string[];
  }): Promise<void> {
    for (const containerId of [...context.createdContainerIds].reverse()) {
      await this.safeIgnoreNotFound(() =>
        context.client.removeContainer(containerId, { force: true, removeVolumes: true }),
      );
    }
    if (this.driver.removeContainerNftables && context.nftablesPolicies.length > 0) {
      await this.safeIgnoreNotFound(() =>
        this.driver.removeContainerNftables!(context.host, context.nftablesPolicies),
      );
    }
    for (const networkId of [...context.createdDockerNetworkIds].reverse()) {
      await this.safeIgnoreNotFound(() => context.client.removeNetwork(networkId));
    }
    // Redline #6: Rollback detaches OpenTofu-owned ports without deleting them!
    for (const portId of [...context.attachedPortIds].reverse()) {
      await this.safeIgnoreNotFound(() => this.driver.detachPortFromHost(context.host.instanceId, portId));
    }
    await this.safeIgnoreNotFound(() => this.driver.destroyHost(context.host));
    context.host.state = 'destroyed';
    context.host.leasedRangeInstanceId = null;
    context.host.attachedZonePorts = {};
    this.hosts.delete(context.host.hostKey);
  }

  private buildHostMetadata(hostKey: string, role: 'warm' | 'shared_single' | 'dedicated'): Record<string, string> {
    return {
      CreatedBy: 'cyber-range-platform',
      ContainerHostPoolId: this.config.poolId,
      ContainerHostKey: hostKey,
      ContainerHostRole: role,
      PlatformResourceType: 'container-host',
    };
  }

  private resolveDeployment(ref: ContainerNodeReference): {
    deployment: ManagedContainerDeployment;
    host: ContainerHostRecord;
    client: DockerMtlsClientLike;
  } {
    const single = this.singleDeployments.get(ref.instanceId);
    if (single && (!ref.nodeKey || single.nodeKey === ref.nodeKey)) {
      const host = this.requireHost(single.hostKey);
      return { deployment: single, host, client: this.dockerClientFactory(host) };
    }

    const lease = this.rangeLeases.get(ref.instanceId);
    if (lease) {
      const nodeKey = ref.nodeKey ?? (lease.deployments.size === 1 ? [...lease.deployments.keys()][0] : undefined);
      if (!nodeKey) {
        throw new Error(`nodeKey is required to address a container within range instance "${ref.instanceId}".`);
      }
      const deployment = lease.deployments.get(nodeKey);
      if (!deployment) {
        throw new Error(`Container node "${nodeKey}" not found in range instance "${ref.instanceId}".`);
      }
      const host = this.requireHost(lease.hostKey);
      return { deployment, host, client: this.dockerClientFactory(host) };
    }

    throw new Error(`Container deployment not found for instance "${ref.instanceId}".`);
  }

  private qualifyRegistryRepo(targetRepo: string): string {
    const trimmed = targetRepo.trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed) {
      throw new Error('Snapshot targetRepo must not be empty.');
    }
    const firstSegment = trimmed.split('/')[0];
    const hasRegistryHost = firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost';
    if (hasRegistryHost || !this.config.privateRegistryUrl) {
      return trimmed;
    }
    const registryHost = this.config.privateRegistryUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    return `${registryHost}/${trimmed}`;
  }

  private async checkHostHealth(host: ContainerHostRecord): Promise<boolean> {
    try {
      const client = this.dockerClientFactory(host);
      return await client.ping();
    } catch {
      return false;
    }
  }

  private requireHost(hostKey: string): ContainerHostRecord {
    const host = this.hosts.get(hostKey);
    if (!host) {
      throw new Error(`Container host "${hostKey}" not found in pool "${this.config.poolId}".`);
    }
    return host;
  }

  private countByState(state: ContainerHostRecord['state']): number {
    let count = 0;
    for (const host of this.hosts.values()) {
      if (host.state === state) count += 1;
    }
    return count;
  }

  private countActiveHosts(): number {
    let count = 0;
    for (const host of this.hosts.values()) {
      if (host.state !== 'destroyed') count += 1;
    }
    return count;
  }

  private nextHostKey(prefix: string): string {
    this.hostSequence += 1;
    return `${this.config.poolId}-${prefix}-${String(this.hostSequence).padStart(3, '0')}`;
  }

  private cloneHost(host: ContainerHostRecord): ContainerHostRecord {
    return {
      ...host,
      activeSingleContainerIds: [...host.activeSingleContainerIds],
      allocatedHostPorts: { ...(host.allocatedHostPorts ?? {}) },
      attachedZonePorts: { ...host.attachedZonePorts },
    };
  }

  private async safeIgnoreNotFound(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch {
      // Best-effort cleanup during teardown or rollback.
    }
  }
}
