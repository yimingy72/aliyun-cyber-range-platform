import { ConflictException } from '@nestjs/common';
import {
  AliyunEcsResourceClient,
  PlatformResourceReconciliationService,
} from '../src/provisioning/platform-resource-reconciliation.service';
import {
  OPENSTACK_DNS_UNSUPPORTED_CODE,
  OPENSTACK_DNS_UNSUPPORTED_MESSAGE,
} from '../src/admin/dns-guest-command-client';
import { RangeDnsVerificationService } from '../src/admin/range-dns-verification.service';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import {
  probeOpenStackWorkspaceHealth,
  resolveOpenStackQuotaThreshold,
} from '../src/admin/openstack-health-patrol';
import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import { ResourcePatrolCloudClient } from '../src/admin/resource-patrol-cloud-client';
import { clearOpenStackTokenCache } from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { SystemCloudAccountContext } from '../src/admin/system-config.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { createMemoryResourcePatrolRepository } from './support/create-memory-resource-patrol-repository';

const AUTH_URL = 'https://keystone.review.local:5000/v3';
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);

const OS_SCOPE = {
  cloudWorkspaceId: 'ws-os-review',
  provider: 'openstack' as const,
  accountUid: ACCOUNT_UID,
};

function makeOpenStackAccount(): SystemCloudAccountContext {
  return {
    provider: 'openstack',
    cloudAccountContextId: 'ctx-os-review',
    accountUid: ACCOUNT_UID,
    accountUidResolved: true,
    defaultRegion: 'RegionOne',
    defaultZoneId: 'nova',
    accessKeyId: 'review-ak',
    accessKeySecret: 'review-sk',
    imageImportBucket: '',
    providerConfig: {
      authUrl: AUTH_URL,
      authType: 'application_credential',
      projectId: PROJECT_ID,
    },
  };
}

