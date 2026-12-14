import { Injectable, Logger, Optional } from '@nestjs/common';

import { createOpenStackClient } from '../admin/openstack-account-client';
import type { OpenStackClient } from '../admin/openstack-client';
import { SystemConfigService } from '../admin/system-config.service';
import type {
  AttachedInterfaceResult,
  OpenStackContainerHostDriver,
  ProvisionWarmHostRequest,
} from './container-host-pool.service';
import type { ContainerHostRecord } from './container-runtime.types';
import {
  assertNoPrivateKeyInCloudInit,
  HostBootstrapTokenService,
} from './host-bootstrap-token.service';

const DEFAULT_SERVER_ACTIVE_POLL_INTERVAL_MS = 2_000;
const DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS = 180_000;

export interface RealOpenStackContainerHostDriverOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
}

function buildContainerHostCloudInitUserData(input: {
  poolId: string;
  hostKey: string;
  bootstrapEndpointUrl: string;
  bootstrapToken: string;
  dockerTlsCaCertPem: string;
  dockerTlsPort: number;
  dockerMtu: number;
  usernsRemapRequired: boolean;
}): string {
  const indentedCa = input.dockerTlsCaCertPem
    .trim()
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');
  return [
    '#cloud-config',
    'write_files:',
    '  - path: /etc/docker/certs.d/ca.pem',
    '    permissions: "0644"',
    '    content: |',
    indentedCa,
    '  - path: /run/cyber-range-bootstrap.env',
    '    permissions: "0600"',
    '    content: |',
    `      BOOTSTRAP_ENDPOINT_URL="${input.bootstrapEndpointUrl}"`,
    `      BOOTSTRAP_POOL_ID="${input.poolId}"`,
    `      BOOTSTRAP_HOST_KEY="${input.hostKey}"`,
    `      BOOTSTRAP_TOKEN="${input.bootstrapToken}"`,
    `      DOCKER_TLS_PORT="${input.dockerTlsPort}"`,
    `      DOCKER_MTU="${input.dockerMtu}"`,
    `      DOCKER_USERNS_REMAP="${input.usernsRemapRequired ? 'true' : 'false'}"`,
    'runcmd:',
    '  - [ "/usr/local/bin/cyber-range-bootstrap-docker-tls.sh" ]',
    '',
  ].join('\n');
}

@Injectable()
export class RealOpenStackContainerHostDriver implements OpenStackContainerHostDriver {
  private readonly logger = new Logger(RealOpenStackContainerHostDriver.name);
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;

  constructor(
    @Optional() private readonly systemConfig?: SystemConfigService,
    @Optional() private readonly clientOverride?: () => Promise<OpenStackClient>,
    @Optional() private readonly bootstrapTokens?: HostBootstrapTokenService,
    @Optional() options?: RealOpenStackContainerHostDriverOptions,
  ) {
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_SERVER_ACTIVE_POLL_INTERVAL_MS;
    this.maxWaitMs = options?.maxWaitMs ?? DEFAULT_SERVER_ACTIVE_MAX_WAIT_MS;
  }

  private async resolveClient(): Promise<{ client: OpenStackClient; regionId?: string }> {
    if (this.clientOverride) {
      return { client: await this.clientOverride() };
    }
    if (!this.systemConfig) {
      throw new Error('SystemConfigService is required for OpenStack container host provisioning.');
    }
    const account = await this.systemConfig.getExecutionAccountContext();
    if (account.provider !== 'openstack') {
      throw new Error(`Container host driver requires an OpenStack account context (got ${account.provider}).`);
    }
    return {
      client: createOpenStackClient(account),
      regionId: account.defaultRegion,
    };
  }

