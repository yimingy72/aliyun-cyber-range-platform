import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { ResourceAlertReclaimer } from '../src/admin/resource-alert-reclaimer';
import { ResourcePatrolCloudClient } from '../src/admin/resource-patrol-cloud-client';
import { patrolResourceIdentities, patrolResourceKey } from '../src/admin/resource-patrol-inventory';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { SystemCloudAccountContext } from '../src/admin/system-config.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { createMemoryResourcePatrolRepository } from './support/create-memory-resource-patrol-repository';

const AUTH_URL = 'https://keystone.patrol.local:5000/v3';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);

const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const CONTAINER_HOST_IDLE_ID = '22222222-2222-4222-8222-aaaaaaaaaaaa';
const VOLUME_ID = '33333333-3333-4333-8333-333333333333';
const NET_ID = '44444444-4444-4444-8444-444444444444';
const SUBNET_ID = '55555555-5555-4555-8555-555555555555';
const NORMAL_PORT_ID = '66666666-6666-4666-8666-666666666661';
const RESERVED_PORT_ID = '66666666-6666-4666-8666-666666666662';
const HOTPLUG_PORT_ID = '66666666-6666-4666-8666-666666666663';
const SG_ID = '77777777-7777-4777-8777-777777777777';
const ROUTER_ID = '88888888-8888-4888-8888-888888888888';
const ROUTER_IFACE_ID = `${ROUTER_ID}:${SUBNET_ID}`;
const FIP_ID = '99999999-9999-4999-8999-999999999999';
const PF_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DNAT_ID = `${FIP_ID}:${PF_ID}`;
const SHELVED_IMAGE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const SCOPE = {
  cloudWorkspaceId: 'ws-os-patrol',
  provider: 'openstack' as const,
  accountUid: ACCOUNT_UID,
};

function makeAccount(): SystemCloudAccountContext {
  return {
    provider: 'openstack',
    cloudAccountContextId: 'ctx-os-patrol',
    accountUid: ACCOUNT_UID,
    accountUidResolved: true,
    defaultRegion: 'RegionOne',
    defaultZoneId: 'nova',
    accessKeyId: 'patrol-ak',
    accessKeySecret: 'patrol-sk',
    imageImportBucket: '',
    providerConfig: {
      authUrl: AUTH_URL,
      authType: 'application_credential',
      projectId: PROJECT_ID,
    },
  };
}

