import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import {
  ResourceAlertReclaimer,
  type OpenStackContainerCleanupHook,
} from '../src/admin/resource-alert-reclaimer';
import { ResourcePatrolCloudClient } from '../src/admin/resource-patrol-cloud-client';
import { ResourcePatrolRepository } from '../src/admin/resource-patrol.repository';
import { patrolResourceIdentities, patrolResourceKey } from '../src/admin/resource-patrol-inventory';
import { isProtectedOpenStackContainerHost } from '../src/admin/openstack-account-client';
import {
  probeOpenStackWorkspaceHealth,
  resolveOpenStackQuotaThreshold,
} from '../src/admin/openstack-health-patrol';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { createPrismaStub } from './support/prisma-stub';
import { createMemoryResourcePatrolRepository } from './support/create-memory-resource-patrol-repository';
import {
  jsonResponse,
  makeKeystoneTokenResponse,
  makeOpenStackAccount,
  OS_IDS,
} from './support/openstack-harness';

const AUTH_URL = 'https://keystone.patrol.local:5000/v3';
const {
  projectId: PROJECT_ID,
  serverId: SERVER_ID,
  volumeId: VOLUME_ID,
  netId: NET_ID,
  subnetId: SUBNET_ID,
  sgId: SG_ID,
  routerId: ROUTER_ID,
  fipId: FIP_ID,
  portId: NORMAL_PORT_ID,
  dnatId: PF_ID,
  imageId: SHELVED_IMAGE_ID,
} = OS_IDS;
const OTHER_PROJECT_ID = '99999999-bbbb-4999-8999-999999999999';
const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);
const CONTAINER_HOST_IDLE_ID = '22222222-2222-4222-8222-aaaaaaaaaaaa';
const NET_FOREIGN_ID = '44444444-4444-4444-8444-444444444442';
const RESERVED_PORT_ID = '66666666-6666-4666-8666-666666666662';
const HOTPLUG_PORT_ID = '66666666-6666-4666-8666-666666666663';
const AUTO_PORT_ID = '66666666-6666-4666-8666-666666666660';
const ROUTER_IFACE_ID = `${ROUTER_ID}:${SUBNET_ID}`;
const DNAT_ID = `${FIP_ID}:${PF_ID}`;

const SCOPE = { cloudWorkspaceId: 'ws-os-patrol', provider: 'openstack' as const, accountUid: ACCOUNT_UID };
const ADMIN_USER: any = { id: 'mgr-1', role: 'admin', username: 'mgr', isPlatformManager: true };

const makeAccount = () =>
  makeOpenStackAccount({
    cloudAccountContextId: 'ctx-os-patrol',
    accountUid: ACCOUNT_UID,
    providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID },
  });
const makeAuth = (includeSwift = false) =>
  makeKeystoneTokenResponse({
    projectId: PROJECT_ID,
    endpoints: {
      compute: 'https://nova.patrol.local:8774/v2.1',
      network: 'https://neutron.patrol.local:9696',
      image: 'https://glance.patrol.local:9292',
      volumev3: `https://cinder.patrol.local:8776/v3/${PROJECT_ID}`,
      ...(includeSwift ? { 'object-store': `https://swift.patrol.local:8080/v1/AUTH_${PROJECT_ID}` } : {}),
    },
  });

