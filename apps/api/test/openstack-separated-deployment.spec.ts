import type { OpenStackClient } from '../src/admin/openstack-client';
import { ContainerHostPoolService } from '../src/container-runtime/container-host-pool.service';
import type {
  ContainerHostRecord,
  PoolInfrastructureContract,
} from '../src/container-runtime/container-runtime.types';
import { HostBootstrapTokenService } from '../src/container-runtime/host-bootstrap-token.service';
import { RealOpenStackContainerHostDriver } from '../src/container-runtime/openstack-container-host-driver';

const DUMMY_CA_CERT = '-----BEGIN CERTIFICATE-----\nMIIB_TEST_CA\n-----END CERTIFICATE-----';
const DUMMY_SERVER_CERT = '-----BEGIN CERTIFICATE-----\nMIIB_TEST_SRV\n-----END CERTIFICATE-----';
const DUMMY_SERVER_KEY = '-----BEGIN PRIVATE KEY-----\nMIIB_TEST_KEY\n-----END PRIVATE KEY-----';

describe('OpenStack separated-deployment (externalPlatformMode) container host driver', () => {
  const baseInfra: PoolInfrastructureContract = {
    poolId: 'pool-sep-1',
    resourceNamePrefix: 'cr-sep',
    managementNetworkId: 'net-mgmt',
    managementSubnetId: 'sub-mgmt',
    managementSubnetCidr: '10.240.0.0/24',
    managementSecurityGroupId: 'sg-mgmt',
    dockerTlsPort: 2376,
    controlPlaneCidrs: ['10.211.55.0/24'],
    platformSourceCidrs: ['10.37.129.2/32'],
    bootstrapEndpointUrl: 'https://10.37.129.2:8443/internal/openstack/container-hosts/bootstrap-tls',
    dockerTlsCaCertPem: DUMMY_CA_CERT,
    goldenImageId: 'img-golden-1',
    flavorName: 'cr.2c4g',
    externalPlatformMode: true,
    externalNetworkId: 'net-public-ext',
    privateRegistryEndpoint: '10.37.129.2:5050',
    privateRegistryCaCertPem: DUMMY_CA_CERT,
  };

  it('rejects wildcard 0.0.0.0/0 in platformSourceCidrs when externalPlatformMode is enabled', async () => {
    const driver = new RealOpenStackContainerHostDriver(undefined, async () => ({}) as OpenStackClient);
    await expect(
      driver.provisionWarmHost({
        poolId: 'pool-sep-1',
        hostKey: 'chost-1',
        role: 'shared_single',
        dockerMtu: 1450,
        usernsRemapRequired: true,
        metadata: {},
        infrastructure: {
          ...baseInfra,
          platformSourceCidrs: ['0.0.0.0/0'],
        },
      }),
    ).rejects.toThrow(/0\.0\.0\.0\/0/);
  });

  it('binds a Neutron Floating IP, sets dockerEndpoint & bootstrap expectedManagementIp to FIP, injects Registry CA, and releases FIP on destroy', async () => {
    const createPort = jest.fn().mockResolvedValue({
      id: 'port-mgmt-1',
      fixedIps: [{ ipAddress: '10.240.0.10', subnetId: 'sub-mgmt' }],
    });
    const createFloatingIp = jest.fn().mockResolvedValue({
      id: 'fip-1',
      floatingIpAddress: '10.37.129.155',
      fixedIpAddress: '10.240.0.10',
      portId: 'port-mgmt-1',
      status: 'ACTIVE',
    });
    const listFlavors = jest.fn().mockResolvedValue([
      { id: '02ccfba4-4e56-4041-ba84-5e4b851a4476', name: 'cr.2c4g', vcpus: 2, ram: 4096, disk: 40 },
    ]);
    const createServer = jest.fn().mockResolvedValue({ id: 'srv-chost-1' });
    const getServer = jest.fn().mockResolvedValue({
      id: 'srv-chost-1',
      status: 'ACTIVE',
      availabilityZone: 'nova',
    });
    const deleteServer = jest.fn().mockResolvedValue(undefined);
    const deleteFloatingIp = jest.fn().mockResolvedValue(undefined);
    const deletePort = jest.fn().mockResolvedValue(undefined);

    const mockClient = {
      listFlavors,
      createPort,
      createFloatingIp,
      createServer,
      getServer,
      deleteServer,
      deleteFloatingIp,
      deletePort,
    } as unknown as OpenStackClient;

    const bootstrapTokens = new HostBootstrapTokenService({
      tokenSecret: 'separated-deployment-bootstrap-secret-0123456789',
    });
    const issueSpy = jest.spyOn(bootstrapTokens, 'issueBootstrapTokenAsync');

    const driver = new RealOpenStackContainerHostDriver(
      undefined,
      async () => mockClient,
      bootstrapTokens,
      { pollIntervalMs: 1, maxWaitMs: 1000 },
    );

    const host = await driver.provisionWarmHost({
      poolId: 'pool-sep-1',
      hostKey: 'chost-1',
      role: 'shared_single',
      dockerMtu: 1450,
      usernsRemapRequired: true,
      metadata: {},
      bootstrapServerCertPem: DUMMY_SERVER_CERT,
      bootstrapServerKeyPem: DUMMY_SERVER_KEY,
      infrastructure: baseInfra,
    });

    expect(createFloatingIp).toHaveBeenCalledWith(
      expect.objectContaining({
        floatingNetworkId: 'net-public-ext',
        portId: 'port-mgmt-1',
        fixedIpAddress: '10.240.0.10',
      }),
      undefined,
    );
    expect(host.managementIp).toBe('10.240.0.10');
    expect(host.managementFloatingIp).toBe('10.37.129.155');
    expect(host.managementFloatingIpId).toBe('fip-1');
    expect(host.dockerEndpoint).toBe('https://10.37.129.155:2376');
    expect(issueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedManagementIp: '10.37.129.155',
      }),
    );

    // Verify flavorName was resolved to real Nova flavor UUID before calling createServer
    expect(listFlavors).toHaveBeenCalledTimes(1);
    expect(createServer).toHaveBeenCalledWith(
      expect.objectContaining({
        flavorRef: '02ccfba4-4e56-4041-ba84-5e4b851a4476',
      }),
      undefined,
    );

    // Verify user_data injects Registry CA cert, merges BOTH controlPlaneCidrs & platformSourceCidrs into forbidden_targets, and NEVER contains a private key
    const serverCall = createServer.mock.calls[0][0] as { userDataBase64?: string };
    const decodedUserData = Buffer.from(serverCall.userDataBase64!, 'base64').toString('utf8');
    expect(decodedUserData).toContain('/etc/docker/certs.d/10.37.129.2:5050/ca.crt');
    expect(decodedUserData).toContain('/usr/local/share/ca-certificates/cyber-range-platform-ca.crt');
    expect(decodedUserData).not.toContain('PRIVATE KEY');
    const forbiddenBlock = decodedUserData.match(/set forbidden_targets \{[\s\S]*?\}/)?.[0] ?? '';
    expect(forbiddenBlock).toContain('10.211.55.0/24');
    expect(forbiddenBlock).toContain('10.37.129.2/32');
    expect(forbiddenBlock).toContain('169.254.169.254');

    await driver.destroyHost(host);
    expect(deleteServer).toHaveBeenCalledWith('srv-chost-1', expect.any(Object));
    expect(deleteFloatingIp).toHaveBeenCalledWith('fip-1', expect.any(Object));
    expect(deletePort).toHaveBeenCalledWith('port-mgmt-1', expect.any(Object));
  });

  it('routes single-container http_proxy upstream via managementFloatingIp in separated deployment', () => {
    const pool = new ContainerHostPoolService(
      {
        poolId: 'pool-sep-1',
        minWarmHosts: 0,
        maxPoolHosts: 4,
        idleTtlMs: 600_000,
        maxSingleContainersPerHost: 16,
        infrastructure: baseInfra,
      },
      {} as never,
      () => ({}) as never,
    );
    const host: ContainerHostRecord = {
      hostKey: 'chost-1',
      instanceId: 'srv-1',
      poolId: 'pool-sep-1',
      managementPortId: 'port-1',
      managementIp: '10.240.0.10',
      managementFloatingIp: '10.37.129.155',
      dockerEndpoint: 'https://10.37.129.155:2376',
      availabilityZone: 'nova',
      state: 'shared_single',
      usernsRemapEnabled: true,
      leasedRangeInstanceId: null,
      leasedSingleInstanceId: null,
      activeSingleContainerIds: [],
      allocatedProxyPorts: {},
      allocatedTcpForwardPorts: {},
      attachedZonePorts: {},
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      healthy: true,
    };

    const plan = (
      pool as unknown as {
        planSingleContainerExternalAccess: (
          host: ContainerHostRecord,
          singleInstanceId: string,
          ownerId: string,
          node: Record<string, unknown>,
        ) => {
          platformAllocatedPorts: Array<{ hostIp?: string; hostPort?: number }>;
          externalAccess: { mode: string; targetHostIp: string; upstreamUrl: string };
        };
      }
    ).planSingleContainerExternalAccess(host, 'single-ctr-1', 'user-1', {
      nodeKey: 'web',
      name: 'web',
      image: '10.37.129.2:5050/test:1',
      zoneKey: 'dmz',
      fixedIp: '172.30.0.2',
      subnetCidr: '172.30.0.0/24',
      publicAccess: { mode: 'http_proxy', containerPort: 8080 },
    });

    // Inside host VM, Docker binds the private management NIC IP
    expect(plan.platformAllocatedPorts[0].hostIp).toBe('10.240.0.10');
    // External Mac Caddy proxies to the container host's management Floating IP
    expect(plan.externalAccess.targetHostIp).toBe('10.37.129.155');
    expect(plan.externalAccess.upstreamUrl).toMatch(/^http:\/\/10\.37\.129\.155:\d+$/);
  });

  describe('Nova flavorRef resolution before createServer', () => {
    const simpleInfra: PoolInfrastructureContract = {
      ...baseInfra,
      externalPlatformMode: false,
      flavorId: undefined,
      flavorName: 'cr.2c2g',
    };

    function createStubClient(flavors: Array<{ id: string; name: string }>) {
      const listFlavors = jest.fn().mockResolvedValue(
        flavors.map((f) => ({ ...f, vcpus: 2, ram: 2048, disk: 20 })),
      );
      const createPort = jest.fn().mockResolvedValue({
        id: 'port-1',
        fixedIps: [{ ipAddress: '10.240.0.20', subnetId: 'sub-mgmt' }],
      });
      const createServer = jest.fn().mockResolvedValue({ id: 'srv-1' });
      const getServer = jest.fn().mockResolvedValue({ id: 'srv-1', status: 'ACTIVE', availabilityZone: 'nova' });
      return {
        listFlavors,
        createPort,
        createServer,
        getServer,
      };
    }

    it('resolves flavorName to matching Nova flavor UUID (checking id first, then name)', async () => {
      const client = createStubClient([
        { id: '02ccfba4-4e56-4041-ba84-5e4b851a4476', name: 'cr.2c2g' },
        { id: '11111111-2222-3333-4444-555555555555', name: 'cr.4c8g' },
      ]);
      const driver = new RealOpenStackContainerHostDriver(
        undefined,
        async () => client as unknown as OpenStackClient,
        undefined,
        { pollIntervalMs: 1, maxWaitMs: 1000 },
      );

      await driver.provisionWarmHost({
        poolId: 'pool-sep-1',
        hostKey: 'chost-name-resolve',
        role: 'warm',
        dockerMtu: 1450,
        usernsRemapRequired: true,
        metadata: {},
        infrastructure: simpleInfra,
      });

      expect(client.listFlavors).toHaveBeenCalledTimes(1);
      expect(client.createServer).toHaveBeenCalledWith(
        expect.objectContaining({ flavorRef: '02ccfba4-4e56-4041-ba84-5e4b851a4476' }),
        undefined,
      );
    });

    it('passes explicit flavorId directly to createServer without calling listFlavors', async () => {
      const client = createStubClient([]);
      const driver = new RealOpenStackContainerHostDriver(
        undefined,
        async () => client as unknown as OpenStackClient,
        undefined,
        { pollIntervalMs: 1, maxWaitMs: 1000 },
      );

      await driver.provisionWarmHost({
        poolId: 'pool-sep-1',
        hostKey: 'chost-explicit-id',
        role: 'warm',
        flavorId: 'explicit-flavor-uuid-9999',
        flavorName: 'cr.2c2g',
        dockerMtu: 1450,
        usernsRemapRequired: true,
        metadata: {},
        infrastructure: simpleInfra,
      });

      expect(client.listFlavors).not.toHaveBeenCalled();
      expect(client.createServer).toHaveBeenCalledWith(
        expect.objectContaining({ flavorRef: 'explicit-flavor-uuid-9999' }),
        undefined,
      );
    });

    it('throws a clear error with available flavor summary when flavorName is not found and never allocates port/server', async () => {
      const client = createStubClient([
        { id: '02ccfba4-4e56-4041-ba84-5e4b851a4476', name: 'cr.2c2g' },
        { id: '11111111-2222-3333-4444-555555555555', name: 'cr.4c8g' },
      ]);
      const driver = new RealOpenStackContainerHostDriver(
        undefined,
        async () => client as unknown as OpenStackClient,
        undefined,
        { pollIntervalMs: 1, maxWaitMs: 1000 },
      );

      await expect(
        driver.provisionWarmHost({
          poolId: 'pool-sep-1',
          hostKey: 'chost-missing-flavor',
          role: 'warm',
          flavorName: 'cr.99c99g',
          dockerMtu: 1450,
          usernsRemapRequired: true,
          metadata: {},
          infrastructure: simpleInfra,
        }),
      ).rejects.toThrow(/cr\.99c99g.*cr\.2c2g \(02ccfba4-4e56-4041-ba84-5e4b851a4476\)/);

      expect(client.listFlavors).toHaveBeenCalledTimes(1);
      expect(client.createPort).not.toHaveBeenCalled();
      expect(client.createServer).not.toHaveBeenCalled();
    });
  });
});