function makeKeystoneAuth(options: { includeSwift?: boolean } = {}) {
  const catalog = [
    {
      type: 'compute',
      endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://nova.review.local:8774/v2.1' }],
    },
    {
      type: 'network',
      endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://neutron.review.local:9696' }],
    },
    {
      type: 'image',
      endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://glance.review.local:9292' }],
    },
    {
      type: 'volumev3',
      endpoints: [{ interface: 'public', region_id: 'RegionOne', url: `https://cinder.review.local:8776/v3/${PROJECT_ID}` }],
    },
    ...(options.includeSwift
      ? [
          {
            type: 'object-store',
            endpoints: [
              { interface: 'public', region_id: 'RegionOne', url: `https://swift.review.local:8080/v1/AUTH_${PROJECT_ID}` },
            ],
          },
        ]
      : []),
  ];
  return new Response(
    JSON.stringify({
      token: {
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        project: { id: PROJECT_ID, name: 'review-proj' },
        catalog,
      },
    }),
    { status: 201, headers: { 'x-subject-token': 'review-token-123', 'content-type': 'application/json' } },
  );
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Round 2 Review Fixes (#2 reconciliation, #6 DNS auto-schedule, dispatchPower, #20 OpenStack health patrol)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearOpenStackTokenCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('#2 PlatformResourceReconciliationService OpenStack support', () => {
    it('blocks OpenStack credentials from calling Aliyun DescribeInstances or TagResources', async () => {
      const fetchMock = jest.fn();
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const client = new AliyunEcsResourceClient({} as any);
      const osCreds = {
        provider: 'openstack' as const,
        accessKeyId: 'os-ak',
        accessKeySecret: 'os-sk',
        regionId: 'RegionOne',
        accountUid: ACCOUNT_UID,
        accountUidResolved: true,
        cloudAccountContextId: 'ctx-os-review',
        providerConfig: makeOpenStackAccount().providerConfig,
      };
      await expect(client.listPlatformManagedInstances(osCreds)).rejects.toThrow(
        'openstack credentials cannot be sent to the Aliyun resource API',
      );
      await expect(
        client.tagResources({
          credentials: osCreds,
          resourceType: 'disk',
          resourceIds: ['vol-1'],
          tags: { a: 'b' },
        }),
      ).rejects.toThrow('openstack credentials cannot be sent to the Aliyun resource API');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reconciles OpenStack Nova servers via metadata, resolves aligned servers, skips protected container hosts, and records drifts without calling Aliyun', async () => {
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const alignedServerId = '22222222-2222-4222-8222-222222222201';
        const missingTagServerId = '22222222-2222-4222-8222-222222222202';
        const orphanRefServerId = '22222222-2222-4222-8222-222222222203';
        const destroyedStillRunningId = '22222222-2222-4222-8222-222222222204';
        const warmContainerHostId = '22222222-2222-4222-8222-222222222205';

        const runningInstance = await repo.createRangeInstance({
          name: 'os-aligned-range',
          status: 'running',
          cloudProvider: 'openstack',
          ownerUserId: 'user-1',
          resourceSummary: {
            mode: 'opentofu',
            hostIds: { web: alignedServerId },
            executionContext: {
              provider: 'openstack',
              cloudAccountContextId: 'ctx-os-review',
              cloudAccountUid: ACCOUNT_UID,
              regionId: 'RegionOne',
              zoneId: 'nova',
            },
          },
        });
        const okJob = await repo.createProvisionJob({
          rangeInstanceId: runningInstance.id,
          jobType: 'create',
          triggeredBy: 'user-1',
        });
        await repo.updateProvisionJob(okJob.id, { status: 'succeeded' });
        await repo.updateRangeInstance(runningInstance.id, { lastJobId: okJob.id });

        const destroyedInstance = await repo.createRangeInstance({
          name: 'os-destroyed-range',
          status: 'destroyed',
          cloudProvider: 'openstack',
          ownerUserId: 'user-1',
          resourceSummary: {
            mode: 'opentofu',
            hostIds: { db: destroyedStillRunningId },
            executionContext: {
              provider: 'openstack',
              cloudAccountContextId: 'ctx-os-review',
              cloudAccountUid: ACCOUNT_UID,
              regionId: 'RegionOne',
              zoneId: 'nova',
            },
          },
        });

        const calledUrls: string[] = [];
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          calledUrls.push(url);
          if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
          if (url.includes('/servers/detail')) {
            return jsonResponse({
              servers: [
                {
                  id: alignedServerId,
                  name: 'aligned-vm',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    RangeInstanceId: runningInstance.id,
                    PlatformUserId: 'user-1',
                  },
                },
                {
                  id: missingTagServerId,
                  name: 'missing-range-id-vm',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: { CreatedBy: 'cyber-range-platform', PlatformManaged: 'true' },
                },
                {
                  id: orphanRefServerId,
                  name: 'unknown-range-vm',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: 'non-existent-range' },
                },
                {
                  id: destroyedStillRunningId,
                  name: 'zombie-vm',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    RangeInstanceId: destroyedInstance.id,
                    PlatformUserId: 'user-1',
                  },
                },
                {
                  id: warmContainerHostId,
                  name: 'warm-container-host',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    ContainerHostPoolId: 'pool-1',
                    ContainerHostPoolState: 'idle',
                  },
                },
                // Unmanaged server without platform metadata -> completely ignored
                {
                  id: '22222222-2222-4222-8222-222222222299',
                  name: 'external-tenant-vm',
                  status: 'ACTIVE',
                  addresses: {},
                  metadata: { team: 'other' },
                },
              ],
            });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        }) as typeof fetch;

        const ecsClient = {
          getDefaultCredentials: jest.fn().mockResolvedValue({
            provider: 'openstack',
            accessKeyId: 'review-ak',
            accessKeySecret: 'review-sk',
            regionId: 'RegionOne',
            accountUid: ACCOUNT_UID,
            accountUidResolved: true,
            cloudAccountContextId: 'ctx-os-review',
            providerConfig: makeOpenStackAccount().providerConfig,
          }),
          listPlatformManagedInstances: jest.fn(),
          tagResources: jest.fn(),
        };

        const upsertSpy = jest.spyOn(repo, 'upsertCloudResourceDrift');
        const resolveSpy = jest.spyOn(repo, 'resolveCloudResourceDrift');
        const service = new PlatformResourceReconciliationService(repo, ecsClient as any);
        const now = new Date(Date.now() + 1000);
        const result = await service.reconcile(now);

        expect(result).toEqual({ recovered: 0, drifts: 3, skipped: false });
        expect(ecsClient.listPlatformManagedInstances).not.toHaveBeenCalled();
        expect(ecsClient.tagResources).not.toHaveBeenCalled();
        expect(calledUrls.some((u) => u.includes('aliyuncs.com'))).toBe(false);

        expect(resolveSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            cloudProvider: 'openstack',
            regionId: 'RegionOne',
            cloudResourceType: 'ecs',
            cloudResourceId: alignedServerId,
          }),
        );
        const driftedIds = upsertSpy.mock.calls.map((c) => c[0].cloudResourceId);
        expect(driftedIds).toEqual(
          expect.arrayContaining([missingTagServerId, orphanRefServerId, destroyedStillRunningId]),
        );
        expect(driftedIds).not.toContain(alignedServerId);
        expect(driftedIds).not.toContain(warmContainerHostId);
        expect(upsertSpy.mock.calls.every((c) => c[0].cloudProvider === 'openstack')).toBe(true);
      });
    });

    it('safely skips OpenStack reconciliation without throwing when providerConfig is missing or Nova is unreachable', async () => {
      const repo = createMemoryAdminRepository();
      const missingCfgClient = {
        getDefaultCredentials: jest.fn().mockResolvedValue({
          provider: 'openstack',
          accessKeyId: 'review-ak',
          accessKeySecret: 'review-sk',
          regionId: 'RegionOne',
          accountUid: ACCOUNT_UID,
          accountUidResolved: true,
          providerConfig: null,
        }),
        listPlatformManagedInstances: jest.fn(),
      };
      const svc1 = new PlatformResourceReconciliationService(repo, missingCfgClient as any);
      await expect(svc1.reconcile()).resolves.toEqual({ recovered: 0, drifts: 0, skipped: true });
      expect(missingCfgClient.listPlatformManagedInstances).not.toHaveBeenCalled();

      // Now test Nova 503 failure -> safe skip, zero unhandled error
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
        return new Response('Service Unavailable', { status: 503 });
      }) as typeof fetch;

      const novaDownClient = {
        getDefaultCredentials: jest.fn().mockResolvedValue({
          provider: 'openstack',
          accessKeyId: 'review-ak',
          accessKeySecret: 'review-sk',
          regionId: 'RegionOne',
          accountUid: ACCOUNT_UID,
          accountUidResolved: true,
          cloudAccountContextId: 'ctx-os-review',
          providerConfig: makeOpenStackAccount().providerConfig,
        }),
        listPlatformManagedInstances: jest.fn(),
      };
      const svc2 = new PlatformResourceReconciliationService(repo, novaDownClient as any);
      await expect(svc2.reconcile()).resolves.toEqual({ recovered: 0, drifts: 0, skipped: true });
      expect(novaDownClient.listPlatformManagedInstances).not.toHaveBeenCalled();
    });
  });

  describe('#6 RangeDnsVerificationService disables auto-scheduling and returns clear errors on OpenStack', () => {
    function buildDnsFixture() {
      const range: any = {
        id: 'range-os-1',
        instanceMode: 'range',
        status: 'running',
        cloudProvider: 'openstack',
        ownerUserId: 'u1',
        lastJobId: 'job-1',
        runtimeTopologyGraph: {
          nodes: [
            {
              id: 'win',
              kind: 'ecs',
              dns: { servers: ['10.10.0.5'], nicIds: ['nic-1'] },
              nics: [{ id: 'nic-1', privateIp: '10.10.0.20', switchId: 'sw-1' }],
            },
          ],
        },
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { win: '22222222-2222-4222-8222-222222222222' },
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: 'ctx-os-review',
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
          },
        },
      };
      const repo: any = {
        getRangeInstanceById: jest.fn(async () => range),
        listProvisionJobs: jest.fn(async () => []),
        getProvisionJobById: jest.fn(async () => ({ status: 'succeeded', rangeInstanceId: range.id })),
        updateRangeInstanceDnsState: jest.fn(async () => true),
      };
      const client: any = {
        assertOwned: jest.fn(async () => {}),
        submit: jest.fn(async () => ({ invocationId: 'inv', requestId: 'req' })),
        read: jest.fn(),
      };
      const config: any = {
        getAccountContextById: jest.fn(async () => makeOpenStackAccount()),
        runInWorkspace: jest.fn(async (_id: string, work: () => Promise<unknown>) =>
          runInCloudWorkspace(OS_SCOPE, work),
        ),
      };
      const maintenance: any = {
        check: jest.fn(async () => ({
          source: { provider: 'openstack', cloudAccountUid: ACCOUNT_UID, cloudAccountContextId: 'ctx-os-review' },
          scope: { workspaceId: OS_SCOPE.cloudWorkspaceId, attemptId: 'a1', paperItemId: 'p1', learnerId: 'u1' },
        })),
      };
      const service = new RangeDnsVerificationService(repo, config, client, maintenance);
      return { range, repo, client, config, maintenance, service };
    }

    it('skips scheduleAll immediately when guestDnsCommand === false, provider === openstack, or inside OpenStack scope', async () => {
      const { service, client, repo, config } = buildDnsFixture();
      const verifySpy = jest.spyOn(service, 'verify');

      expect(
        service.scheduleAll('range-os-1', 'job-1', OS_SCOPE.cloudWorkspaceId, { guestDnsCommand: false }),
      ).toEqual({ skipped: true, reason: OPENSTACK_DNS_UNSUPPORTED_CODE });

      expect(
        service.scheduleAll('range-os-1', 'job-1', OS_SCOPE.cloudWorkspaceId, { provider: 'openstack' }),
      ).toEqual({ skipped: true, reason: OPENSTACK_DNS_UNSUPPORTED_CODE });

      await runInCloudWorkspace(OS_SCOPE, async () => {
        expect(service.scheduleAll('range-os-1', 'job-1', OS_SCOPE.cloudWorkspaceId)).toEqual({
          skipped: true,
          reason: OPENSTACK_DNS_UNSUPPORTED_CODE,
        });
      });

      expect(config.runInWorkspace).not.toHaveBeenCalled();
      expect(verifySpy).not.toHaveBeenCalled();
      expect(client.submit).not.toHaveBeenCalled();
      expect(repo.updateRangeInstanceDnsState).not.toHaveBeenCalled();
    });

    it('skips verifyAll for OpenStack ranges without calling verify or recording DNS_AGENT_UNAVAILABLE', async () => {
      const { service, client, repo } = buildDnsFixture();
      const verifySpy = jest.spyOn(service, 'verify');
      const result = await service.verifyAll('range-os-1', 'job-1');
      expect(result).toEqual({ skipped: true, reason: OPENSTACK_DNS_UNSUPPORTED_CODE });
      expect(verifySpy).not.toHaveBeenCalled();
      expect(client.submit).not.toHaveBeenCalled();
      expect(repo.updateRangeInstanceDnsState).not.toHaveBeenCalled();
    });

    it('throws clear 409 ConflictException on manual verify() and teachingDns() without mutating DB state', async () => {
      const { service, client, repo } = buildDnsFixture();
      await expect(
        service.verify('range-os-1', 'win', { id: 'u1', role: 'user' }),
      ).rejects.toThrow(ConflictException);
      await expect(
        service.verify('range-os-1', 'win', { id: 'u1', role: 'user' }),
      ).rejects.toThrow(OPENSTACK_DNS_UNSUPPORTED_MESSAGE);

      await expect(
        service.teachingDns('range-os-1', 'win', 'u1', OS_SCOPE.cloudWorkspaceId, false, 'hash'),
      ).rejects.toThrow(ConflictException);
      expect(client.submit).not.toHaveBeenCalled();
      expect(repo.updateRangeInstanceDnsState).not.toHaveBeenCalled();
    });
  });

  describe('#3 TeachingInstancesService.dispatchPower routes OpenStack without alibaba_cloud hardcoding', () => {
    function buildDispatchPowerFixture(options: {
      planProvider?: 'openstack' | 'alibaba_cloud' | 'tencent_cloud';
      workspaceProvider?: 'openstack' | 'alibaba_cloud' | 'tencent_cloud';
      action?: 'economical_stop' | 'resume';
    }) {
      const action = options.action ?? 'economical_stop';
      const workspaceProvider = options.workspaceProvider ?? 'openstack';
      const startedAt = new Date('2026-12-14T10:00:00.000Z');
      const futureDeadline = new Date(Date.now() + 3600_000);
      const serverUuid = '22222222-2222-4222-8222-222222222222';
      const job: any = {
        id: 'job-power-os-1',
        rangeInstanceId: 'single-os-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        jobType: action,
        status: 'running',
        triggeredBy: 'admin-1',
        startedAt,
      };
      const row: any = {
        id: 'single-os-1',
        name: 'os-single-1',
        instanceMode: 'single',
        status: 'running',
        cloudProvider: workspaceProvider,
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        ownerUserId: 'learner-1',
        expiresAt: futureDeadline,
        updatedAt: startedAt,
        teachingAttemptId: null,
        teachingPaperItemId: null,
        teachingAttempt: null,
        teachingPaperItem: null,
        lastJobId: job.id,
        lastJob: {
          id: job.id,
          rangeInstanceId: 'single-os-1',
          cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
          jobType: action,
          status: 'running',
          startedAt,
          updatedAt: startedAt,
        },
        singleInstanceConfig: {
          hostKey: 'ecs',
          cloudAccountContextId: 'ctx-os-review',
          cloudAccountUid: ACCOUNT_UID,
          regionId: 'RegionOne',
        },
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { ecs: serverUuid },
        },
        powerControl: {
          jobId: job.id,
          phase: action === 'resume' ? 'starting' : 'stopping',
          state: action === 'resume' ? 'economical_stopped' : 'running',
        },
      };
      const account = {
        id: 'ctx-os-review',
        accountUid: ACCOUNT_UID,
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        provider: workspaceProvider,
        regionId: 'RegionOne',
        updatedAt: startedAt,
      };
      const tx: any = {
        platformUser: {
          findUnique: jest.fn(async () => ({ id: 'admin-1', username: 'admin', role: 'admin' })),
        },
        cloudWorkspace: {
          findUnique: jest.fn(async () => ({ provider: workspaceProvider })),
        },
      };
      const db: any = {
        $transaction: jest.fn(async (work: (t: any) => Promise<unknown>) => work(tx)),
      };
      const service = new TeachingInstancesService(db, {} as any, {} as any, {} as any);
      const lockSpy = jest
        .spyOn(service as any, 'lockSingleTarget')
        .mockResolvedValue(row);
      const readySpy = jest
        .spyOn(service as any, 'readyPower')
        .mockResolvedValue({ deadline: futureDeadline.valueOf(), account });

      const plan: any = {
        target: { kind: 'single', id: 'single-os-1' },
        instanceId: 'single-os-1',
        cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId,
        instanceMode: 'single',
        ownerUserId: 'learner-1',
        provider: options.planProvider,
        cloudAccountContextId: 'ctx-os-review',
        accountUid: ACCOUNT_UID,
        regionId: 'RegionOne',
        workspaceDelegated: true,
        expiresAt: futureDeadline.toISOString(),
        hosts: [{ nodeId: 'ecs', instanceId: serverUuid }],
      };
      return { service, job, plan, tx, lockSpy, readySpy };
    }

    it('dispatches OpenStack economical_stop and resume with provider=openstack', async () => {
      for (const action of ['economical_stop', 'resume'] as const) {
        const { service, job, plan, lockSpy, readySpy } = buildDispatchPowerFixture({
          planProvider: 'openstack',
          workspaceProvider: 'openstack',
          action,
        });
        const send = jest.fn(async () => ({ ok: true, action }));
        const result = await service.dispatchPower(job, plan, send);
        expect(result).toEqual({ ok: true, action });
        expect(send).toHaveBeenCalledTimes(1);
        expect(lockSpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          'single-os-1',
          'power',
          undefined,
          expect.objectContaining({ provider: 'openstack', cloudWorkspaceId: OS_SCOPE.cloudWorkspaceId }),
        );
        expect(readySpy).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          action,
          job.id,
          false,
          expect.objectContaining({ provider: 'openstack' }),
        );
      }
    });

    it('resolves openstack provider from cloudWorkspace when plan.provider is omitted', async () => {
      const { service, job, plan, tx, lockSpy } = buildDispatchPowerFixture({
        planProvider: undefined,
        workspaceProvider: 'openstack',
        action: 'economical_stop',
      });
      const send = jest.fn(async () => 'dispatched-os');
      const result = await service.dispatchPower(job, plan, send);
      expect(result).toBe('dispatched-os');
      expect(tx.cloudWorkspace.findUnique).toHaveBeenCalledWith({
        where: { id: OS_SCOPE.cloudWorkspaceId },
        select: { provider: true },
      });
      expect(lockSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'single-os-1',
        'power',
        undefined,
        expect.objectContaining({ provider: 'openstack' }),
      );
    });

    it('rejects unsupported providers (e.g., tencent_cloud) in dispatchPower', async () => {
      const { service, job, plan } = buildDispatchPowerFixture({
        planProvider: 'tencent_cloud',
        workspaceProvider: 'tencent_cloud',
      });
      const send = jest.fn(async () => 'should-not-run');
      await expect(service.dispatchPower(job, plan, send)).rejects.toThrow(
        'POWER_ACTOR_NO_LONGER_AUTHORIZED',
      );
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('#20 OpenStack health, endpoint availability, and quota/capacity patrol alerts', () => {
    it('normalizes quota threshold from defaults, percentages, and decimals', () => {
      expect(resolveOpenStackQuotaThreshold(undefined)).toBe(0.85);
      expect(resolveOpenStackQuotaThreshold(90)).toBe(0.9);
      expect(resolveOpenStackQuotaThreshold(0.75)).toBe(0.75);
      expect(resolveOpenStackQuotaThreshold(-1)).toBe(0.85);
    });

    it('raises clear Chinese alerts on quota >= 85% and endpoint failures, deduplicates without spam, surfaces via list/preview, and auto-resolves on recovery', async () => {
      await runInCloudWorkspace(OS_SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = makeOpenStackAccount();
        const store = createMemoryResourcePatrolRepository(repo, {
          ...OS_SCOPE,
          managerUserId: 'mgr-1',
          cloudAccountContextId: account.cloudAccountContextId!,
        });
        await store.setManager('mgr-1');

        let phase: 'degraded' | 'healthy' | 'keystone_down' = 'degraded';

        globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/tokens')) {
            if (phase === 'keystone_down') {
              return new Response('Unauthorized', { status: 401 });
            }
            return makeKeystoneAuth({ includeSwift: true });
          }
          if (url.includes('/v2.1/limits')) {
            return jsonResponse({
              limits: {
                absolute:
                  phase === 'degraded'
                    ? {
                        maxTotalCores: 100,
                        totalCoresUsed: 90, // 90% >= 85% -> ALERT
                        maxTotalRAMSize: 100000,
                        totalRAMUsed: 88000, // 88% >= 85% -> ALERT
                        maxTotalInstances: 50,
                        totalInstancesUsed: 10, // 20% -> OK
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
          }
          if (url.includes('/v2.0/networks')) {
            return jsonResponse({ networks: [] });
          }
          if (url.includes('/v2/images')) {
            if (phase === 'degraded') return new Response('Glance Down', { status: 503 });
            return jsonResponse({ images: [] });
          }
          if (url.includes('cinder.review.local') && url.endsWith('/limits')) {
            return jsonResponse({
              limits: {
                absolute:
                  phase === 'degraded'
                    ? {
                        maxTotalVolumeGigabytes: 1000,
                        totalGigabytesUsed: 920, // 92% >= 85% -> ALERT
                        maxTotalVolumes: 40,
                        totalVolumesUsed: 36, // 90% >= 85% -> ALERT
                      }
                    : {
                        maxTotalVolumeGigabytes: 1000,
                        totalGigabytesUsed: 250,
                        maxTotalVolumes: 40,
                        totalVolumesUsed: 8,
                      },
              },
            });
          }
          if (url.includes('swift.review.local') && method === 'HEAD') {
            if (phase === 'degraded') return new Response(null, { status: 502 });
            return new Response(null, { status: 204 });
          }
          // Empty resource inventory for scanCurrent
          if (url.includes('/servers/detail')) return jsonResponse({ servers: [] });
          if (url.includes('/volumes/detail')) return jsonResponse({ volumes: [] });
          if (url.includes('/v2.0/subnets')) return jsonResponse({ subnets: [] });
          if (url.includes('/v2.0/security-groups')) return jsonResponse({ security_groups: [] });
          if (url.includes('/v2.0/routers')) return jsonResponse({ routers: [] });
          if (url.includes('/v2.0/floatingips')) return jsonResponse({ floatingips: [] });
          if (url.includes('/v2.0/ports')) return jsonResponse({ ports: [] });
          throw new Error(`Unexpected fetch: ${method} ${url}`);
        }) as typeof fetch;

        const systemConfig = {
          runInWorkspace: async (_id: string, work: () => Promise<unknown>) =>
            runInCloudWorkspace(OS_SCOPE, work),
          getExecutionAccountContext: jest.fn(async () => account),
        };
        const cloud = new ResourcePatrolCloudClient();
        const alertsService = new ResourceAlertsService(repo, systemConfig as any, store, cloud);

        // 1. Degraded scan raises 6 alerts: vcpu, ram, storage_gb, volumes, glance endpoint, swift endpoint
        const scan1 = await alertsService.scanCurrent();
        expect('error' in scan1 ? scan1.error : undefined).toBeUndefined();
        expect(scan1.drifts).toBe(6);

        const adminUser: any = { id: 'mgr-1', role: 'admin', username: 'mgr', isPlatformManager: true };
        const listed = await alertsService.list(adminUser, { status: 'pending' });
        expect(listed).toHaveLength(6);
        expect(listed.every((a) => a.rangeName === 'OpenStack 私有云健康巡检')).toBe(true);
        const ids = listed.map((a) => a.resourceId);
        expect(ids).toEqual(
          expect.arrayContaining([
            'openstack-health:quota:vcpu',
            'openstack-health:quota:ram',
            'openstack-health:quota:storage_gb',
            'openstack-health:quota:volumes',
            'openstack-health:endpoint:glance',
            'openstack-health:endpoint:swift',
          ]),
        );
        expect(listed.find((a) => a.resourceId === 'openstack-health:quota:vcpu')?.reason).toContain('90%');
        expect(listed.find((a) => a.resourceId === 'openstack-health:endpoint:glance')?.reason).toContain('Glance');

        // Preview marks health alerts as non-reclaimable with clear Chinese explanation
        const preview = await alertsService.preview(adminUser, listed[0].id);
        expect(preview.reclaimable).toBe(false);
        expect(preview.reason).toContain('不支持资源回收操作');

        // 2. Second degraded scan deduplicates existing alerts (still exactly 6 records in store!)
        await alertsService.scanCurrent();
        expect(store.alerts.filter((a) => a.status === 'pending')).toHaveLength(6);

        // 3. Recovery scan automatically resolves all 6 alerts
        phase = 'healthy';
        const scanHealthy = await alertsService.scanCurrent();
        expect('error' in scanHealthy ? scanHealthy.error : undefined).toBeUndefined();
        expect(scanHealthy.drifts).toBe(0);
        expect(await alertsService.list(adminUser, { status: 'pending' })).toHaveLength(0);
        expect(await alertsService.list(adminUser, { status: 'resolved' })).toHaveLength(6);

        // 4. Keystone outage raises a single Keystone alert and halts without cascading spam or crash
        clearOpenStackTokenCache();
        phase = 'keystone_down';
        const probeDown = await probeOpenStackWorkspaceHealth(account);
        expect(probeDown.keystoneAvailable).toBe(false);
        expect(probeDown.checks).toHaveLength(1);
        expect(probeDown.checks[0]).toMatchObject({
          resourceId: 'openstack-health:endpoint:keystone',
          status: 'alert',
        });

        const scanKeystoneDown = await alertsService.scanCurrent();
        expect('error' in scanKeystoneDown ? scanKeystoneDown.error : undefined).toBeUndefined();
        const pendingAfterKeystone = await alertsService.list(adminUser, { status: 'pending' });
        expect(pendingAfterKeystone).toHaveLength(1);
        expect(pendingAfterKeystone[0].resourceId).toBe('openstack-health:endpoint:keystone');
        expect(pendingAfterKeystone[0].reason).toContain('Keystone');
      });
    });
  });
});
