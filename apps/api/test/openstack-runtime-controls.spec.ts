import { BadGatewayException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { InstancePowerCloudClient } from '../src/admin/instance-power-cloud';
import { RangeNodeResetService } from '../src/admin/range-node-reset.service';
import { NodeResetCloudError, RangeNodeResetCloudClient } from '../src/admin/range-node-reset-cloud.client';
import { InstanceExpiryController } from '../src/admin/instance-expiry.controller';
import { InstanceExpiryService } from '../src/admin/instance-expiry.service';
import { RangeDnsVerificationService } from '../src/admin/range-dns-verification.service';
import { encodeNovaUserDataBase64, OpenStackClient, OpenStackRequestError } from '../src/admin/openstack-client';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import {
  DnsGuestCommandClient,
  OPENSTACK_DNS_UNSUPPORTED_CODE,
  OPENSTACK_DNS_UNSUPPORTED_MESSAGE,
} from '../src/admin/dns-guest-command-client';
import { readOpenStackRangeNetworkDiagnostics } from '../src/admin/openstack-network-diagnostics';
import { RangeNetworkDiagnosticsService } from '../src/admin/range-network-diagnostics.service';
import {
  isOpenStackShelvedImage,
  resolveOpenStackPowerStopMode,
} from '../src/admin/openstack-account-client';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { SystemCloudAccountContext } from '../src/admin/system-config.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';

const AUTH_URL = 'https://keystone.private.local:5000/v3';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);
const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const IMAGE_ID = '33333333-3333-4333-8333-333333333333';
const NETWORK_ID = '44444444-4444-4444-8444-444444444444';
const SUBNET_ID = '55555555-5555-4555-8555-555555555555';
const PORT_ID = '66666666-6666-4666-8666-666666666666';
const SG_ID = '77777777-7777-4777-8777-777777777777';
const ROUTER_ID = '88888888-8888-4888-8888-888888888888';
const FIP_ID = '99999999-9999-4999-8999-999999999999';
const PF_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const SCOPE = {
  cloudWorkspaceId: 'ws-openstack-1',
  provider: 'openstack' as const,
  accountUid: ACCOUNT_UID,
};

function makeOpenStackAccount(overrides: Partial<SystemCloudAccountContext> = {}): SystemCloudAccountContext {
  return {
    provider: 'openstack',
    cloudAccountContextId: 'ctx-os-1',
    accountUid: ACCOUNT_UID,
    accountUidResolved: true,
    defaultRegion: 'RegionOne',
    defaultZoneId: 'nova',
    accessKeyId: 'app-cred-id',
    accessKeySecret: 'app-cred-secret-xyz',
    imageImportBucket: '',
    providerConfig: {
      authUrl: AUTH_URL,
      authType: 'application_credential',
      projectId: PROJECT_ID,
      novncPublicBaseUrl: 'https://portal.example.com/vnc-proxy/os1',
    },
    ...overrides,
  };
}

function makeKeystoneAuthResponse() {
  return new Response(
    JSON.stringify({
      token: {
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        project: { id: PROJECT_ID, name: 'lab-project' },
        user: { id: 'user-os-1', name: 'svc-range' },
        catalog: [
          {
            type: 'compute',
            endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://nova.private.local:8774/v2.1' }],
          },
          {
            type: 'network',
            endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://neutron.private.local:9696' }],
          },
          {
            type: 'image',
            endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://glance.private.local:9292' }],
          },
          {
            type: 'volumev3',
            endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://cinder.private.local:8776/v3/' + PROJECT_ID }],
          },
        ],
      },
    }),
    { status: 201, headers: { 'x-subject-token': 'os-token-123456', 'content-type': 'application/json' } },
  );
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-openstack-request-id': 'req-test-001' },
  });
}

