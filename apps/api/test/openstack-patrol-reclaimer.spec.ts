import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { ResourceAlertReclaimer, type OpenStackContainerCleanupHook } from '../src/admin/resource-alert-reclaimer';
import { ResourcePatrolCloudClient } from '../src/admin/resource-patrol-cloud-client';
import { ResourcePatrolRepository } from '../src/admin/resource-patrol.repository';
import { patrolResourceIdentities, patrolResourceKey } from '../src/admin/resource-patrol-inventory';
import { isProtectedOpenStackContainerHost } from '../src/admin/openstack-account-client';
import { probeOpenStackWorkspaceHealth, resolveOpenStackQuotaThreshold } from '../src/admin/openstack-health-patrol';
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

  describe('OpenStack patrol & reclaimer hardening (P0-1, P1-5..8, P2-3..4, P2-7 & #20 health patrol)', () => {
    const OTHER_PROJECT_ID = '99999999-bbbb-4999-8999-999999999999';
    const H_SRV = '22222222-2222-4222-8222-222222222222';
    const H_NET_A = '44444444-4444-4444-8444-444444444441';
    const H_NET_B = '44444444-4444-4444-8444-444444444442';
    const H_SUB_A = '55555555-5555-4555-8555-555555555551';
    const H_AUTO_PORT = '66666666-6666-4666-8666-666666666660';
    const H_HOTPLUG = '66666666-6666-4666-8666-666666666663';
    const H_SG = '77777777-7777-4777-8777-777777777777';
    const H_FIP = '99999999-9999-4999-8999-999999999999';
    const H_SCOPE = { cloudWorkspaceId: 'ws-os-harden', provider: 'openstack' as const, accountUid: ACCOUNT_UID };
    const hAccount = (): SystemCloudAccountContext => ({
      provider: 'openstack', cloudAccountContextId: 'ctx-os-harden', accountUid: ACCOUNT_UID, accountUidResolved: true,
      defaultRegion: 'RegionOne', defaultZoneId: 'nova', accessKeyId: 'h-ak', accessKeySecret: 'h-sk', imageImportBucket: '',
      providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID },
    });
    const hAuth = (includeSwift = false) => new Response(JSON.stringify({
      token: {
        expires_at: new Date(Date.now() + 3600_000).toISOString(), project: { id: PROJECT_ID, name: 'h-proj' },
        catalog: [
          { type: 'compute', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://nova.harden.local:8774/v2.1' }] },
          { type: 'network', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://neutron.harden.local:9696' }] },
          { type: 'image', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://glance.harden.local:9292' }] },
          { type: 'volumev3', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: `https://cinder.harden.local:8776/v3/${PROJECT_ID}` }] },
          ...(includeSwift ? [{ type: 'object-store', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: `https://swift.harden.local:8080/v1/AUTH_${PROJECT_ID}` }] }] : []),
        ],
      },
    }), { status: 201, headers: { 'x-subject-token': 'h-tok', 'content-type': 'application/json' } });
    const hJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    it('P0-1: isProtectedOpenStackContainerHost is fail-closed by default', () => {
      expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1' })).toBe(true);
      expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1', RangeInstanceId: 'range-1' })).toBe(true);
      expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1', RangeInstanceId: 'range-1', ContainerHostDecommissioned: 'false' })).toBe(true);
      expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1', RangeInstanceId: 'range-1', ContainerHostDecommissioned: 'true', ContainerHostPoolState: 'idle' })).toBe(true);
      expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1', RangeInstanceId: 'range-1', ContainerHostDecommissioned: 'true', ContainerHostActiveLease: 'true' })).toBe(true);
      expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1', ContainerHostDecommissioned: 'true' })).toBe(true);
      expect(isProtectedOpenStackContainerHost({ ContainerHostPoolId: 'pool-1', RangeInstanceId: 'range-1', ContainerHostDecommissioned: 'true' })).toBe(false);
      expect(isProtectedOpenStackContainerHost({ RangeInstanceId: 'range-1' })).toBe(false);
    });

    it('P1-5/6/8 & P2-7: reclaims FIP on auto-primary NIC, enforces project_id & cross-project rejection, runs Step 0 hook & handles 404 attachedDisks', async () => {
      await runInCloudWorkspace(H_SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = hAccount();
        const ctx = { provider: 'openstack' as const, cloudAccountUid: ACCOUNT_UID, cloudAccountContextId: account.cloudAccountContextId!, regionId: 'RegionOne', zoneId: 'nova' };
        const row = await repo.createRangeInstance({ name: 'os-fip-auto-nic', status: 'destroyed', cloudProvider: 'openstack' });
        const sourceJob = await repo.createProvisionJob({ rangeInstanceId: row.id, jobType: 'create', triggeredBy: 'u1' });
        await repo.updateProvisionJob(sourceJob.id, { status: 'succeeded', startedAt: new Date() });
        const summary = { mode: 'opentofu' as const, executionContext: ctx, vpcId: H_NET_A, hostIds: { web: H_SRV }, eipAllocationIds: { fip: H_FIP }, secondaryNetworkInterfaceIds: { hotplug: H_HOTPLUG } };
        await repo.createProvisionJobStepLog({ jobId: sourceJob.id, stepName: 'range_resource_inventory', status: 'succeeded', message: JSON.stringify({ version: 1, rangeInstanceId: row.id, executionContext: ctx, resources: { vpcId: H_NET_A, hostIds: { web: H_SRV }, eipAllocationIds: { fip: H_FIP }, secondaryNetworkInterfaceIds: { hotplug: H_HOTPLUG } } }) });
        await repo.updateRangeInstance(row.id, { lastJobId: sourceJob.id, resourceSummary: summary });

        const alive = new Set([H_FIP, H_SRV, H_AUTO_PORT, H_HOTPLUG, H_NET_A]);
        let hotplugAttached = true;
        const neutronUrls: string[] = [];
        const events: string[] = [];
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/tokens')) return hAuth();
          if (url.includes('neutron.harden.local') && method === 'GET') neutronUrls.push(url);
          if (url.includes('/servers/detail')) return hJson({ servers: alive.has(H_SRV) ? [{ id: H_SRV, name: 'web', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: row.id } }] : [] });
          if (url.endsWith(`/servers/${H_SRV}`) && method === 'GET') return alive.has(H_SRV) ? hJson({ server: { id: H_SRV, name: 'web', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: row.id } } }) : new Response('Not Found', { status: 404 });
          if (url.endsWith(`/servers/${H_SRV}`) && method === 'DELETE') { events.push('deleteServer'); alive.delete(H_SRV); alive.delete(H_AUTO_PORT); return new Response(null, { status: 204 }); }
          if (url.includes('/os-volume_attachments')) return alive.has(H_SRV) ? hJson({ volumeAttachments: [] }) : new Response('Not Found', { status: 404 });
          if (url.includes('/volumes/detail')) return hJson({ volumes: [] });
          if (url.includes('/v2.0/networks') && method === 'GET') return hJson({ networks: alive.has(H_NET_A) ? [{ id: H_NET_A, name: 'net-a', project_id: PROJECT_ID, tags: [`RangeInstanceId=${row.id}`] }, { id: H_NET_B, name: 'foreign', project_id: OTHER_PROJECT_ID, tags: [`RangeInstanceId=${row.id}`] }] : [] });
          if (url.endsWith(`/v2.0/networks/${H_NET_A}`) && method === 'DELETE') { events.push('deleteNetwork'); alive.delete(H_NET_A); return new Response(null, { status: 204 }); }
          if (url.includes('/v2.0/subnets') || url.includes('/v2.0/security-groups') || url.includes('/v2.0/routers') || url.includes('/port_forwardings')) return hJson({ subnets: [], security_groups: [], routers: [], port_forwardings: [] });
          if (url.includes('/v2.0/ports') && method === 'GET') {
            const ports = [];
            if (alive.has(H_AUTO_PORT)) ports.push({ id: H_AUTO_PORT, name: 'auto', network_id: H_NET_A, project_id: PROJECT_ID, device_id: H_SRV, device_owner: 'compute:nova', fixed_ips: [{ subnet_id: H_SUB_A, ip_address: '10.0.0.5' }], security_groups: [H_SG], tags: [] });
            if (alive.has(H_HOTPLUG)) ports.push({ id: H_HOTPLUG, name: 'hp', network_id: H_NET_A, project_id: PROJECT_ID, device_id: hotplugAttached ? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' : '', device_owner: hotplugAttached ? 'compute:nova' : '', fixed_ips: [{ subnet_id: H_SUB_A, ip_address: '10.0.0.6' }], security_groups: [H_SG], tags: [`RangeInstanceId=${row.id}`, 'ContainerHotplugPort=true'] });
            return hJson({ ports });
          }
          if (url.includes(`/os-interface/${H_HOTPLUG}`) && method === 'DELETE') { events.push('detachHotplugPort'); hotplugAttached = false; return new Response(null, { status: 202 }); }
          if (url.endsWith(`/v2.0/ports/${H_HOTPLUG}`) && method === 'DELETE') { events.push('deleteHotplugPort'); alive.delete(H_HOTPLUG); return new Response(null, { status: 204 }); }
          if (url.includes('/v2.0/floatingips') && method === 'GET') return hJson({ floatingips: alive.has(H_FIP) ? [{ id: H_FIP, floating_ip_address: '203.0.113.88', port_id: H_AUTO_PORT, project_id: PROJECT_ID, status: 'ACTIVE', tags: [`RangeInstanceId=${row.id}`] }] : [] });
          if (url.endsWith(`/v2.0/floatingips/${H_FIP}`) && method === 'DELETE') { events.push('deleteFloatingIp'); alive.delete(H_FIP); return new Response(null, { status: 204 }); }
          throw new Error(`Unexpected fetch: ${method} ${url}`);
        }) as typeof fetch;

        const cloud = new ResourcePatrolCloudClient();
        const store = createMemoryResourcePatrolRepository(repo, { ...H_SCOPE, managerUserId: 'mgr-1', cloudAccountContextId: account.cloudAccountContextId! });
        await store.setManager('mgr-1');
        const sysCfg = { runInWorkspace: async (_id: string, work: () => Promise<unknown>) => runInCloudWorkspace(H_SCOPE, work), getExecutionAccountContext: jest.fn(async () => account) };
        const alertsSvc = new ResourceAlertsService(repo, sysCfg as any, store, cloud);
        await store.observe({ provider: 'openstack', accountUid: ACCOUNT_UID, regionId: 'RegionOne', resource: { type: 'eip', id: H_FIP }, rangeInstanceId: row.id, status: 'pending', now: new Date(), reason: 'residual fip', evidence: { recordedInventory: true, sourceJobIds: [sourceJob.id], accountVerified: true } });
        const adminUser: any = { id: 'mgr-1', role: 'admin', username: 'mgr', isPlatformManager: true };
        const preview = await alertsSvc.preview(adminUser, store.alerts[0].id);
        expect(preview.reclaimable).toBe(true);
        expect(preview.resources.map((r) => r.id)).not.toContain(H_NET_B);
        expect(neutronUrls.filter((u) => !u.includes('/port_forwardings')).every((u) => u.includes(`project_id=${PROJECT_ID}`))).toBe(true);

        const queued = await alertsSvc.reclaim(adminUser, store.alerts[0].id, { planDigest: preview.planDigest, idempotencyKey: 'idem-h-1' });
        const reclaimJob = await repo.updateProvisionJob(queued.jobId, { status: 'running', startedAt: new Date() });
        (reclaimJob as any).topologySnapshot = { resourceAlertPlan: { version: 1, mode: 'confirmed_inventory', cloudWorkspaceId: H_SCOPE.cloudWorkspaceId, alertId: store.alerts[0].id, provider: 'openstack', accountUid: ACCOUNT_UID, regionId: 'RegionOne', ownerUserId: row.ownerUserId, executionContext: ctx, resources: preview.resources, creationProofs: Object.fromEntries(preview.resources.map((r) => [`${r.type}:${r.id}`, sourceJob.id])), planDigest: preview.planDigest } };
        const hook: OpenStackContainerCleanupHook = { cleanupRangeContainers: jest.fn(async () => { events.push('step0:containerCleanupHook'); return { removedContainers: 2 }; }) };
        const reclaimer = new ResourceAlertReclaimer(repo, sysCfg as any, cloud, store, hook);
        jest.spyOn(reclaimer as any, 'pause').mockResolvedValue(undefined);
        await reclaimer.execute(reclaimJob, (await repo.getRangeInstanceById(row.id))!, async () => undefined);
        expect(events).toEqual(['step0:containerCleanupHook', 'deleteFloatingIp', 'detachHotplugPort', 'deleteServer', 'deleteHotplugPort', 'deleteNetwork']);
        await expect(cloud.attachedDisks(account, H_SRV)).resolves.toEqual([]);

        globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => String(input).endsWith('/auth/tokens') ? hAuth() : hJson({ networks: [{ id: H_NET_B, name: 'cross', project_id: OTHER_PROJECT_ID, tags: [] }] })) as typeof fetch;
        await expect(cloud.exact(account, [{ type: 'vpc', id: H_NET_B }])).rejects.toThrow('CLOUD_ACCOUNT_IDENTITY_MISMATCH');
      });
    });

    it('P1-7, P2-3/4 & #20: health patrol probes concurrently without retries, raises/dedups/resolves quota & endpoint alerts, and caps alert history at 20', async () => {
      expect(resolveOpenStackQuotaThreshold(undefined)).toBe(0.85);
      expect(resolveOpenStackQuotaThreshold(90)).toBe(0.9);
      expect(resolveOpenStackQuotaThreshold(0.75)).toBe(0.75);
      expect(resolveOpenStackQuotaThreshold(-1)).toBe(0.85);

      await runInCloudWorkspace(H_SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = hAccount();
        const store = createMemoryResourcePatrolRepository(repo, { ...H_SCOPE, managerUserId: 'mgr-1', cloudAccountContextId: account.cloudAccountContextId! });
        await store.setManager('mgr-1');

        let phase: 'degraded' | 'no_swift' | 'healthy' | 'keystone_down' = 'degraded';
        let inFlight = 0; let maxConc = 0; let glanceCalls = 0;
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input); const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/tokens')) return phase === 'keystone_down' ? new Response('Unauthorized', { status: 401 }) : hAuth(phase !== 'no_swift');
          inFlight += 1; maxConc = Math.max(maxConc, inFlight); await new Promise((r) => setTimeout(r, 10)); inFlight -= 1;
          if (url.includes('/v2.1/limits')) return hJson({ limits: { absolute: phase === 'degraded' ? { maxTotalCores: 100, totalCoresUsed: 90, maxTotalRAMSize: 100000, totalRAMUsed: 88000, maxTotalInstances: 50, totalInstancesUsed: 10 } : { maxTotalCores: 100, totalCoresUsed: 20, maxTotalRAMSize: 100000, totalRAMUsed: 20000, maxTotalInstances: 50, totalInstancesUsed: 10 } } });
          if (url.includes('/v2/images')) { glanceCalls += 1; return phase === 'degraded' || phase === 'no_swift' ? new Response('Glance 503', { status: 503 }) : hJson({ images: [] }); }
          if (url.includes('cinder.harden.local') && url.endsWith('/limits')) return hJson({ limits: { absolute: phase === 'degraded' ? { maxTotalVolumeGigabytes: 1000, totalGigabytesUsed: 920, maxTotalVolumes: 40, totalVolumesUsed: 36 } : { maxTotalVolumeGigabytes: 1000, totalGigabytesUsed: 100, maxTotalVolumes: 40, totalVolumesUsed: 5 } } });
          if (url.includes('swift.harden.local') && method === 'HEAD') return phase === 'degraded' ? new Response(null, { status: 502 }) : new Response(null, { status: 204 });
          return hJson({ servers: [], volumes: [], networks: [], subnets: [], security_groups: [], routers: [], floatingips: [], ports: [] });
        }) as typeof fetch;

        const sysCfg = { runInWorkspace: async (_id: string, work: () => Promise<unknown>) => runInCloudWorkspace(H_SCOPE, work), getExecutionAccountContext: jest.fn(async () => account) };
        const alertsSvc = new ResourceAlertsService(repo, sysCfg as any, store, new ResourcePatrolCloudClient());
        const scan1 = await alertsSvc.scanCurrent();
        expect(maxConc).toBeGreaterThanOrEqual(2);
        expect(glanceCalls).toBe(1);
        expect(scan1.drifts).toBe(6);

        const adminUser: any = { id: 'mgr-1', role: 'admin', username: 'mgr', isPlatformManager: true };
        const listed = await alertsSvc.list(adminUser, { status: 'pending' });
        expect(listed).toHaveLength(6);
        expect((await alertsSvc.preview(adminUser, listed[0].id)).reclaimable).toBe(false);

        // Dedup + Swift removal auto-resolution
        await alertsSvc.scanCurrent();
        expect(store.alerts.filter((a) => a.status === 'pending')).toHaveLength(6);
        clearOpenStackTokenCache();
        phase = 'no_swift';
        await alertsSvc.patrolOpenStackHealth(account);
        expect(store.alerts.find((a) => a.resourceId === 'openstack-health:endpoint:swift')?.status).toBe('resolved');

        // Full recovery + Keystone outage
        clearOpenStackTokenCache();
        phase = 'healthy';
        await alertsSvc.scanCurrent();
        expect(await alertsSvc.list(adminUser, { status: 'pending' })).toHaveLength(0);
        clearOpenStackTokenCache();
        phase = 'keystone_down';
        expect((await probeOpenStackWorkspaceHealth(account)).keystoneAvailable).toBe(false);
        await alertsSvc.scanCurrent();
        expect((await alertsSvc.list(adminUser, { status: 'pending' })).map((a) => a.resourceId)).toEqual(['openstack-health:endpoint:keystone']);

        // P2-3: history cap <= 20
        let stored: any = null;
        const patrolRepo = new ResourcePatrolRepository({ cloudResourceDrift: { findUnique: jest.fn(async () => stored), create: jest.fn(async ({ data }: any) => (stored = { id: 'd1', ...data })), update: jest.fn(async ({ data }: any) => (stored = { ...stored, ...data })) } } as any);
        for (let i = 0; i < 25; i++) {
          await patrolRepo.observe({ provider: 'openstack', accountUid: ACCOUNT_UID, regionId: 'RegionOne', resource: { type: 'openstack_health', id: 'openstack-health:quota:vcpu' }, rangeInstanceId: null, status: 'pending', reason: `usage ${85 + (i % 10)}%`, evidence: { usagePercent: 85 + i }, now: new Date(Date.now() + i * 1000) });
        }
        expect(stored.sourceEvidence.history).toHaveLength(20);
      });
    });
  });
});