function makeKeystoneAuth() {
  return new Response(
    JSON.stringify({
      token: {
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        project: { id: PROJECT_ID, name: 'patrol-proj' },
        catalog: [
          { type: 'compute', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://nova.patrol.local:8774/v2.1' }] },
          { type: 'network', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://neutron.patrol.local:9696' }] },
          { type: 'image', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://glance.patrol.local:9292' }] },
          { type: 'volumev3', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://cinder.patrol.local:8776/v3/' + PROJECT_ID }] },
        ],
      },
    }),
    { status: 201, headers: { 'x-subject-token': 'patrol-token-999', 'content-type': 'application/json' } },
  );
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('OpenStack orphan patrol (#17 container resources + #18 shelved protection) and reverse-order reclaimer', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearOpenStackTokenCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('scans OpenStack orphans including container reserved/hotplug ports while protecting idle container host pool VMs and *-shelved images', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const repo = createMemoryAdminRepository();
      const account = makeAccount();
      const destroyedInstance = await repo.createRangeInstance({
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
      });

      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
        if (url.includes('/servers/detail')) {
          return jsonResponse({
            servers: [
              // Orphan VM belonging to destroyed instance
              {
                id: SERVER_ID,
                name: 'orphan-vm',
                status: 'ACTIVE',
                addresses: {},
                metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: destroyedInstance.id },
              },
              // Protected warm standby idle pool container host VM (MUST NEVER be alerted or deleted!)
              {
                id: CONTAINER_HOST_IDLE_ID,
                name: 'container-host-warm-1',
                status: 'ACTIVE',
                addresses: {},
                metadata: {
                  CreatedBy: 'cyber-range-platform',
                  ContainerHostPoolId: 'pool-warm-1',
                  ContainerHostPoolState: 'idle',
                  RangeInstanceId: destroyedInstance.id,
                },
              },
            ],
          });
        }
        if (url.includes('/volumes/detail')) {
          return jsonResponse({
            volumes: [
              {
                id: VOLUME_ID,
                name: 'orphan-vol',
                status: 'available',
                size: 40,
                bootable: true,
                attachments: [],
                metadata: { RangeInstanceId: destroyedInstance.id },
              },
            ],
          });
        }
        if (url.includes('/v2.0/networks')) return jsonResponse({ networks: [] });
        if (url.includes('/v2.0/subnets')) return jsonResponse({ subnets: [] });
        if (url.includes('/v2.0/security-groups')) return jsonResponse({ security_groups: [] });
        if (url.includes('/v2.0/routers')) return jsonResponse({ routers: [] });
        if (url.includes('/v2.0/floatingips')) return jsonResponse({ floatingips: [] });
        if (url.includes('/v2.0/ports')) {
          return jsonResponse({
            ports: [
              // (b) Container reserved unbound port
              {
                id: RESERVED_PORT_ID,
                name: 'container-reserved-port',
                network_id: NET_ID,
                status: 'DOWN',
                fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.50.0.20' }],
                security_groups: [SG_ID],
                tags: [`RangeInstanceId=${destroyedInstance.id}`, 'ContainerReserved=true'],
              },
              // (c) Hot-plugged port attached to warm container host VM
              {
                id: HOTPLUG_PORT_ID,
                name: 'container-hotplug-port',
                network_id: NET_ID,
                status: 'ACTIVE',
                device_id: CONTAINER_HOST_IDLE_ID,
                device_owner: 'compute:nova',
                fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.50.0.21' }],
                security_groups: [SG_ID],
                tags: [`RangeInstanceId=${destroyedInstance.id}`, 'ContainerHotplugPort=true'],
              },
            ],
          });
        }
        if (url.includes('/v2.1/limits')) {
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
        }
        if (url.includes('cinder.patrol.local') && url.endsWith('/limits')) {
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
        }
        if (url.includes('/v2/images?')) {
          return jsonResponse({ images: [] });
        }
        if (url.endsWith(`/v2/images/${SHELVED_IMAGE_ID}`) && method === 'GET') {
          return jsonResponse({ id: SHELVED_IMAGE_ID, name: 'vm-1-shelved', status: 'active' });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }) as typeof fetch;

      const cloud = new ResourcePatrolCloudClient();
      const observed = await cloud.inspect(account, []);
      expect(observed.find((r) => r.id === RESERVED_PORT_ID)?.raw.containerPortKind).toBe('reserved');
      expect(observed.find((r) => r.id === HOTPLUG_PORT_ID)?.raw.containerPortKind).toBe('hotplug');
      expect(observed.find((r) => r.id === CONTAINER_HOST_IDLE_ID)?.raw.protectedContainerHost).toBe(true);

      // Run patrol scan via ResourceAlertsService
      const store = createMemoryResourcePatrolRepository(repo, {
        ...SCOPE,
        managerUserId: 'mgr-1',
        cloudAccountContextId: account.cloudAccountContextId!,
      });
      await store.setManager('mgr-1');
      const systemConfig = {
        runInWorkspace: async (_id: string, work: () => Promise<unknown>) => runInCloudWorkspace(SCOPE, work),
        getExecutionAccountContext: jest.fn(async () => account),
      };
      const alertsService = new ResourceAlertsService(repo, systemConfig as any, store, cloud);
      const scan = await alertsService.scanCurrent();
      expect('error' in scan ? scan.error : undefined).toBeUndefined();

      const alertedIds = store.alerts.map((a) => a.resourceId);
      // Orphan VM, orphan volume, reserved container port, hotplug container port ARE alerted
      expect(alertedIds).toContain(SERVER_ID);
      expect(alertedIds).toContain(VOLUME_ID);
      expect(alertedIds).toContain(RESERVED_PORT_ID);
      expect(alertedIds).toContain(HOTPLUG_PORT_ID);
      // Warm/idle container host pool VM MUST NEVER be alerted as orphan!
      expect(alertedIds).not.toContain(CONTAINER_HOST_IDLE_ID);

      // #18: Protect *-shelved images from deletion
      await expect(
        cloud.mutateOpenStack(account, 'deleteImage', { imageId: SHELVED_IMAGE_ID }),
      ).rejects.toThrow('SHELVED_IMAGE_PROTECTED');
    });
  });

  it('executes strict reverse-dependency OpenStack reclaim order (#17 + core), handles 404 idempotently, and blocks cross-instance deletion', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const repo = createMemoryAdminRepository();
      const account = makeAccount();
      const context = {
        provider: 'openstack' as const,
        cloudAccountUid: ACCOUNT_UID,
        cloudAccountContextId: account.cloudAccountContextId!,
        regionId: 'RegionOne',
        zoneId: 'nova',
      };
      const row = await repo.createRangeInstance({
        name: 'os-reclaim-target',
        status: 'destroyed',
        cloudProvider: 'openstack',
      });
      const sourceJob = await repo.createProvisionJob({
        rangeInstanceId: row.id,
        jobType: 'create',
        triggeredBy: 'admin',
      });
      await repo.updateProvisionJob(sourceJob.id, { status: 'failed', startedAt: new Date() });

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
      await repo.createProvisionJobStepLog({
        jobId: sourceJob.id,
        stepName: 'range_resource_inventory',
        status: 'succeeded',
        message: JSON.stringify({
          version: 1,
          rangeInstanceId: row.id,
          executionContext: context,
          resources: summary,
        }),
      });

      const resources = patrolResourceIdentities(summary);
      const creationProofs = Object.fromEntries(resources.map((r) => [patrolResourceKey(r), sourceJob.id]));
      const reclaimJob = await repo.createProvisionJob({
        rangeInstanceId: row.id,
        jobType: 'destroy',
        triggeredBy: 'resource-alert:admin',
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
      });
      const claimed = await repo.updateProvisionJob(reclaimJob.id, { status: 'running', startedAt: new Date() });
      const instance = await repo.updateRangeInstance(row.id, {
        status: 'destroying',
        lastJobId: reclaimJob.id,
        resourceSummary: summary,
      });

      const baseTags = {
        CreatedBy: 'cyber-range-platform',
        RangeInstanceId: instance.id,
        CloudWorkspaceId: SCOPE.cloudWorkspaceId,
        CloudAccountUid: ACCOUNT_UID,
        CloudAccountContextId: context.cloudAccountContextId,
      };
      const state = new Map<string, any>([
        [`dnat_entry:${DNAT_ID}`, { type: 'dnat_entry', id: DNAT_ID, tags: baseTags, parentId: FIP_ID, attachedInstanceId: null, systemDisk: false, raw: { floatingIpId: FIP_ID, portForwardingId: PF_ID, InternalIp: '10.50.0.10' } }],
        [`eip:${FIP_ID}`, { type: 'eip', id: FIP_ID, tags: baseTags, parentId: ROUTER_ID, attachedInstanceId: NORMAL_PORT_ID, systemDisk: false, raw: {} }],
        [`ecs:${SERVER_ID}`, { type: 'ecs', id: SERVER_ID, tags: baseTags, parentId: null, attachedInstanceId: null, systemDisk: false, raw: {} }],
        [`eni:${NORMAL_PORT_ID}`, { type: 'eni', id: NORMAL_PORT_ID, tags: baseTags, parentId: NET_ID, attachedInstanceId: SERVER_ID, isPrimary: false, systemDisk: false, raw: { containerPortKind: null } }],
        [`eni:${RESERVED_PORT_ID}`, { type: 'eni', id: RESERVED_PORT_ID, tags: { ...baseTags, ContainerReserved: 'true' }, parentId: NET_ID, attachedInstanceId: null, isPrimary: false, systemDisk: false, raw: { containerPortKind: 'reserved' } }],
        [`eni:${HOTPLUG_PORT_ID}`, { type: 'eni', id: HOTPLUG_PORT_ID, tags: { ...baseTags, ContainerHotplugPort: 'true' }, parentId: NET_ID, attachedInstanceId: CONTAINER_HOST_IDLE_ID, isPrimary: false, systemDisk: false, raw: { containerPortKind: 'hotplug' } }],
        [`route_table:${ROUTER_IFACE_ID}`, { type: 'route_table', id: ROUTER_IFACE_ID, tags: baseTags, parentId: ROUTER_ID, attachedInstanceId: null, systemDisk: false, raw: { routerId: ROUTER_ID, subnetId: SUBNET_ID } }],
        [`nat_gateway:${ROUTER_ID}`, { type: 'nat_gateway', id: ROUTER_ID, tags: baseTags, parentId: null, attachedInstanceId: null, systemDisk: false, raw: {} }],
        [`vswitch:${SUBNET_ID}`, { type: 'vswitch', id: SUBNET_ID, tags: baseTags, parentId: NET_ID, attachedInstanceId: null, systemDisk: false, raw: {} }],
        [`vpc:${NET_ID}`, { type: 'vpc', id: NET_ID, tags: baseTags, parentId: null, attachedInstanceId: null, systemDisk: false, raw: {} }],
        [`security_group:${SG_ID}`, { type: 'security_group', id: SG_ID, tags: baseTags, parentId: null, attachedInstanceId: null, systemDisk: false, raw: {} }],
        [`disk:${VOLUME_ID}`, { type: 'disk', id: VOLUME_ID, tags: baseTags, parentId: null, attachedInstanceId: null, systemDisk: true, raw: {} }],
      ]);

      const mutationLog: Array<{ action: string; id: string }> = [];
      const cloud = {
        verifyAccount: jest.fn(async () => undefined),
        inspect: jest.fn(async () => [...state.values()]),
        exact: jest.fn(async (_acc: any, ids: any[]) => ids.map((id) => state.get(patrolResourceKey(id))).filter(Boolean)),
        attachedDisks: jest.fn(async (_acc: any, hostId: string) =>
          [...state.values()].filter((r) => r.type === 'disk' && r.attachedInstanceId === hostId),
        ),
        attachedInterfaces: jest.fn(async (_acc: any, hostId: string) =>
          [...state.values()].filter((r) => r.type === 'eni' && r.attachedInstanceId === hostId),
        ),
        mutateOpenStack: jest.fn(async (_acc: any, action: string, params: Record<string, string | undefined>) => {
          const targetId =
            params.portForwardingId ??
            params.floatingIpId ??
            params.portId ??
            params.serverId ??
            params.subnetId ??
            params.routerId ??
            params.networkId ??
            params.securityGroupId ??
            params.volumeId ??
            '';
          mutationLog.push({ action, id: targetId });
          if (action === 'detachServerInterface') {
            const port = state.get(`eni:${params.portId}`);
            if (port) port.attachedInstanceId = null;
          } else if (action === 'deletePortForwarding') {
            state.delete(`dnat_entry:${DNAT_ID}`);
          } else if (action === 'deleteFloatingIp') {
            state.delete(`eip:${params.floatingIpId}`);
          } else if (action === 'deleteServer') {
            state.delete(`ecs:${params.serverId}`);
            // Server deletion detaches normal port
            const normal = state.get(`eni:${NORMAL_PORT_ID}`);
            if (normal && normal.attachedInstanceId === params.serverId) normal.attachedInstanceId = null;
          } else if (action === 'deletePort') {
            state.delete(`eni:${params.portId}`);
          } else if (action === 'removeRouterInterface') {
            state.delete(`route_table:${ROUTER_IFACE_ID}`);
          } else if (action === 'deleteRouter') {
            state.delete(`nat_gateway:${params.routerId}`);
          } else if (action === 'deleteSubnet') {
            state.delete(`vswitch:${params.subnetId}`);
          } else if (action === 'deleteNetwork') {
            state.delete(`vpc:${params.networkId}`);
          } else if (action === 'deleteSecurityGroup') {
            state.delete(`security_group:${params.securityGroupId}`);
          } else if (action === 'deleteVolume') {
            state.delete(`disk:${params.volumeId}`);
          }
          return { requestId: `openstack-${action}-ok` };
        }),
      };

      const alerts = createMemoryResourcePatrolRepository(repo, SCOPE);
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
        repo,
        { getExecutionAccountContext: jest.fn(async () => account) } as any,
        cloud as any,
        alerts,
      );
      jest.spyOn(reclaimer as any, 'pause').mockResolvedValue(undefined);
      const claim = jest.fn(async () => undefined);

      // 1. Cross-instance safety check: tamper RangeInstanceId on server -> MUST abort before any deletion!
      state.get(`ecs:${SERVER_ID}`).tags = { ...baseTags, RangeInstanceId: 'other-range-instance-id' };
      await expect(reclaimer.execute(claimed, instance, claim)).rejects.toThrow('preserved');
      expect(mutationLog).toHaveLength(0);

      // Restore correct RangeInstanceId and re-verify full reverse-dependency cleanup!
      state.get(`ecs:${SERVER_ID}`).tags = baseTags;
      alerts.alerts[0].status = 'reclaiming';
      await reclaimer.execute(claimed, instance, claim);

      expect(state.size).toBe(0);
      expect(alerts.alerts[0].status).toBe('resolved');

      const actions = mutationLog.map((m) => m.action);
      // Verify strict reverse-dependency order!
      expect(actions.indexOf('deletePortForwarding')).toBeLessThan(actions.indexOf('deleteFloatingIp'));
      expect(actions.indexOf('deleteFloatingIp')).toBeLessThan(actions.indexOf('detachServerInterface'));
      expect(actions.indexOf('detachServerInterface')).toBeLessThan(actions.indexOf('deleteServer'));
      expect(actions.indexOf('deleteServer')).toBeLessThan(actions.indexOf('deletePort'));
      expect(actions.lastIndexOf('deletePort')).toBeLessThan(actions.indexOf('removeRouterInterface'));
      expect(actions.indexOf('removeRouterInterface')).toBeLessThan(actions.indexOf('deleteRouter'));
      expect(actions.indexOf('deleteRouter')).toBeLessThan(actions.indexOf('deleteSubnet'));
      expect(actions.indexOf('deleteSubnet')).toBeLessThan(actions.indexOf('deleteNetwork'));
      expect(actions.indexOf('deleteNetwork')).toBeLessThan(actions.indexOf('deleteSecurityGroup'));
      expect(actions.indexOf('deleteSecurityGroup')).toBeLessThan(actions.indexOf('deleteVolume'));

      // Verify container host VM was NEVER deleted, only hotplug port detached!
      expect(mutationLog.some((m) => m.action === 'deleteServer' && m.id === CONTAINER_HOST_IDLE_ID)).toBe(false);
      expect(mutationLog).toContainEqual({ action: 'detachServerInterface', id: HOTPLUG_PORT_ID });
      expect(mutationLog).toContainEqual({ action: 'deletePort', id: RESERVED_PORT_ID });
      expect(mutationLog).toContainEqual({ action: 'deletePort', id: HOTPLUG_PORT_ID });

      // Verify container cleanup hook step logged
      const stepLogs = await repo.listProvisionJobStepLogs(reclaimJob.id);
      expect(stepLogs.some((s) => s.stepName === 'confirmed_inventory_container_cleanup')).toBe(true);
    });
  });
});