describe('OpenStack runtime controls, noVNC, power (#18), reset, expiry, DNS, and diagnostics', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearOpenStackTokenCache();
    delete process.env.OPENSTACK_NOVNC_PUBLIC_BASE_URL;
    delete process.env.OPENSTACK_ECONOMICAL_STOP_MODE;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('controls OpenStack node start/stop/reboot and rewrites noVNC URL via providerConfig or env fallback', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const repo = createMemoryAdminRepository();
      const account = makeOpenStackAccount();
      const instance = await repo.createRangeInstance({
        name: 'os-range-1',
        status: 'running',
        ownerUserId: 'user-1',
        cloudProvider: 'openstack',
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { web: SERVER_ID },
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: account.cloudAccountContextId!,
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        },
      });

      let serverStatus = 'ACTIVE';
      const actionsCalled: Array<Record<string, unknown>> = [];
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/tokens')) return makeKeystoneAuthResponse();
        if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'GET') {
          return jsonResponse({
            server: {
              id: SERVER_ID,
              name: 'web-node',
              status: serverStatus,
              addresses: { private: [{ addr: '10.10.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }] },
              metadata: {
                CreatedBy: 'cyber-range-platform',
                RangeInstanceId: instance.id,
                CloudAccountUid: ACCOUNT_UID,
                CloudAccountContextId: account.cloudAccountContextId!,
                PlatformHostKey: 'web',
                PlatformUserId: 'user-1',
              },
            },
          });
        }
        if (url.endsWith(`/servers/${SERVER_ID}/action`) && method === 'POST') {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          actionsCalled.push(parsed);
          if ('os-stop' in parsed) serverStatus = 'SHUTOFF';
          if ('os-start' in parsed || 'unshelve' in parsed) serverStatus = 'ACTIVE';
          return new Response(null, { status: 202 });
        }
        if (url.endsWith(`/servers/${SERVER_ID}/remote-consoles`) && method === 'POST') {
          return jsonResponse({
            remote_console: {
              protocol: 'vnc',
              type: 'novnc',
              url: 'http://192.168.100.10:6080/vnc_auto.html?path=%3Ftoken%3Dabc123',
            },
          });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }) as typeof fetch;

      const configService = {
        getAccountContextById: jest.fn(async () => account),
        getExecutionAccountContext: jest.fn(async () => account),
      };
      const service = new RangeInstanceNodeActionsService(repo, configService as any, {} as any);
      const user = { id: 'user-1', role: 'user' as const };

      // 1. noVNC with providerConfig.novncPublicBaseUrl
      const vnc1 = await service.run(instance.id, 'web', 'open-vnc', {}, user);
      expect(vnc1).toMatchObject({
        status: 'accepted',
        action: 'open-vnc',
        webTerminalUrl: 'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?path=vnc-proxy%2Fos1%2F%3Ftoken%3Dabc123',
      });

      // 2. noVNC fallback to OPENSTACK_NOVNC_PUBLIC_BASE_URL when providerConfig omits it
      process.env.OPENSTACK_NOVNC_PUBLIC_BASE_URL = 'https://env-portal.example.com/vnc-proxy';
      const accountNoBase = makeOpenStackAccount({
        providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID },
      });
      configService.getAccountContextById.mockResolvedValue(accountNoBase);
      const vnc2 = await service.run(instance.id, 'web', 'open-vnc', {}, user);
      expect(vnc2).toMatchObject({
        webTerminalUrl: 'https://env-portal.example.com/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3Dabc123',
      });

      // 3. stop -> start (os-start) -> reboot (SOFT)
      await service.run(instance.id, 'web', 'stop', {}, user);
      await service.run(instance.id, 'web', 'start', {}, user);
      await service.run(instance.id, 'web', 'reboot', {}, user);
      expect(actionsCalled).toEqual([
        { 'os-stop': null },
        { 'os-start': null },
        { reboot: { type: 'SOFT' } },
      ]);

      // 4. DNS action on OpenStack rejected with semantic business error
      await expect(service.run(instance.id, 'web', 'verify-dns', {}, user)).rejects.toThrow(
        OPENSTACK_DNS_UNSUPPORTED_MESSAGE,
      );
    });
  });

  it('defaults OpenStack economical_stop to os-stop/os-start (#18), supports opt-in shelve/unshelve, and protects *-shelved images', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const repo = createMemoryAdminRepository();
      const user = await repo.createPlatformUser({ id: 'owner1', username: 'owner1', passwordHash: 'x', role: 'user', status: 'active' });
      const account = makeOpenStackAccount();
      const instance = await repo.createRangeInstance({
        name: 'os-single-power',
        instanceMode: 'single',
        status: 'running',
        ownerUserId: user.id,
        cloudProvider: 'openstack',
        expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
      });
      const createJob = await repo.createProvisionJob({
        rangeInstanceId: instance.id,
        jobType: 'create',
        triggeredBy: user.id,
      });
      await repo.updateProvisionJob(createJob.id, { status: 'succeeded', startedAt: new Date() });
      await repo.createBillingLedgerResource({
        cloudProvider: 'openstack',
        cloudAccountUid: ACCOUNT_UID,
        regionId: 'RegionOne',
        cloudResourceId: SERVER_ID,
        cloudResourceType: 'ecs',
        billingScope: 'user',
        ownerUserId: user.id,
        rangeInstanceId: instance.id,
        singleInstanceBatchId: 'batch-os-1',
        sourceProvisionJobId: createJob.id,
        billingStartAt: new Date(),
      });
      await repo.updateRangeInstance(instance.id, {
        lastJobId: createJob.id,
        singleInstanceBatchId: 'batch-os-1',
        singleInstanceConfig: {
          executionBackend: 'opentofu',
          cloudAccountContextId: account.cloudAccountContextId!,
          cloudAccountUid: ACCOUNT_UID,
          regionId: 'RegionOne',
          zoneId: 'nova',
          opentofuCreateJobId: createJob.id,
          baseName: 'os-single-power',
          quantityIndex: 1,
          hostKey: 'host',
          hostName: 'os-host',
          platformImageAssetId: 'asset-1',
          imageId: IMAGE_ID,
          imageDisplayName: 'Ubuntu',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
        },
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { host: SERVER_ID },
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: account.cloudAccountContextId!,
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        },
      });

      let currentStatus = 'ACTIVE';
      const dispatchedActions: string[] = [];
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/tokens')) return makeKeystoneAuthResponse();
        if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'GET') {
          return jsonResponse({
            server: {
              id: SERVER_ID,
              name: 'os-host',
              status: currentStatus,
              addresses: { net1: [{ addr: '10.20.0.5', version: 4, 'OS-EXT-IPS:type': 'fixed' }] },
              metadata: {
                CreatedBy: 'cyber-range-platform',
                RangeInstanceId: instance.id,
                PlatformUserId: user.id,
                PlatformCreateJobId: createJob.id,
              },
            },
          });
        }
        if (url.includes('/ports?') && method === 'GET') {
          return jsonResponse({
            ports: [
              {
                id: PORT_ID,
                name: 'p1',
                network_id: NETWORK_ID,
                status: 'ACTIVE',
                device_id: SERVER_ID,
                mac_address: 'fa:16:3e:00:00:01',
                fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.20.0.5' }],
                security_groups: [SG_ID],
              },
            ],
          });
        }
        if (url.includes('/os-volume_attachments') && method === 'GET') {
          return jsonResponse({ volumeAttachments: [] });
        }
        if (url.endsWith(`/servers/${SERVER_ID}/action`) && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const actionName = Object.keys(body)[0];
          dispatchedActions.push(actionName);
          if (actionName === 'os-stop') currentStatus = 'SHUTOFF';
          if (actionName === 'shelve') currentStatus = 'SHELVED_OFFLOADED';
          if (actionName === 'os-start' || actionName === 'unshelve') currentStatus = 'ACTIVE';
          return new Response(null, { status: 202 });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }) as typeof fetch;

      const cloud = new InstancePowerCloudClient();
      const configService = { getAccountContextById: jest.fn(async () => account) };
      const powerService = new InstancePowerService(repo, configService as any, cloud);
      const actor = { id: user.id, role: 'user' as const };
      const target = { kind: 'single' as const, id: instance.id };

      // Default mode MUST resolve to os-stop
      expect(resolveOpenStackPowerStopMode(account)).toBe('os-stop');

      const stopPreview = await powerService.preview(target, 'economical_stop', actor);
      const stopAccepted = await powerService.submit(target, 'economical_stop', actor, stopPreview.planDigest);
      const stopJob = await repo.updateProvisionJob(stopAccepted.items[0].jobId!, { status: 'running', startedAt: new Date() });
      const stopResult = await powerService.execute(stopJob, async () => undefined);
      expect(stopResult).toEqual({ pending: false, failed: false });
      expect(dispatchedActions).toEqual(['os-stop']);
      expect((await repo.getRangeInstanceById(instance.id))?.powerControl?.state).toBe('economical_stopped');

      // Resume defaults to os-start from SHUTOFF
      const resumePreview = await powerService.preview(target, 'resume', actor);
      const resumeAccepted = await powerService.submit(target, 'resume', actor, resumePreview.planDigest);
      const resumeJob = await repo.updateProvisionJob(resumeAccepted.items[0].jobId!, { status: 'running', startedAt: new Date() });
      await powerService.execute(resumeJob, async () => undefined);
      expect(dispatchedActions).toEqual(['os-stop', 'os-start']);

      // Explicit shelve opt-in via providerConfig.powerStopMode = 'shelve'
      const shelveAccount = makeOpenStackAccount({
        providerConfig: { ...account.providerConfig!, powerStopMode: 'shelve' },
      });
      expect(resolveOpenStackPowerStopMode(shelveAccount)).toBe('shelve');
      await cloud.stopEconomical(shelveAccount, SERVER_ID);
      await cloud.start(shelveAccount, SERVER_ID);
      expect(dispatchedActions).toEqual(['os-stop', 'os-start', 'shelve', 'unshelve']);

      // Protect *-shelved Glance images
      expect(isOpenStackShelvedImage({ name: 'web-node-shelved' })).toBe(true);
      expect(isOpenStackShelvedImage({ name: 'custom-image', properties: { shelved_at: '2026-12-14T00:00:00Z' } })).toBe(true);
      expect(isOpenStackShelvedImage({ name: 'ubuntu-22.04', properties: {} })).toBe(false);
    });
  });

  it('rebuilds OpenStack node system disk via Nova rebuild, polls REBUILD -> ACTIVE, and fails cleanly on ERROR', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const repo = createMemoryAdminRepository();
      const account = makeOpenStackAccount();
      const instance = await repo.createRangeInstance({
        name: 'os-reset-range',
        status: 'running',
        ownerUserId: 'user-1',
        cloudProvider: 'openstack',
        expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
        runtimeTopologyGraph: {
          nodes: [{ id: 'web', kind: 'ecs', label: 'Web Server', imageId: IMAGE_ID }],
        } as any,
        runtimeCredentials: {
          web: { username: 'root', password: 'StrongPassword123!' },
        },
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { web: SERVER_ID },
          resolvedImageIds: { web: IMAGE_ID },
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: account.cloudAccountContextId!,
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        },
      });
      const createJob = await repo.createProvisionJob({ rangeInstanceId: instance.id, jobType: 'create', triggeredBy: 'user-1' });
      await repo.updateProvisionJob(createJob.id, { status: 'succeeded', startedAt: new Date() });
      await repo.createProvisionJobStepLog({
        jobId: createJob.id,
        stepName: 'range_resource_inventory',
        status: 'succeeded',
        message: JSON.stringify({
          version: 1,
          rangeInstanceId: instance.id,
          executionContext: instance.resourceSummary!.executionContext,
          resources: { hostIds: { web: SERVER_ID } },
        }),
      });

      let serverStatus = 'ACTIVE';
      let rebuildPollsRemaining = 0;
      let nextRebuildTarget: 'ACTIVE' | 'ERROR' = 'ACTIVE';
      const rebuildPayloads: Array<Record<string, unknown>> = [];

      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/auth/tokens')) return makeKeystoneAuthResponse();
        if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'GET') {
          let status = serverStatus;
          if (rebuildPollsRemaining > 0) {
            rebuildPollsRemaining -= 1;
            status = 'REBUILD';
            if (rebuildPollsRemaining === 0) {
              serverStatus = nextRebuildTarget;
            }
          }
          return jsonResponse({
            server: {
              id: SERVER_ID,
              name: 'web',
              status,
              'OS-EXT-STS:task_state': status === 'REBUILD' ? 'rebuilding' : null,
              image: { id: IMAGE_ID },
              addresses: { net1: [{ addr: '10.30.0.5', version: 4, 'OS-EXT-IPS:type': 'fixed' }] },
              metadata: {
                CreatedBy: 'cyber-range-platform',
                RangeInstanceId: instance.id,
                CloudAccountUid: ACCOUNT_UID,
                CloudAccountContextId: account.cloudAccountContextId!,
                PlatformHostKey: 'web',
                PlatformUserId: 'user-1',
                PlatformCreateJobId: createJob.id,
              },
            },
          });
        }
        if (url.includes('/ports?') && method === 'GET') {
          return jsonResponse({
            ports: [
              {
                id: PORT_ID,
                name: 'web-port',
                network_id: NETWORK_ID,
                status: 'ACTIVE',
                device_id: SERVER_ID,
                mac_address: 'fa:16:3e:aa:bb:cc',
                fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.30.0.5' }],
                security_groups: [SG_ID],
              },
            ],
          });
        }
        if (url.includes('/os-volume_attachments') && method === 'GET') {
          return jsonResponse({ volumeAttachments: [] });
        }
        if (url.endsWith(`/v2/images/${IMAGE_ID}`) && method === 'GET') {
          return jsonResponse({ id: IMAGE_ID, name: 'ubuntu', status: 'active' });
        }
        if (url.endsWith(`/servers/${SERVER_ID}/action`) && method === 'POST') {
          rebuildPayloads.push(JSON.parse(String(init?.body ?? '{}')));
          rebuildPollsRemaining = 1;
          return new Response(null, { status: 202 });
        }
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      }) as typeof fetch;

      const cloud = new RangeNodeResetCloudClient();
      const configService = { getExecutionAccountContext: jest.fn(async () => account) };
      const resetService = new RangeNodeResetService(repo, configService as any, cloud, {} as any);
      const actor = { id: 'user-1', role: 'user' as const };

      const preview = await resetService.preview(instance.id, 'web', actor);
      expect(preview.provider).toBe('openstack');
      expect(preview.hasDns).toBe(false);

      const enqueued = await resetService.enqueue(
        instance.id,
        'web',
        { planDigest: preview.planDigest, confirmedNodeName: preview.nodeName },
        actor,
      );
      const claimed = await repo.updateProvisionJob(enqueued.jobId, { status: 'running', startedAt: new Date() });
      await resetService.execute(claimed, async () => undefined);

      expect(rebuildPayloads).toEqual([
        {
          rebuild: {
            imageRef: IMAGE_ID,
            adminPass: 'StrongPassword123!',
          },
        },
      ]);
      const stepNames = (await repo.listProvisionJobStepLogs(claimed.id)).map((s) => s.stepName);
      expect(stepNames).toContain('node_reset_verified');
      await repo.updateProvisionJob(claimed.id, { status: 'succeeded', finishedAt: new Date() });

      // ERROR state during rebuild fails explicitly
      serverStatus = 'ACTIVE';
      nextRebuildTarget = 'ERROR';
      const preview2 = await resetService.preview(instance.id, 'web', actor);
      const enqueued2 = await resetService.enqueue(
        instance.id,
        'web',
        { planDigest: preview2.planDigest, confirmedNodeName: preview2.nodeName },
        actor,
      );
      const claimed2 = await repo.updateProvisionJob(enqueued2.jobId, { status: 'running', startedAt: new Date() });
      await expect(resetService.execute(claimed2, async () => undefined)).rejects.toThrow('RESET_OPENSTACK_REBUILD_ERROR');
    });
  });

  it('updates OpenStack instance expiry purely in DB with audit log and zero cloud timer API calls', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const repo = createMemoryAdminRepository();
      const user = await repo.createPlatformUser({ id: 'owner-exp', username: 'owner-exp', passwordHash: 'x', role: 'user', status: 'active' });
      const initialExpiry = new Date(Date.now() + 2 * 3600_000).toISOString();
      const nextExpiry = new Date(Date.now() + 5 * 3600_000).toISOString();
      const instance = await repo.createRangeInstance({
        name: 'os-exp-instance',
        instanceMode: 'single',
        status: 'running',
        ownerUserId: user.id,
        cloudProvider: 'openstack',
        expiresAt: initialExpiry,
        singleInstanceConfig: {
          executionBackend: 'opentofu',
          cloudAccountContextId: 'ctx-os-1',
          cloudAccountUid: ACCOUNT_UID,
          regionId: 'RegionOne',
          zoneId: 'nova',
          baseName: 'os-exp',
          quantityIndex: 1,
          hostKey: 'host',
          hostName: 'os-exp',
          platformImageAssetId: 'asset-1',
          imageId: IMAGE_ID,
          imageDisplayName: 'Ubuntu',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
        },
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { host: SERVER_ID },
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: 'ctx-os-1',
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        },
      });

      const cloud = { modifyReleaseTime: jest.fn() };
      const powerService = new InstancePowerService(repo, {} as any, cloud as any);
      const expiryService = new InstanceExpiryService(repo, powerService, {} as any, cloud as any);
      const actor = { id: user.id, role: 'user' as const };
      const target = { kind: 'single' as const, id: instance.id };

      // Past date rejected
      await expect(
        expiryService.preview(target, actor, new Date(Date.now() - 60_000).toISOString()),
      ).rejects.toThrow('晚于当前时间');

      // Exceeding 1095-day limit rejected
      await expect(
        expiryService.preview(target, actor, new Date(Date.now() + 1200 * 86_400_000).toISOString()),
      ).rejects.toThrow('允许上限');

      const preview = await expiryService.preview(target, actor, nextExpiry);
      const submitted = await expiryService.submit(target, actor, nextExpiry, preview.planDigest);
      expect(submitted.status).toBe('accepted');
      expect(cloud.modifyReleaseTime).not.toHaveBeenCalled();

      const updated = await repo.getRangeInstanceById(instance.id);
      expect(updated?.expiresAt?.toISOString()).toBe(nextExpiry);
      const job = await repo.getProvisionJobById(submitted.items[0].jobId);
      expect(job?.status).toBe('succeeded');
      const steps = await repo.listProvisionJobStepLogs(submitted.items[0].jobId);
      expect(steps.some((s) => s.stepName === 'expiry_db_only_updated')).toBe(true);
    });
  });

  it('rejects OpenStack guest DNS commands with clear semantic ConflictException', async () => {
    const client = new DnsGuestCommandClient();
    const account = makeOpenStackAccount();
    for (const call of [
      () => client.assertOwned({} as any, 'web', SERVER_ID, account),
      () => client.submit(account, SERVER_ID, 'echo hi', 'nonce-1'),
      () => client.read(account, 'inv-1', SERVER_ID),
    ]) {
      try {
        await call();
        throw new Error('Expected ConflictException');
      } catch (error) {
        expect(error).toBeInstanceOf(ConflictException);
        const body = (error as ConflictException).getResponse() as { code?: string; message?: string };
        expect(body.code).toBe(OPENSTACK_DNS_UNSUPPORTED_CODE);
        expect(body.message).toBe(OPENSTACK_DNS_UNSUPPORTED_MESSAGE);
      }
    }
  });

  it('inspects OpenStack Nova + Neutron network topology diagnostics with provider-aware RegionOne/nova', async () => {
    const account = makeOpenStackAccount();
    const instance = {
      id: 'range-os-diag-1',
      name: 'os-diag',
      instanceMode: 'range' as const,
      cloudProvider: 'openstack' as const,
      ownerUserId: 'user-1',
      resourceSummary: {
        mode: 'opentofu' as const,
        vpcId: NETWORK_ID,
        hostIds: { web: SERVER_ID },
        subnetIds: { dmz: SUBNET_ID },
        securityGroupIds: { webSg: SG_ID },
        natGatewayIds: { router: ROUTER_ID },
        eipAllocationIds: { entry: FIP_ID },
        dnatEntryIds: { webHttp: `${FIP_ID}:${PF_ID}` },
        executionContext: {
          provider: 'openstack' as const,
          cloudAccountContextId: account.cloudAccountContextId!,
          cloudAccountUid: ACCOUNT_UID,
          regionId: 'RegionOne',
          zoneId: 'nova',
        },
      },
    } as any;

    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/auth/tokens')) return makeKeystoneAuthResponse();
      if (url.includes('/servers/detail')) {
        return jsonResponse({
          servers: [
            {
              id: SERVER_ID,
              name: 'web',
              status: 'ACTIVE',
              flavor: { id: 'flv-1', original_name: 'm1.medium' },
              addresses: {
                net1: [
                  { addr: '10.40.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' },
                  { addr: '203.0.113.50', version: 4, 'OS-EXT-IPS:type': 'floating' },
                ],
              },
              metadata: { RangeInstanceId: instance.id, CloudAccountUid: ACCOUNT_UID, PlatformUserId: 'user-1' },
            },
          ],
        });
      }
      if (url.includes('/v2.0/subnets')) {
        return jsonResponse({
          subnets: [
            {
              id: SUBNET_ID,
              name: 'dmz',
              network_id: NETWORK_ID,
              cidr: '10.40.0.0/24',
            },
          ],
        });
      }
      if (url.includes('/v2.0/ports')) {
        return jsonResponse({
          ports: [
            {
              id: PORT_ID,
              name: 'web-port',
              network_id: NETWORK_ID,
              status: 'ACTIVE',
              device_id: SERVER_ID,
              device_owner: 'compute:nova',
              mac_address: 'fa:16:3e:11:22:33',
              fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.40.0.10' }],
              security_groups: [SG_ID],
            },
          ],
        });
      }
      if (url.includes('/v2.0/security-groups')) {
        return jsonResponse({
          security_groups: [
            {
              id: SG_ID,
              name: 'web-sg',
              tags: [`RangeInstanceId=${instance.id}`],
              security_group_rules: [
                { direction: 'ingress', protocol: 'tcp', port_range_min: 80, port_range_max: 80, remote_ip_prefix: '0.0.0.0/0' },
              ],
            },
          ],
        });
      }
      if (url.includes('/v2.0/routers')) {
        return jsonResponse({
          routers: [
            {
              id: ROUTER_ID,
              name: 'range-router',
              status: 'ACTIVE',
              admin_state_up: true,
              external_gateway_info: {
                network_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
                enable_snat: true,
                external_fixed_ips: [{ ip_address: '203.0.113.1' }],
              },
              tags: [`RangeInstanceId=${instance.id}`],
            },
          ],
        });
      }
      if (url.includes(`/v2.0/floatingips/${FIP_ID}/port_forwardings`)) {
        return jsonResponse({
          port_forwardings: [
            {
              id: PF_ID,
              protocol: 'tcp',
              internal_ip_address: '10.40.0.10',
              internal_port: 80,
              internal_port_id: PORT_ID,
              external_port: 8080,
            },
          ],
        });
      }
      if (url.includes('/v2.0/floatingips')) {
        return jsonResponse({
          floatingips: [
            {
              id: FIP_ID,
              floating_ip_address: '203.0.113.50',
              fixed_ip_address: '10.40.0.10',
              floating_network_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
              router_id: ROUTER_ID,
              port_id: PORT_ID,
              status: 'ACTIVE',
              tags: [`RangeInstanceId=${instance.id}`],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const diag = await readOpenStackRangeNetworkDiagnostics(instance, account);
    expect(diag.status).toBe('succeeded');
    expect(diag.provider).toBe('openstack');
    expect(diag.regionId).toBe('RegionOne');
    expect(diag.health.healthy).toBe(true);
    expect(diag.instances[0]).toMatchObject({ nodeId: 'web', instanceId: SERVER_ID, online: true, privateIp: '10.40.0.10' });
    expect(diag.networkInterfaces[0]).toMatchObject({ networkInterfaceId: PORT_ID, ipMatched: true });
    expect(diag.forwardEntries[0]).toMatchObject({ externalPort: '8080', internalPort: '80', status: 'Available' });

    // End-to-end through RangeNetworkDiagnosticsService with ledger validation
    const prisma = {
      billingLedgerResource: {
        findMany: jest.fn(async () => [
          {
            cloudResourceId: SERVER_ID,
            ownerUserId: 'user-1',
            rangeInstanceId: instance.id,
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
          },
        ]),
      },
    };
    const svc = new RangeNetworkDiagnosticsService(
      prisma as any,
      { getExecutionAccountContext: jest.fn(async () => account) } as any,
    );
    const serviceResult = await svc.get(instance, { id: 'user-1', role: 'user' });
    expect(serviceResult.status).toBe('succeeded');
    expect((serviceResult as any).provider).toBe('openstack');
  });

  describe('OpenStack runtime controls hardening (P1-1..4, P2-1/2/6, #3 dispatchPower & #6 DNS auto-schedule)', () => {
    const OTHER_PROJECT_ID = '99999999-bbbb-4999-8999-999999999999';
    const NET_A_ID = '44444444-4444-4444-8444-444444444441';
    const NET_B_ID = '44444444-4444-4444-8444-444444444442';
    const SUBNET_A_ID = '55555555-5555-4555-8555-555555555551';
    const SUBNET_B_ID = '55555555-5555-4555-8555-555555555552';
    const PORT_A_ID = '66666666-6666-4666-8666-666666666660';
    const PORT_B_ID = '66666666-6666-4666-8666-666666666662';
    const H_SG_ID = '77777777-7777-4777-8777-777777777777';
    const makeAccount = makeOpenStackAccount;
    const makeKeystoneResponse = makeKeystoneAuthResponse;
    const rJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    it('P1-1 & P2-6: delegates pack-image before creating, checks ownership on fallback, returns structured DNS 409 & verifies Keystone project on node actions', async () => {
      await runInCloudWorkspace(SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = makeAccount();
        const instance = await repo.createRangeInstance({
          name: 'os-pack-h', status: 'running', ownerUserId: 'user-1', cloudProvider: 'openstack',
          resourceSummary: { mode: 'opentofu', hostIds: { web: SERVER_ID }, executionContext: { provider: 'openstack', cloudAccountContextId: account.cloudAccountContextId!, cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova' } },
        });
        const callOrder: string[] = [];
        const packedImages = {
          begin: jest.fn(async () => ({ id: 'art-1', createdAt: new Date(), submissionToken: 'tok-1', status: 'pending' })),
          updateClaimed: jest.fn(async (_id: string, _tok: string, patch: any) => { callOrder.push(`updateClaimed:${patch.imageId ? 'withImageId' : (patch.status ?? 'patch')}`); return { id: 'art-1' }; }),
          submitOpenStackImage: jest.fn(async () => { callOrder.push('submitOpenStackImage'); return { ImageId: IMAGE_ID }; }),
          persistAsset: jest.fn(async () => ({ platformImageAsset: { id: 'asset-1' } })),
          upsertLedger: jest.fn(async () => undefined),
          endSubmission: jest.fn(async () => undefined),
        };
        jest.spyOn(repo, 'withPackedImageArtifactClaim').mockImplementation(async (_id, _tok, work) => work(repo));
        jest.spyOn(repo, 'getPackedImageArtifact').mockResolvedValue({ id: 'art-1' } as any);
        jest.spyOn(repo, 'updatePackedImageArtifact').mockResolvedValue({ id: 'art-1' } as any);
        const svc = new RangeInstanceNodeActionsService(repo, { getAccountContextById: jest.fn(async () => account) } as any, packedImages as any);
        await svc.run(instance.id, 'web', 'pack-image', { displayName: 'web-snap' }, { id: 'user-1', role: 'user' });
        expect(callOrder).toEqual(['submitOpenStackImage', 'updateClaimed:withImageId']);

        // Fallback ownership failure never marks 'creating'
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => String(input).endsWith('/auth/tokens') ? makeKeystoneResponse() : rJson({ server: { id: SERVER_ID, name: 'foreign', status: 'ACTIVE', addresses: {}, metadata: { RangeInstanceId: 'other-range' } } })) as typeof fetch;
        const fbPacked = { begin: jest.fn(async () => ({ id: 'art-2', createdAt: new Date(), submissionToken: 'tok-2' })), updateClaimed: jest.fn(async () => ({})), endSubmission: jest.fn(async () => undefined) };
        const fbSvc = new RangeInstanceNodeActionsService(repo, { getAccountContextById: jest.fn(async () => account) } as any, fbPacked as any);
        await expect(fbSvc.run(instance.id, 'web', 'pack-image', { displayName: 'bad' }, { id: 'user-1', role: 'user' })).rejects.toThrow(BadGatewayException);
        expect(fbPacked.updateClaimed.mock.calls.some((c: any[]) => c[2]?.status === 'creating')).toBe(false);

        // Structured DNS 409 & project identity check on stop
        try { await fbSvc.run(instance.id, 'web', 'verify-dns', {}, { id: 'user-1', role: 'user' }); throw new Error('expected'); }
        catch (err) { expect(err).toBeInstanceOf(ConflictException); expect((err as ConflictException).getResponse()).toMatchObject({ code: OPENSTACK_DNS_UNSUPPORTED_CODE }); }

        clearOpenStackTokenCache();
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
          if (String(input).endsWith('/auth/tokens')) return new Response(JSON.stringify({ token: { expires_at: new Date(Date.now() + 3600_000).toISOString(), project: { id: OTHER_PROJECT_ID, name: 'other' }, catalog: [] } }), { status: 201, headers: { 'x-subject-token': 'tok-other', 'content-type': 'application/json' } });
          throw new Error('should not call Nova');
        }) as typeof fetch;
        await expect(fbSvc.run(instance.id, 'web', 'stop', {}, { id: 'user-1', role: 'user' })).rejects.toThrow('项目身份与冻结记录不符');
      });
    });

    it('P1-2/3 & P2-1: Nova rebuild compute 2.93 + base64 + secret redaction + anti-false-convergence + listPorts error propagation', async () => {
      const plain = '#cloud-config\npassword: SuperSecretUserData999!\n';
      const b64 = Buffer.from('#cloud-config\nhostname: web\n', 'utf8').toString('base64');
      expect(encodeNovaUserDataBase64(plain)).toBe(Buffer.from(plain, 'utf8').toString('base64'));
      expect(encodeNovaUserDataBase64(b64)).toBe(b64);

      const headers: Array<Record<string, string>> = [];
      let failNext = false;
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/auth/tokens')) return makeKeystoneResponse();
        if (url.endsWith(`/servers/${SERVER_ID}/action`)) {
          headers.push(Object.fromEntries(new Headers(init?.headers).entries()));
          return failNext ? rJson({ badRequest: { message: `Invalid user_data=${plain} adminPass=TopSecretPass!` } }, 400) : new Response(null, { status: 202 });
        }
        throw new Error(`Unexpected: ${url}`);
      }) as typeof fetch;

      const client = new OpenStackClient({ ...makeAccount().providerConfig!, accessKeyId: 'ak', accessKeySecret: 'sk', regionId: 'RegionOne' });
      await client.serverAction(SERVER_ID, 'rebuild', { rebuild: { imageRef: IMAGE_ID, adminPass: 'TopSecretPass!', userData: plain } });
      expect(headers[0]['openstack-api-version']).toBe('compute 2.93');
      failNext = true;
      try {
        await client.serverAction(SERVER_ID, 'rebuild', { rebuild: { imageRef: IMAGE_ID, adminPass: 'TopSecretPass!', userData: plain } });
        throw new Error('expected');
      } catch (err) {
        expect(err).toBeInstanceOf(OpenStackRequestError);
        expect((err as Error).message).not.toContain('SuperSecretUserData999!');
        expect((err as Error).message).not.toContain('TopSecretPass!');
      }

      // Anti-poll-0 false convergence + listPorts error propagation
      await runInCloudWorkspace(SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = makeAccount();
        const inst = await repo.createRangeInstance({
          name: 'os-race', status: 'running', ownerUserId: 'user-1', cloudProvider: 'openstack', expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
          runtimeTopologyGraph: { nodes: [{ id: 'web', kind: 'ecs', label: 'Web', imageId: IMAGE_ID }] } as any,
          runtimeCredentials: { web: { username: 'root', password: 'StrongPassword123!' } },
          resourceSummary: { mode: 'opentofu', hostIds: { web: SERVER_ID }, resolvedImageIds: { web: IMAGE_ID }, executionContext: { provider: 'openstack', cloudAccountContextId: account.cloudAccountContextId!, cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova' } },
        });
        const cj = await repo.createProvisionJob({ rangeInstanceId: inst.id, jobType: 'create', triggeredBy: 'user-1' });
        await repo.updateProvisionJob(cj.id, { status: 'succeeded', startedAt: new Date() });
        await repo.createProvisionJobStepLog({ jobId: cj.id, stepName: 'range_resource_inventory', status: 'succeeded', message: JSON.stringify({ version: 1, rangeInstanceId: inst.id, executionContext: inst.resourceSummary!.executionContext, resources: { hostIds: { web: SERVER_ID } } }) });

        let polls = 0; let sent = false; let failPorts = false;
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input); const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/tokens')) return makeKeystoneResponse();
          if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'GET') {
            if (sent) polls += 1;
            return rJson({ server: { id: SERVER_ID, name: 'web', status: 'ACTIVE', updated: sent && polls >= 3 ? '2026-12-14T10:01:30Z' : '2026-12-14T10:00:00Z', 'OS-EXT-STS:task_state': null, image: { id: IMAGE_ID }, addresses: { net1: [{ addr: '10.30.0.5', version: 4, 'OS-EXT-IPS:type': 'fixed' }] }, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: inst.id, CloudAccountUid: ACCOUNT_UID, CloudAccountContextId: account.cloudAccountContextId!, PlatformHostKey: 'web', PlatformUserId: 'user-1', PlatformCreateJobId: cj.id } } });
          }
          if (url.includes('/ports?') && method === 'GET') return failPorts ? new Response('Down', { status: 503 }) : rJson({ ports: [{ id: PORT_A_ID, name: 'p1', network_id: NET_A_ID, status: 'ACTIVE', device_id: SERVER_ID, fixed_ips: [{ subnet_id: SUBNET_A_ID, ip_address: '10.30.0.5' }], security_groups: [SG_ID] }] });
          if (url.includes('/os-volume_attachments')) return rJson({ volumeAttachments: [] });
          if (url.endsWith(`/v2/images/${IMAGE_ID}`)) return rJson({ id: IMAGE_ID, name: 'ubuntu', status: 'active' });
          if (url.endsWith(`/servers/${SERVER_ID}/action`) && method === 'POST') { sent = true; return new Response(null, { status: 202 }); }
          throw new Error(`Unexpected: ${method} ${url}`);
        }) as typeof fetch;

        const cloud = new RangeNodeResetCloudClient();
        const resetSvc = new RangeNodeResetService(repo, { getExecutionAccountContext: jest.fn(async () => account) } as any, cloud, {} as any);
        const preview = await resetSvc.preview(inst.id, 'web', { id: 'user-1', role: 'user' });
        const enq = await resetSvc.enqueue(inst.id, 'web', { planDigest: preview.planDigest, confirmedNodeName: preview.nodeName }, { id: 'user-1', role: 'user' });
        await resetSvc.execute(await repo.updateProvisionJob(enq.jobId, { status: 'running', startedAt: new Date() }), async () => undefined);
        expect(polls).toBeGreaterThanOrEqual(3);
        failPorts = true;
        await expect(cloud.host(account, SERVER_ID)).rejects.toThrow(NodeResetCloudError);
      });
    });

    it('P1-4 & P2-2: expiry controller +10m bypass/5m lock/isReadOnly guard, and multi-network diagnostics + error sanitization', async () => {
      const repo = createMemoryAdminRepository();
      const user = await repo.createPlatformUser({ id: 'exp-u1', username: 'exp-u1', passwordHash: 'x', role: 'user', status: 'active' });
      const powerSvc = new InstancePowerService(repo, {} as any, { modifyReleaseTime: jest.fn() } as any);
      const expirySvc = new InstanceExpiryService(repo, powerSvc, {} as any, { modifyReleaseTime: jest.fn() } as any);
      const ctrl = new InstanceExpiryController(expirySvc, powerSvc, {} as any);
      await runInCloudWorkspace(SCOPE, async () => {
        const inst = await repo.createRangeInstance({
          name: 'os-exp', instanceMode: 'single', status: 'running', ownerUserId: user.id, cloudProvider: 'openstack', expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
          singleInstanceConfig: { executionBackend: 'opentofu', cloudAccountContextId: 'ctx-os-ctrl', cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova', hostKey: 'host' } as any,
          resourceSummary: { mode: 'opentofu', hostIds: { host: SERVER_ID }, executionContext: { provider: 'openstack', cloudAccountContextId: 'ctx-os-ctrl', cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova' } },
        });
        const plus10 = new Date(Date.now() + 10 * 60_000).toISOString();
        expect((await ctrl.preview({ adminUser: { id: user.id, role: 'user' } } as any, 'single', inst.id, plus10)).expiresAt).toBe(plus10);
        await repo.updateRangeInstance(inst.id, { expiresAt: new Date(Date.now() + 3 * 60_000) });
        await expect(expirySvc.preview({ kind: 'single', id: inst.id }, { id: user.id, role: 'user' }, plus10)).rejects.toThrow('不足 5 分钟');
      });
      await runInCloudWorkspace({ ...SCOPE, isReadOnly: true }, async () => {
        const plus1h = new Date(Date.now() + 3600_000).toISOString();
        await expect(expirySvc.preview({ kind: 'single', id: 'any' }, { id: user.id, role: 'user' }, plus1h)).rejects.toThrow(ForbiddenException);
        await expect(expirySvc.submit({ kind: 'single', id: 'any' }, { id: user.id, role: 'user' }, plus1h, 'a'.repeat(64))).rejects.toThrow(ForbiddenException);
        await expect(expirySvc.execute({ id: 'j1', jobType: 'change_expiry' } as any, async () => undefined)).rejects.toThrow(ForbiddenException);
      });

      // Multi-network diagnostics + sanitized error
      const account = makeAccount();
      const multiInst = { id: 'range-multi', name: 'multi', instanceMode: 'range', cloudProvider: 'openstack', ownerUserId: 'u1', resourceSummary: { mode: 'opentofu', vpcId: NET_A_ID, hostIds: { web: SERVER_ID }, subnetIds: { netA: SUBNET_A_ID, netB: SUBNET_B_ID }, securityGroupIds: { sg: SG_ID }, executionContext: { provider: 'openstack', cloudAccountContextId: account.cloudAccountContextId!, cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne', zoneId: 'nova' } } } as any;
      const queriedNets: string[] = [];
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/auth/tokens')) return makeKeystoneResponse();
        if (url.includes('/servers/detail')) return rJson({ servers: [{ id: SERVER_ID, name: 'web', status: 'ACTIVE', addresses: { netA: [{ addr: '10.1.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }], netB: [{ addr: '10.2.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }] }, metadata: { RangeInstanceId: multiInst.id, CloudAccountUid: ACCOUNT_UID, PlatformUserId: 'u1' } }] });
        if (url.includes('/v2.0/subnets')) return rJson({ subnets: [{ id: SUBNET_A_ID, name: 'sA', network_id: NET_A_ID, cidr: '10.1.0.0/24' }, { id: SUBNET_B_ID, name: 'sB', network_id: NET_B_ID, cidr: '10.2.0.0/24' }] });
        if (url.includes('/v2.0/ports')) { const n = new URL(url).searchParams.get('network_id') ?? ''; queriedNets.push(n); return rJson({ ports: [n === NET_A_ID ? { id: PORT_A_ID, network_id: NET_A_ID, status: 'ACTIVE', device_id: SERVER_ID, fixed_ips: [{ subnet_id: SUBNET_A_ID, ip_address: '10.1.0.10' }], security_groups: [SG_ID] } : { id: PORT_B_ID, network_id: NET_B_ID, status: 'ACTIVE', device_id: SERVER_ID, fixed_ips: [{ subnet_id: SUBNET_B_ID, ip_address: '10.2.0.10' }], security_groups: [SG_ID] }] }); }
        if (url.includes('/v2.0/security-groups')) return rJson({ security_groups: [{ id: SG_ID, name: 'sg', security_group_rules: [{ direction: 'ingress', protocol: 'tcp', port_range_min: 22, port_range_max: 22 }] }] });
        return rJson({ routers: [], floatingips: [] });
      }) as typeof fetch;
      const diag = await readOpenStackRangeNetworkDiagnostics(multiInst, account);
      expect(queriedNets).toEqual(expect.arrayContaining([NET_A_ID, NET_B_ID]));
      expect(diag.networkInterfaces).toHaveLength(2);

      clearOpenStackTokenCache();
      globalThis.fetch = jest.fn(async () => { throw new TypeError('internal-secret-token-xyz-leak'); }) as typeof fetch;
      try { await readOpenStackRangeNetworkDiagnostics(multiInst, account); throw new Error('expected'); }
      catch (err) { expect(err).toBeInstanceOf(BadGatewayException); expect((err as Error).message).not.toContain('internal-secret-token-xyz-leak'); }
    });

    it('#6 & #3: RangeDnsVerificationService skips OpenStack cleanly and TeachingInstancesService.dispatchPower routes OpenStack', async () => {
      const range: any = { id: 'range-os-1', instanceMode: 'range', status: 'running', cloudProvider: 'openstack', ownerUserId: 'u1', lastJobId: 'job-1', runtimeTopologyGraph: { nodes: [{ id: 'win', kind: 'ecs', dns: { servers: ['10.10.0.5'], nicIds: ['nic-1'] }, nics: [{ id: 'nic-1', privateIp: '10.10.0.20', switchId: 'sw-1' }] }] }, resourceSummary: { mode: 'opentofu', hostIds: { win: SERVER_ID }, executionContext: { provider: 'openstack', cloudAccountContextId: 'ctx-os-ctrl', cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne' } } };
      const dnsClient = { assertOwned: jest.fn(), submit: jest.fn(), read: jest.fn() };
      const dnsRepo = { getRangeInstanceById: jest.fn(async () => range), listProvisionJobs: jest.fn(async () => []), getProvisionJobById: jest.fn(async () => ({ status: 'succeeded', rangeInstanceId: range.id })), updateRangeInstanceDnsState: jest.fn(async () => true) };
      const dnsSvc = new RangeDnsVerificationService(dnsRepo as any, { getAccountContextById: jest.fn(async () => makeAccount()), runInWorkspace: jest.fn() } as any, dnsClient as any, { check: jest.fn(async () => ({ source: { provider: 'openstack', cloudAccountUid: ACCOUNT_UID, cloudAccountContextId: 'ctx-os-ctrl' }, scope: { workspaceId: SCOPE.cloudWorkspaceId, attemptId: 'a1', paperItemId: 'p1', learnerId: 'u1' } })) } as any);
      expect(dnsSvc.scheduleAll('range-os-1', 'job-1', SCOPE.cloudWorkspaceId, { provider: 'openstack' })).toEqual({ skipped: true, reason: OPENSTACK_DNS_UNSUPPORTED_CODE });
      expect(await dnsSvc.verifyAll('range-os-1', 'job-1')).toEqual({ skipped: true, reason: OPENSTACK_DNS_UNSUPPORTED_CODE });
      await expect(dnsSvc.verify('range-os-1', 'win', { id: 'u1', role: 'user' })).rejects.toThrow(ConflictException);
      await expect(dnsSvc.teachingDns('range-os-1', 'win', 'u1', SCOPE.cloudWorkspaceId, false, 'hash')).rejects.toThrow(ConflictException);
      expect(dnsClient.submit).not.toHaveBeenCalled();

      // TeachingInstancesService.dispatchPower OpenStack routing & tencent rejection
      const mkPower = (provider: 'openstack' | 'tencent_cloud', planProvider?: 'openstack' | 'tencent_cloud') => {
        const startedAt = new Date('2026-12-14T10:00:00.000Z');
        const future = new Date(Date.now() + 3600_000);
        const job: any = { id: 'j-p', rangeInstanceId: 's-1', cloudWorkspaceId: SCOPE.cloudWorkspaceId, jobType: 'economical_stop', status: 'running', triggeredBy: 'admin-1', startedAt };
        const tx: any = { platformUser: { findUnique: jest.fn(async () => ({ id: 'admin-1', username: 'admin', role: 'admin' })) }, cloudWorkspace: { findUnique: jest.fn(async () => ({ provider })) } };
        const svc = new TeachingInstancesService({ $transaction: jest.fn(async (w: any) => w(tx)) } as any, {} as any, {} as any, {} as any);
        jest.spyOn(svc as any, 'lockSingleTarget').mockResolvedValue({ id: 's-1', name: 's', instanceMode: 'single', status: 'running', cloudProvider: provider, cloudWorkspaceId: SCOPE.cloudWorkspaceId, ownerUserId: 'l1', expiresAt: future, updatedAt: startedAt, lastJobId: job.id, lastJob: job, singleInstanceConfig: { hostKey: 'ecs', cloudAccountContextId: 'ctx-1', cloudAccountUid: ACCOUNT_UID, regionId: 'RegionOne' }, resourceSummary: { mode: 'opentofu', hostIds: { ecs: SERVER_ID } }, powerControl: { jobId: job.id, phase: 'stopping', state: 'running' } });
        jest.spyOn(svc as any, 'readyPower').mockResolvedValue({ deadline: future.valueOf(), account: { id: 'ctx-1', accountUid: ACCOUNT_UID, cloudWorkspaceId: SCOPE.cloudWorkspaceId, provider, regionId: 'RegionOne', updatedAt: startedAt } });
        const plan: any = { target: { kind: 'single', id: 's-1' }, instanceId: 's-1', cloudWorkspaceId: SCOPE.cloudWorkspaceId, instanceMode: 'single', ownerUserId: 'l1', provider: planProvider, cloudAccountContextId: 'ctx-1', accountUid: ACCOUNT_UID, regionId: 'RegionOne', workspaceDelegated: true, expiresAt: future.toISOString(), hosts: [{ nodeId: 'ecs', instanceId: SERVER_ID }] };
        return { svc, job, plan };
      };
      const os1 = mkPower('openstack', undefined);
      expect(await os1.svc.dispatchPower(os1.job, os1.plan, async () => 'ok-os')).toBe('ok-os');
      const tc = mkPower('tencent_cloud', 'tencent_cloud');
      await expect(tc.svc.dispatchPower(tc.job, tc.plan, async () => 'nope')).rejects.toThrow('POWER_ACTOR_NO_LONGER_AUTHORIZED');
    });
  });
});