  async provisionWarmHost(request: ProvisionWarmHostRequest): Promise<ContainerHostRecord> {
    const infra = request.infrastructure;
    if (!infra) {
      throw new Error('PoolInfrastructureContract is required to provision a real OpenStack container host VM.');
    }
    if (!infra.goldenImageId?.trim()) {
      throw new Error('PoolInfrastructureContract.goldenImageId is required to boot a container host VM.');
    }
    const flavorRef =
      request.flavorId?.trim() ||
      request.flavorName?.trim() ||
      infra.flavorId?.trim() ||
      infra.flavorName?.trim();
    if (!flavorRef) {
      throw new Error('PoolInfrastructureContract.flavorId or flavorName is required to boot a container host VM.');
    }

    const { client, regionId } = await this.resolveClient();
    const mgmtPort = await client.createPort(
      {
        name: `${infra.resourceNamePrefix}-${request.hostKey}-mgmt`.slice(0, 64),
        networkId: infra.managementNetworkId,
        subnetId: infra.managementSubnetId,
        securityGroups: [infra.managementSecurityGroupId],
        description: `ContainerHostPool=${request.poolId} HostKey=${request.hostKey} Role=${request.role}`,
      },
      regionId,
    );

    const managementIp = mgmtPort.fixedIps[0]?.ipAddress ?? '';
    if (!managementIp) {
      await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
      throw new Error(`Neutron management port ${mgmtPort.id} did not allocate an IPv4 address.`);
    }

    const metadata: Record<string, string> = {
      PlatformManaged: 'true',
      CreatedBy: 'cyber-range-platform',
      CloudProvider: 'openstack',
      PlatformResourceType: 'container_host',
      ContainerHostPoolId: request.poolId,
      ContainerHostKey: request.hostKey,
      ContainerHostRole: request.role,
      UsernsRemapEnabled: request.usernsRemapRequired ? 'true' : 'false',
      ...request.metadata,
    };

    let userDataBase64: string | undefined;
    if (request.userData) {
      assertNoPrivateKeyInCloudInit(request.userData);
      userDataBase64 = Buffer.from(request.userData, 'utf8').toString('base64');
    } else if (
      this.bootstrapTokens &&
      infra.bootstrapEndpointUrl?.trim() &&
      request.bootstrapServerCertPem &&
      request.bootstrapServerKeyPem
    ) {
      const issued = await this.bootstrapTokens.issueBootstrapTokenAsync({
        poolId: request.poolId,
        hostKey: request.hostKey,
        hostRole: request.role,
        serverCertPem: request.bootstrapServerCertPem,
        serverKeyPem: request.bootstrapServerKeyPem,
        expectedManagementIp: managementIp,
      });
      const userData = buildContainerHostCloudInitUserData({
        poolId: request.poolId,
        hostKey: request.hostKey,
        bootstrapEndpointUrl: infra.bootstrapEndpointUrl.trim(),
        bootstrapToken: issued.token,
        dockerTlsCaCertPem: infra.dockerTlsCaCertPem || '',
        dockerTlsPort: infra.dockerTlsPort,
        dockerMtu: request.dockerMtu,
        usernsRemapRequired: request.usernsRemapRequired,
      });
      assertNoPrivateKeyInCloudInit(userData);
      userDataBase64 = Buffer.from(userData, 'utf8').toString('base64');
    }

    let serverId: string;
    try {
      const created = await client.createServer(
        {
          name: `${infra.resourceNamePrefix}-${request.hostKey}`.slice(0, 64),
          imageRef: infra.goldenImageId,
          flavorRef,
          availabilityZone: infra.availabilityZone,
          keyName: infra.keypairName ?? undefined,
          networks: [{ port: mgmtPort.id }],
          metadata,
          ...(userDataBase64 ? { userDataBase64, configDrive: true } : {}),
          schedulerHints: infra.serverGroupId ? { group: infra.serverGroupId } : undefined,
        },
        regionId,
      );
      serverId = created.id;
    } catch (error) {
      await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
      throw error;
    }

    const deadline = Date.now() + this.maxWaitMs;
    let resolvedAz = infra.availabilityZone ?? 'nova';
    let becameActive = false;
    while (Date.now() < deadline) {
      const server = await client.getServer(serverId, regionId);
      if (server) {
        if (server.availabilityZone) resolvedAz = server.availabilityZone;
        const status = server.status.toUpperCase();
        if (status === 'ACTIVE') {
          becameActive = true;
          break;
        }
        if (status === 'ERROR') {
          await client.deleteServer(serverId, { ignoreNotFound: true, regionId }).catch(() => undefined);
          await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
          throw new Error(
            `OpenStack container host VM ${serverId} entered ERROR state: ${server.fault?.message ?? 'unknown fault'}`,
          );
        }
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }

    if (!becameActive) {
      await client.deleteServer(serverId, { ignoreNotFound: true, regionId }).catch(() => undefined);
      await client.deletePort(mgmtPort.id, { ignoreNotFound: true, regionId }).catch(() => undefined);
      throw new Error(
        `OpenStack container host VM ${serverId} timed out waiting to reach ACTIVE state after ${this.maxWaitMs}ms and was cleaned up.`,
      );
    }

    const nowIso = new Date().toISOString();
    return {
      hostKey: request.hostKey,
      instanceId: serverId,
      poolId: request.poolId,
      ...(request.flavorTierKey ? { flavorTierKey: request.flavorTierKey } : {}),
      managementPortId: mgmtPort.id,
      managementIp,
      managementFloatingIp: null,
      dockerEndpoint: `https://${managementIp}:${infra.dockerTlsPort}`,
      availabilityZone: resolvedAz,
      state: request.role === 'shared_single' ? 'shared_single' : 'warm',
      usernsRemapEnabled: request.usernsRemapRequired,
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      createdAt: nowIso,
      lastUsedAt: nowIso,
      healthy: true,
    };
  }

  async destroyHost(host: ContainerHostRecord): Promise<void> {
    const { client, regionId } = await this.resolveClient();
    await client.deleteServer(host.instanceId, { ignoreNotFound: true, regionId });
    if (host.managementPortId) {
      await client
        .deletePort(host.managementPortId, { ignoreNotFound: true, regionId })
        .catch((error) => {
          this.logger.warn(
            `Best-effort delete of container host management port ${host.managementPortId} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }
  }

  async attachPortToHost(instanceId: string, portId: string): Promise<AttachedInterfaceResult> {
    const { client, regionId } = await this.resolveClient();
    const attached = await client.attachServerInterface(instanceId, portId, regionId);
    return {
      portId: attached.portId,
      macAddress: attached.macAddr,
    };
  }

  async detachPortFromHost(instanceId: string, portId: string): Promise<void> {
    const { client, regionId } = await this.resolveClient();
    await client.detachServerInterface(instanceId, portId, { ignoreNotFound: true, regionId });
  }
}