describe('OpenStack orphan patrol (#17/#18), reverse-order reclaimer, unverified orphans & #20 health patrol', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => clearOpenStackTokenCache());
  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('scans OpenStack orphans (incl. container reserved/hotplug ports), protects idle container hosts & *-shelved images, and enforces fail-closed protection', async () => {
    expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1' })).toBe(true);
    expect(
      isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1', RangeInstanceId: 'range-1' }),
    ).toBe(true);
    expect(
      isProtectedOpenStackContainerHost({
        ContainerHostPoolId: 'pool-1',
        RangeInstanceId: 'range-1',
        ContainerHostDecommissioned: 'false',
      }),
    ).toBe(true);
    expect(
      isProtectedOpenStackContainerHost({
        ContainerHostPoolId: 'pool-1',
        RangeInstanceId: 'range-1',
        ContainerHostDecommissioned: 'true',
        ContainerHostPoolState: 'idle',
      }),
    ).toBe(true);
    expect(
      isProtectedOpenStackContainerHost({
        ContainerHostPoolId: 'pool-1',
        RangeInstanceId: 'range-1',
        ContainerHostDecommissioned: 'true',
        ContainerHostActiveLease: 'true',
      }),
    ).toBe(true);
    expect(
      isProtectedOpenStackContainerHost({
        ContainerHostPoolId: 'pool-1',
        ContainerHostDecommissioned: 'true',
      }),
    ).toBe(true);
    expect(
      isProtectedOpenStackContainerHost({
        ContainerHostPoolId: 'pool-1',
        RangeInstanceId: 'range-1',
        ContainerHostDecommissioned: 'true',
      }),
    ).toBe(false);
    expect(isProtectedOpenStackContainerHost({ RangeInstanceId: 'range-1' })).toBe(false);

    await runInCloudWorkspace(SCOPE, async () => {
      const { prisma } = createPrismaStub();
      const account = makeAccount();
      const destroyed = await prisma.rangeInstance.create({
        data: {
          name: 'destroyed-os-range',
          status: 'destroyed',
          cloudProvider: 'openstack',
          resourceSummary: {
            mode: 'opentofu',
            executionContext: {
              provider: 'openstack',
              cloudAccountContextId: account.cloudAccountContextId!,
              cloudAccountUid: ACCOUNT_UID,
              regionId: 'RegionOne',
              zoneId: 'nova',
            },
          },
        },
      });

      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/tokens')) return makeAuth();
        if (url.includes('/servers/detail')) {
          return jsonResponse({
            servers: [
              {
                id: SERVER_ID,
                name: 'orphan-vm',
                status: 'ACTIVE',
                addresses: {},
                metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: destroyed.id },
              },
              {
                id: CONTAINER_HOST_IDLE_ID,
                name: 'container-host-warm-1',
                status: 'ACTIVE',
                addresses: {},
                metadata: {
                  CreatedBy: 'cyber-range-platform',
                  ContainerHostPoolId: 'pool-warm-1',
                  ContainerHostPoolState: 'idle',
                  RangeInstanceId: destroyed.id,
                },
              },
            ],
          });
        }
        if (url.includes('/volumes/detail'))
          return jsonResponse({
            volumes: [
              {
                id: VOLUME_ID,
                name: 'orphan-vol',
                status: 'available',
                size: 40,
                bootable: true,
                attachments: [],
                metadata: { RangeInstanceId: destroyed.id },
              },
            ],
          });
        if (url.includes('/v2.0/ports')) {
          return jsonResponse({
            ports: [
              {
                id: RESERVED_PORT_ID,
                name: 'container-reserved-port',
                network_id: NET_ID,
                status: 'DOWN',
                fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.50.0.20' }],
                security_groups: [SG_ID],
                tags: [`RangeInstanceId=${destroyed.id}`, 'ContainerReserved=true'],
              },
              {
                id: HOTPLUG_PORT_ID,
                name: 'container-hotplug-port',
                network_id: NET_ID,
                status: 'ACTIVE',
                device_id: CONTAINER_HOST_IDLE_ID,
                device_owner: 'compute:nova',
                fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.50.0.21' }],
                security_groups: [SG_ID],
                tags: [`RangeInstanceId=${destroyed.id}`, 'ContainerHotplugPort=true'],
              },
            ],
          });
        }
        if (url.includes('/v2.1/limits'))
          return jsonResponse({
            limits: {
              absolute: {
                maxTotalCores: 100,
                totalCoresUsed: 20,
                maxTotalRAMSize: 102400,
                totalRAMUsed: 20480,
                maxTotalInstances: 50,
                totalInstancesUsed: 10,
              },
            },
          });
        if (url.includes('cinder.patrol.local') && url.endsWith('/limits'))
          return jsonResponse({
            limits: {
              absolute: {
                maxTotalVolumeGigabytes: 1000,
                totalGigabytesUsed: 200,
                maxTotalVolumes: 50,
                totalVolumesUsed: 10,
              },
            },
          });
        if (url.endsWith(`/v2/images/${SHELVED_IMAGE_ID}`) && method === 'GET')
          return jsonResponse({ id: SHELVED_IMAGE_ID, name: 'vm-1-shelved', status: 'active' });
        if (url.includes('/v2/images')) return jsonResponse({ images: [] });
        return jsonResponse({ networks: [], subnets: [], security_groups: [], routers: [], floatingips: [] });
      }) as typeof fetch;

      const cloud = new ResourcePatrolCloudClient();
      const observed = await cloud.inspect(account, []);
      expect(observed.find((r) => r.id === RESERVED_PORT_ID)?.raw.containerPortKind).toBe('reserved');
      expect(observed.find((r) => r.id === HOTPLUG_PORT_ID)?.raw.containerPortKind).toBe('hotplug');
      expect(observed.find((r) => r.id === CONTAINER_HOST_IDLE_ID)?.raw.protectedContainerHost).toBe(true);

      const store = createMemoryResourcePatrolRepository(prisma, {
        ...SCOPE,
        managerUserId: 'mgr-1',
        cloudAccountContextId: account.cloudAccountContextId!,
      });
      await store.setManager('mgr-1');
      const alertsSvc = new ResourceAlertsService(
        prisma,
        {
          runInWorkspace: async (_id: string, work: () => Promise<unknown>) =>
            runInCloudWorkspace(SCOPE, work),
          getExecutionAccountContext: jest.fn(async () => account),
        } as any,
        store,
        cloud,
      );
      expect('error' in (await alertsSvc.scanCurrent())).toBe(false);

      const alertedIds = store.alerts.map((a) => a.resourceId);
      expect(alertedIds).toEqual(
        expect.arrayContaining([SERVER_ID, VOLUME_ID, RESERVED_PORT_ID, HOTPLUG_PORT_ID]),
      );
      expect(alertedIds).not.toContain(CONTAINER_HOST_IDLE_ID);
      await expect(
        cloud.mutateOpenStack(account, 'deleteImage', { imageId: SHELVED_IMAGE_ID }),
      ).rejects.toThrow('SHELVED_IMAGE_PROTECTED');
    });
  });

  it('executes strict reverse-dependency OpenStack reclaim order, blocks cross-instance tampering, and logs container cleanup step', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const { prisma } = createPrismaStub();
      const account = makeAccount();
      const context = {
        provider: 'openstack' as const,
        cloudAccountUid: ACCOUNT_UID,
        cloudAccountContextId: account.cloudAccountContextId!,
        regionId: 'RegionOne',
        zoneId: 'nova',
      };
      const row = await prisma.rangeInstance.create({
        data: { name: 'os-reclaim-target', status: 'destroyed', cloudProvider: 'openstack' },
      });
      const sourceJob = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: row.id,
          jobType: 'create',
          triggeredBy: 'admin',
          status: 'failed',
          startedAt: new Date(),
        },
      });
      const summary = {
        mode: 'opentofu' as const,
        executionContext: context,
        vpcId: NET_ID,
        subnetIds: { dmz: SUBNET_ID },
        securityGroupIds: { sg: SG_ID },
        hostIds: { web: SERVER_ID },
        systemDiskIds: { web: VOLUME_ID },
        secondaryNetworkInterfaceIds: {
          normal: NORMAL_PORT_ID,
          reserved: RESERVED_PORT_ID,
          hotplug: HOTPLUG_PORT_ID,
        },
        natGatewayIds: { router: ROUTER_ID },
        routeTableIds: { iface: ROUTER_IFACE_ID },
        eipAllocationIds: { fip: FIP_ID },
        dnatEntryIds: { pf: DNAT_ID },
      };
      await prisma.provisionJobStepLog.create({
        data: {
          jobId: sourceJob.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: row.id,
            executionContext: context,
            resources: summary,
          }),
        },
      });

      const resources = patrolResourceIdentities(summary);
      const creationProofs = Object.fromEntries(resources.map((r) => [patrolResourceKey(r), sourceJob.id]));
      const reclaimJob = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: row.id,
          jobType: 'destroy',
          triggeredBy: 'resource-alert:admin',
          status: 'running',
          startedAt: new Date(),
          topologySnapshot: {
            resourceAlertPlan: {
              version: 1,
              mode: 'confirmed_inventory',
              cloudWorkspaceId: SCOPE.cloudWorkspaceId,
              alertId: 'alert-os-1',
              provider: 'openstack',
              accountUid: ACCOUNT_UID,
              regionId: 'RegionOne',
              ownerUserId: null,
              executionContext: context,
              resources,
              creationProofs,
              planDigest: 'b'.repeat(64),
            },
          } as any,
        },
      });
      const instance = await prisma.rangeInstance.update({
        where: { id: row.id },
        data: { status: 'destroying', lastJobId: reclaimJob.id, resourceSummary: summary },
      });

      const baseTags = {
        CreatedBy: 'cyber-range-platform',
        RangeInstanceId: instance.id,
        CloudWorkspaceId: SCOPE.cloudWorkspaceId,
        CloudAccountUid: ACCOUNT_UID,
        CloudAccountContextId: context.cloudAccountContextId,
      };
      const mkObs = (type: string, id: string, extra: Record<string, unknown> = {}) =>
        [
          `${type}:${id}`,
          {
            type,
            id,
            tags: baseTags,
            parentId: null,
            attachedInstanceId: null,
            systemDisk: false,
            raw: {},
            ...extra,
          },
        ] as const;
      const state = new Map<string, any>([
        mkObs('dnat_entry', DNAT_ID, {
          parentId: FIP_ID,
          raw: { floatingIpId: FIP_ID, portForwardingId: PF_ID, InternalIp: '10.50.0.10' },
        }),
        mkObs('eip', FIP_ID, { parentId: ROUTER_ID, attachedInstanceId: NORMAL_PORT_ID }),
        mkObs('ecs', SERVER_ID),
        mkObs('eni', NORMAL_PORT_ID, {
          parentId: NET_ID,
          attachedInstanceId: SERVER_ID,
          isPrimary: false,
          raw: { containerPortKind: null },
        }),
        mkObs('eni', RESERVED_PORT_ID, {
          tags: { ...baseTags, ContainerReserved: 'true' },
          parentId: NET_ID,
          isPrimary: false,
          raw: { containerPortKind: 'reserved' },
        }),
        mkObs('eni', HOTPLUG_PORT_ID, {
          tags: { ...baseTags, ContainerHotplugPort: 'true' },
          parentId: NET_ID,
          attachedInstanceId: CONTAINER_HOST_IDLE_ID,
          isPrimary: false,
          raw: { containerPortKind: 'hotplug' },
        }),
        mkObs('route_table', ROUTER_IFACE_ID, {
          parentId: ROUTER_ID,
          raw: { routerId: ROUTER_ID, subnetId: SUBNET_ID },
        }),
        mkObs('nat_gateway', ROUTER_ID),
        mkObs('vswitch', SUBNET_ID, { parentId: NET_ID }),
        mkObs('vpc', NET_ID),
        mkObs('security_group', SG_ID),
        mkObs('disk', VOLUME_ID, { systemDisk: true }),
      ]);
      const mutationLog: Array<{ action: string; id: string }> = [];
      const cloud = {
        verifyAccount: jest.fn(async () => undefined),
        inspect: jest.fn(async () => [...state.values()]),
        exact: jest.fn(async (_acc: any, ids: any[]) =>
          ids.map((id) => state.get(patrolResourceKey(id))).filter(Boolean),
        ),
        attachedDisks: jest.fn(async (_acc: any, hostId: string) =>
          [...state.values()].filter((r) => r.type === 'disk' && r.attachedInstanceId === hostId),
        ),
        attachedInterfaces: jest.fn(async (_acc: any, hostId: string) =>
          [...state.values()].filter((r) => r.type === 'eni' && r.attachedInstanceId === hostId),
        ),
        mutateOpenStack: jest.fn(async (_acc: any, action: string, p: Record<string, string | undefined>) => {
          const id =
            p.portForwardingId ??
            p.floatingIpId ??
            p.portId ??
            p.serverId ??
            p.subnetId ??
            p.routerId ??
            p.networkId ??
            p.securityGroupId ??
            p.volumeId ??
            '';
          mutationLog.push({ action, id });
          if (action === 'detachServerInterface') {
            const port = state.get(`eni:${p.portId}`);
            if (port) port.attachedInstanceId = null;
          } else if (action === 'deletePortForwarding') state.delete(`dnat_entry:${DNAT_ID}`);
          else if (action === 'deleteFloatingIp') state.delete(`eip:${p.floatingIpId}`);
          else if (action === 'deleteServer') {
            state.delete(`ecs:${p.serverId}`);
            const n = state.get(`eni:${NORMAL_PORT_ID}`);
            if (n && n.attachedInstanceId === p.serverId) n.attachedInstanceId = null;
          } else if (action === 'deletePort') state.delete(`eni:${p.portId}`);
          else if (action === 'removeRouterInterface') state.delete(`route_table:${ROUTER_IFACE_ID}`);
          else if (action === 'deleteRouter') state.delete(`nat_gateway:${p.routerId}`);
          else if (action === 'deleteSubnet') state.delete(`vswitch:${p.subnetId}`);
          else if (action === 'deleteNetwork') state.delete(`vpc:${p.networkId}`);
          else if (action === 'deleteSecurityGroup') state.delete(`security_group:${p.securityGroupId}`);
          else if (action === 'deleteVolume') state.delete(`disk:${p.volumeId}`);
          return { requestId: `openstack-${action}-ok` };
        }),
      };

      const alerts = createMemoryResourcePatrolRepository(prisma, SCOPE);
      alerts.alerts.push({
        id: 'alert-os-1',
        cloudWorkspaceId: SCOPE.cloudWorkspaceId,
        provider: 'openstack',
        accountUid: ACCOUNT_UID,
        regionId: 'RegionOne',
        type: 'ecs',
        resourceId: SERVER_ID,
        rangeInstanceId: instance.id,
        rangeName: instance.name,
        status: 'reclaiming',
        reason: 'orphan',
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
        evidenceSummary: { recordedInventory: true, sourceJobIds: [sourceJob.id], accountVerified: true },
        remainingResources: resources,
        errorSummary: null,
        jobId: reclaimJob.id,
        evidence: {},
        updatedAt: new Date(),
      });

      const reclaimer = new ResourceAlertReclaimer(
        prisma,
        { getExecutionAccountContext: jest.fn(async () => account) } as any,
        cloud as any,
        alerts,
      );
      jest.spyOn(reclaimer as any, 'pause').mockResolvedValue(undefined);

      state.get(`ecs:${SERVER_ID}`).tags = { ...baseTags, RangeInstanceId: 'other-range' };
      await expect(
        reclaimer.execute(reclaimJob as any, instance as any, async () => undefined),
      ).rejects.toThrow('preserved');
      expect(mutationLog).toHaveLength(0);

      state.get(`ecs:${SERVER_ID}`).tags = baseTags;
      alerts.alerts[0].status = 'reclaiming';
      await reclaimer.execute(reclaimJob as any, instance as any, async () => undefined);
      expect(state.size).toBe(0);
      expect(alerts.alerts[0].status).toBe('resolved');

      const actions = mutationLog.map((m) => m.action);
      const order = [
        'deletePortForwarding',
        'deleteFloatingIp',
        'detachServerInterface',
        'deleteServer',
        'deletePort',
        'removeRouterInterface',
        'deleteRouter',
        'deleteSubnet',
        'deleteNetwork',
        'deleteSecurityGroup',
        'deleteVolume',
      ];
      for (let i = 0; i < order.length - 1; i++) {
        const a = order[i] === 'deletePort' ? actions.lastIndexOf(order[i]) : actions.indexOf(order[i]);
        expect(a).toBeLessThan(actions.indexOf(order[i + 1]));
      }
      expect(mutationLog.some((m) => m.action === 'deleteServer' && m.id === CONTAINER_HOST_IDLE_ID)).toBe(
        false,
      );
      expect(mutationLog).toEqual(
        expect.arrayContaining([
          { action: 'detachServerInterface', id: HOTPLUG_PORT_ID },
          { action: 'deletePort', id: RESERVED_PORT_ID },
          { action: 'deletePort', id: HOTPLUG_PORT_ID },
        ]),
      );
      const stepLogs = await prisma.provisionJobStepLog.findMany({ where: { jobId: reclaimJob.id } });
      expect(stepLogs.some((s: any) => s.stepName === 'confirmed_inventory_container_cleanup')).toBe(true);
    });
  });

  it('reclaims FIP on auto-primary NIC, enforces project_id isolation, runs Step 0 hook, handles 404 attachedDisks, and lists/auto-resolves unverified orphans', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const { prisma } = createPrismaStub();
      const account = makeAccount();
      const ctx = {
        provider: 'openstack' as const,
        cloudAccountUid: ACCOUNT_UID,
        cloudAccountContextId: account.cloudAccountContextId!,
        regionId: 'RegionOne',
        zoneId: 'nova',
      };
      const row = await prisma.rangeInstance.create({
        data: { name: 'os-fip-auto-nic', status: 'destroyed', cloudProvider: 'openstack' },
      });
      const sourceJob = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: row.id,
          jobType: 'create',
          triggeredBy: 'u1',
          status: 'succeeded',
          startedAt: new Date(),
        },
      });
      const summary = {
        mode: 'opentofu' as const,
        executionContext: ctx,
        vpcId: NET_ID,
        hostIds: { web: SERVER_ID },
        eipAllocationIds: { fip: FIP_ID },
        secondaryNetworkInterfaceIds: { hotplug: HOTPLUG_PORT_ID },
      };
      await prisma.provisionJobStepLog.create({
        data: {
          jobId: sourceJob.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: row.id,
            executionContext: ctx,
            resources: {
              vpcId: NET_ID,
              hostIds: { web: SERVER_ID },
              eipAllocationIds: { fip: FIP_ID },
              secondaryNetworkInterfaceIds: { hotplug: HOTPLUG_PORT_ID },
            },
          }),
        },
      });
      await prisma.rangeInstance.update({
        where: { id: row.id },
        data: { lastJobId: sourceJob.id, resourceSummary: summary },
      });

      const alive = new Set([FIP_ID, SERVER_ID, AUTO_PORT_ID, HOTPLUG_PORT_ID, NET_ID]);
      let hotplugAttached = true;
      const neutronUrls: string[] = [];
      const events: string[] = [];
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/tokens')) return makeAuth();
        if (url.includes('neutron.patrol.local') && method === 'GET') neutronUrls.push(url);
        if (url.includes('/servers/detail'))
          return jsonResponse({
            servers: alive.has(SERVER_ID)
              ? [
                  {
                    id: SERVER_ID,
                    name: 'web',
                    status: 'ACTIVE',
                    addresses: {},
                    metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: row.id },
                  },
                ]
              : [],
          });
        if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'GET')
          return alive.has(SERVER_ID)
            ? jsonResponse({
                server: {
                  id: SERVER_ID,
                  name: 'web',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: row.id },
                },
              })
            : new Response('Not Found', { status: 404 });
        if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'DELETE') {
          events.push('deleteServer');
          alive.delete(SERVER_ID);
          alive.delete(AUTO_PORT_ID);
          return new Response(null, { status: 204 });
        }
        if (url.includes('/os-volume_attachments'))
          return alive.has(SERVER_ID)
            ? jsonResponse({ volumeAttachments: [] })
            : new Response('Not Found', { status: 404 });
        if (url.includes('/volumes/detail')) return jsonResponse({ volumes: [] });
        if (url.includes('/v2.0/networks') && method === 'GET')
          return jsonResponse({
            networks: alive.has(NET_ID)
              ? [
                  { id: NET_ID, name: 'net-a', project_id: PROJECT_ID, tags: [`RangeInstanceId=${row.id}`] },
                  {
                    id: NET_FOREIGN_ID,
                    name: 'foreign',
                    project_id: OTHER_PROJECT_ID,
                    tags: [`RangeInstanceId=${row.id}`],
                  },
                ]
              : [],
          });
        if (url.endsWith(`/v2.0/networks/${NET_ID}`) && method === 'DELETE') {
          events.push('deleteNetwork');
          alive.delete(NET_ID);
          return new Response(null, { status: 204 });
        }
        if (url.includes('/v2.0/ports') && method === 'GET') {
          const ports = [];
          if (alive.has(AUTO_PORT_ID))
            ports.push({
              id: AUTO_PORT_ID,
              name: 'auto',
              network_id: NET_ID,
              project_id: PROJECT_ID,
              device_id: SERVER_ID,
              device_owner: 'compute:nova',
              fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.0.0.5' }],
              security_groups: [SG_ID],
              tags: [],
            });
          if (alive.has(HOTPLUG_PORT_ID))
            ports.push({
              id: HOTPLUG_PORT_ID,
              name: 'hp',
              network_id: NET_ID,
              project_id: PROJECT_ID,
              device_id: hotplugAttached ? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' : '',
              device_owner: hotplugAttached ? 'compute:nova' : '',
              fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.0.0.6' }],
              security_groups: [SG_ID],
              tags: [`RangeInstanceId=${row.id}`, 'ContainerHotplugPort=true'],
            });
          return jsonResponse({ ports });
        }
        if (url.includes(`/os-interface/${HOTPLUG_PORT_ID}`) && method === 'DELETE') {
          events.push('detachHotplugPort');
          hotplugAttached = false;
          return new Response(null, { status: 202 });
        }
        if (url.endsWith(`/v2.0/ports/${HOTPLUG_PORT_ID}`) && method === 'DELETE') {
          events.push('deleteHotplugPort');
          alive.delete(HOTPLUG_PORT_ID);
          return new Response(null, { status: 204 });
        }
        if (url.includes('/v2.0/floatingips') && method === 'GET')
          return jsonResponse({
            floatingips: alive.has(FIP_ID)
              ? [
                  {
                    id: FIP_ID,
                    floating_ip_address: '203.0.113.88',
                    port_id: AUTO_PORT_ID,
                    project_id: PROJECT_ID,
                    status: 'ACTIVE',
                    tags: [`RangeInstanceId=${row.id}`],
                  },
                ]
              : [],
          });
        if (url.endsWith(`/v2.0/floatingips/${FIP_ID}`) && method === 'DELETE') {
          events.push('deleteFloatingIp');
          alive.delete(FIP_ID);
          return new Response(null, { status: 204 });
        }
        return jsonResponse({ subnets: [], security_groups: [], routers: [], port_forwardings: [] });
      }) as typeof fetch;

      const cloud = new ResourcePatrolCloudClient();
      const store = createMemoryResourcePatrolRepository(prisma, {
        ...SCOPE,
        managerUserId: 'mgr-1',
        cloudAccountContextId: account.cloudAccountContextId!,
      });
      await store.setManager('mgr-1');
      const sysCfg = {
        runInWorkspace: async (_id: string, work: () => Promise<unknown>) => runInCloudWorkspace(SCOPE, work),
        getExecutionAccountContext: jest.fn(async () => account),
      };
      const alertsSvc = new ResourceAlertsService(prisma, sysCfg as any, store, cloud);
      await store.observe({
        provider: 'openstack',
        accountUid: ACCOUNT_UID,
        regionId: 'RegionOne',
        resource: { type: 'eip', id: FIP_ID },
        rangeInstanceId: row.id,
        status: 'pending',
        now: new Date(),
        reason: 'residual fip',
        evidence: { recordedInventory: true, sourceJobIds: [sourceJob.id], accountVerified: true },
      });

      const preview = await alertsSvc.preview(ADMIN_USER, store.alerts[0].id);
      expect(preview.reclaimable).toBe(true);
      expect(preview.resources.map((r) => r.id)).not.toContain(NET_FOREIGN_ID);
      expect(
        neutronUrls
          .filter((u) => !u.includes('/port_forwardings'))
          .every((u) => u.includes(`project_id=${PROJECT_ID}`)),
      ).toBe(true);

      const queued = await alertsSvc.reclaim(ADMIN_USER, store.alerts[0].id, {
        planDigest: preview.planDigest,
        idempotencyKey: 'idem-h-1',
      });
      const reclaimJob = await prisma.provisionJob.update({
        where: { id: queued.jobId },
        data: {
          status: 'running',
          startedAt: new Date(),
          topologySnapshot: {
            resourceAlertPlan: {
              version: 1,
              mode: 'confirmed_inventory',
              cloudWorkspaceId: SCOPE.cloudWorkspaceId,
              alertId: store.alerts[0].id,
              provider: 'openstack',
              accountUid: ACCOUNT_UID,
              regionId: 'RegionOne',
              ownerUserId: row.ownerUserId,
              executionContext: ctx,
              resources: preview.resources,
              creationProofs: Object.fromEntries(
                preview.resources.map((r) => [`${r.type}:${r.id}`, sourceJob.id]),
              ),
              planDigest: preview.planDigest,
            },
          },
        },
      });
      const hook: OpenStackContainerCleanupHook = {
        cleanupRangeContainers: jest.fn(async () => {
          events.push('step0:containerCleanupHook');
          return { removedContainers: 2 };
        }),
      };
      const reclaimer = new ResourceAlertReclaimer(prisma, sysCfg as any, cloud, store, hook);
      jest.spyOn(reclaimer as any, 'pause').mockResolvedValue(undefined);
      await reclaimer.execute(
        reclaimJob as any,
        (await prisma.rangeInstance.findUnique({ where: { id: row.id } })) as any,
        async () => undefined,
      );
      expect(events).toEqual([
        'step0:containerCleanupHook',
        'deleteFloatingIp',
        'detachHotplugPort',
        'deleteServer',
        'deleteHotplugPort',
        'deleteNetwork',
      ]);
      await expect(cloud.attachedDisks(account, SERVER_ID)).resolves.toEqual([]);

      globalThis.fetch = jest.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith('/auth/tokens')
          ? makeAuth()
          : jsonResponse({
              networks: [{ id: NET_FOREIGN_ID, name: 'cross', project_id: OTHER_PROJECT_ID, tags: [] }],
            }),
      ) as typeof fetch;
      await expect(cloud.exact(account, [{ type: 'vpc', id: NET_FOREIGN_ID }])).rejects.toThrow(
        'CLOUD_ACCOUNT_IDENTITY_MISMATCH',
      );

      // Bug 12: OpenStack unverified orphan alerts listed via top-level/evidence/lookup rangeName & auto-resolved without billing reconciliation
      const lookupInst = await prisma.rangeInstance.create({
        data: { name: 'Lookup Lab B', cloudProvider: 'openstack', status: 'destroyed' },
      });
      const mkUnv = (
        id: string,
        type: string,
        resourceId: string,
        rangeInstanceId: string,
        extra: Record<string, unknown> = {},
      ) => ({
        id,
        cloudWorkspaceId: SCOPE.cloudWorkspaceId,
        provider: 'openstack',
        accountUid: ACCOUNT_UID,
        regionId: 'RegionOne',
        rangeInstanceId,
        rangeName: null,
        type,
        resourceId,
        status: 'unverified',
        reason: 'orphan',
        evidenceSummary: { recordedInventory: false, sourceJobIds: [], accountVerified: true },
        evidence: { recordedInventory: false },
        remainingResources: [{ type, id: resourceId }],
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
        updatedAt: new Date(),
        errorSummary: null,
        jobId: null,
        ...extra,
      });
      const unvStore = {
        list: jest
          .fn()
          .mockResolvedValue([
            mkUnv('u1', 'ecs', 'srv-1', 'inst-gone', {
              rangeName: 'Orphan Top',
              evidence: { recordedInventory: false, rangeName: 'Orphan Top' },
            }),
            mkUnv('u2', 'disk', 'vol-2', 'inst-gone-2', {
              status: 'resolved',
              reason: 'resolved',
              evidence: { recordedInventory: false, rangeName: 'Orphan Evidence' },
            }),
            mkUnv('u3', 'eip', 'fip-3', lookupInst.id),
          ]),
        resolve: jest.fn().mockResolvedValue(undefined),
        observe: jest.fn(),
        failed: jest.fn(),
      };
      const unvSvc = new ResourceAlertsService(prisma, {} as never, unvStore as never, {} as never);
      const unvList = await unvSvc.list(ADMIN_USER);
      expect(unvList.map((a) => ({ id: a.id, status: a.status, rangeName: a.rangeName }))).toEqual([
        { id: 'u1', status: 'unverified', rangeName: 'Orphan Top' },
        { id: 'u2', status: 'resolved', rangeName: 'Orphan Evidence' },
        { id: 'u3', status: 'unverified', rangeName: 'Lookup Lab B' },
      ]);
      const recSpy = jest.spyOn(unvSvc as never, 'reconcileResourceBilling' as never);
      await (unvSvc as any).observeRegion(
        account,
        { instances: [], jobs: [], ledgers: [], profiles: [], inventories: [] },
        [],
        new Date('2026-01-01T00:00:00Z'),
        async () => undefined,
        'lease-tok',
      );
      expect(unvStore.resolve).toHaveBeenCalledWith('u1', expect.any(Date), 'lease-tok');
      expect(recSpy).not.toHaveBeenCalled();
    });
  });

  it('health patrol probes concurrently without retries, raises/dedups/resolves quota & endpoint alerts, and caps alert history at 20', async () => {
    expect(resolveOpenStackQuotaThreshold(undefined)).toBe(0.85);
    expect(resolveOpenStackQuotaThreshold(90)).toBe(0.9);
    expect(resolveOpenStackQuotaThreshold(0.75)).toBe(0.75);
    expect(resolveOpenStackQuotaThreshold(-1)).toBe(0.85);

    await runInCloudWorkspace(SCOPE, async () => {
      const { prisma } = createPrismaStub();
      const account = makeAccount();
      const store = createMemoryResourcePatrolRepository(prisma, {
        ...SCOPE,
        managerUserId: 'mgr-1',
        cloudAccountContextId: account.cloudAccountContextId!,
      });
      await store.setManager('mgr-1');

      let phase: 'degraded' | 'no_swift' | 'healthy' | 'keystone_down' = 'degraded';
      let inFlight = 0;
      let maxConc = 0;
      let glanceCalls = 0;
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/tokens'))
          return phase === 'keystone_down'
            ? new Response('Unauthorized', { status: 401 })
            : makeAuth(phase !== 'no_swift');
        inFlight += 1;
        maxConc = Math.max(maxConc, inFlight);
        await new Promise((r) => setTimeout(r, 10));
        inFlight -= 1;
        if (url.includes('/v2.1/limits'))
          return jsonResponse({
            limits: {
              absolute:
                phase === 'degraded'
                  ? {
                      maxTotalCores: 100,
                      totalCoresUsed: 90,
                      maxTotalRAMSize: 100000,
                      totalRAMUsed: 88000,
                      maxTotalInstances: 50,
                      totalInstancesUsed: 10,
                    }
                  : {
                      maxTotalCores: 100,
                      totalCoresUsed: 20,
                      maxTotalRAMSize: 100000,
                      totalRAMUsed: 20000,
                      maxTotalInstances: 50,
                      totalInstancesUsed: 10,
                    },
            },
          });
        if (url.includes('/v2/images')) {
          glanceCalls += 1;
          return phase === 'degraded' || phase === 'no_swift'
            ? new Response('Glance 503', { status: 503 })
            : jsonResponse({ images: [] });
        }
        if (url.includes('cinder.patrol.local') && url.endsWith('/limits'))
          return jsonResponse({
            limits: {
              absolute:
                phase === 'degraded'
                  ? {
                      maxTotalVolumeGigabytes: 1000,
                      totalGigabytesUsed: 920,
                      maxTotalVolumes: 40,
                      totalVolumesUsed: 36,
                    }
                  : {
                      maxTotalVolumeGigabytes: 1000,
                      totalGigabytesUsed: 100,
                      maxTotalVolumes: 40,
                      totalVolumesUsed: 5,
                    },
            },
          });
        if (url.includes('swift.patrol.local') && method === 'HEAD')
          return phase === 'degraded'
            ? new Response(null, { status: 502 })
            : new Response(null, { status: 204 });
        return jsonResponse({
          servers: [],
          volumes: [],
          networks: [],
          subnets: [],
          security_groups: [],
          routers: [],
          floatingips: [],
          ports: [],
        });
      }) as typeof fetch;

      const alertsSvc = new ResourceAlertsService(
        prisma,
        {
          runInWorkspace: async (_id: string, work: () => Promise<unknown>) =>
            runInCloudWorkspace(SCOPE, work),
          getExecutionAccountContext: jest.fn(async () => account),
        } as any,
        store,
        new ResourcePatrolCloudClient(),
      );
      const scan1 = await alertsSvc.scanCurrent();
      expect(maxConc).toBeGreaterThanOrEqual(2);
      expect(glanceCalls).toBe(1);
      expect(scan1.drifts).toBe(6);

      const listed = await alertsSvc.list(ADMIN_USER, { status: 'pending' });
      expect(listed).toHaveLength(6);
      expect((await alertsSvc.preview(ADMIN_USER, listed[0].id)).reclaimable).toBe(false);

      await alertsSvc.scanCurrent();
      expect(store.alerts.filter((a) => a.status === 'pending')).toHaveLength(6);
      clearOpenStackTokenCache();
      phase = 'no_swift';
      await alertsSvc.patrolOpenStackHealth(account);
      expect(store.alerts.find((a) => a.resourceId === 'openstack-health:endpoint:swift')?.status).toBe(
        'resolved',
      );

      clearOpenStackTokenCache();
      phase = 'healthy';
      await alertsSvc.scanCurrent();
      expect(await alertsSvc.list(ADMIN_USER, { status: 'pending' })).toHaveLength(0);
      clearOpenStackTokenCache();
      phase = 'keystone_down';
      expect((await probeOpenStackWorkspaceHealth(account)).keystoneAvailable).toBe(false);
      await alertsSvc.scanCurrent();
      expect((await alertsSvc.list(ADMIN_USER, { status: 'pending' })).map((a) => a.resourceId)).toEqual([
        'openstack-health:endpoint:keystone',
      ]);

      let stored: any = null;
      const patrolRepo = new ResourcePatrolRepository({
        cloudResourceDrift: {
          findUnique: jest.fn(async () => stored),
          create: jest.fn(async ({ data }: any) => (stored = { id: 'd1', ...data })),
          update: jest.fn(async ({ data }: any) => (stored = { ...stored, ...data })),
        },
      } as any);
      for (let i = 0; i < 25; i++) {
        await patrolRepo.observe({
          provider: 'openstack',
          accountUid: ACCOUNT_UID,
          regionId: 'RegionOne',
          resource: { type: 'openstack_health', id: 'openstack-health:quota:vcpu' },
          rangeInstanceId: null,
          status: 'pending',
          reason: `usage ${85 + (i % 10)}%`,
          evidence: { usagePercent: 85 + i },
          now: new Date(Date.now() + i * 1000),
        });
      }
      expect(stored.sourceEvidence.history).toHaveLength(20);
    });
  });
});
