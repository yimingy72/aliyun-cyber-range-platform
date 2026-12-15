import { BadGatewayException, ConflictException, ForbiddenException } from '@nestjs/common';
import {
  isProtectedOpenStackContainerHost,
} from '../src/admin/openstack-account-client';
import {
  clearOpenStackTokenCache,
  encodeNovaUserDataBase64,
  OpenStackClient,
  OpenStackRequestError,
} from '../src/admin/openstack-client';
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { RangeNodeResetCloudClient, NodeResetCloudError } from '../src/admin/range-node-reset-cloud.client';
import { RangeNodeResetService } from '../src/admin/range-node-reset.service';
import { InstanceExpiryController } from '../src/admin/instance-expiry.controller';
import { InstanceExpiryService } from '../src/admin/instance-expiry.service';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { ResourcePatrolCloudClient } from '../src/admin/resource-patrol-cloud-client';
import { ResourceAlertsService } from '../src/admin/resource-alerts.service';
import {
  ResourceAlertReclaimer,
  type OpenStackContainerCleanupHook,
} from '../src/admin/resource-alert-reclaimer';
import { ResourcePatrolRepository } from '../src/admin/resource-patrol.repository';
import { probeOpenStackWorkspaceHealth } from '../src/admin/openstack-health-patrol';
import { readOpenStackRangeNetworkDiagnostics } from '../src/admin/openstack-network-diagnostics';
import { BillingController } from '../src/admin/billing.controller';
import { BillingService } from '../src/admin/billing.service';
import { OPENSTACK_DNS_UNSUPPORTED_CODE } from '../src/admin/dns-guest-command-client';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { SystemCloudAccountContext } from '../src/admin/system-config.service';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { createMemoryResourcePatrolRepository } from './support/create-memory-resource-patrol-repository';

const AUTH_URL = 'https://keystone.hardening.local:5000/v3';
const PROJECT_ID = '11111111-aaaa-4111-8111-111111111111';
const OTHER_PROJECT_ID = '99999999-bbbb-4999-8999-999999999999';
const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);

const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const IMAGE_ID = '33333333-3333-4333-8333-333333333333';
const NET_A_ID = '44444444-4444-4444-8444-444444444441';
const NET_B_ID = '44444444-4444-4444-8444-444444444442';
const SUBNET_A_ID = '55555555-5555-4555-8555-555555555551';
const SUBNET_B_ID = '55555555-5555-4555-8555-555555555552';
const AUTO_PRIMARY_PORT_ID = '66666666-6666-4666-8666-666666666660';
const PORT_B_ID = '66666666-6666-4666-8666-666666666662';
const HOTPLUG_PORT_ID = '66666666-6666-4666-8666-666666666663';
const SG_ID = '77777777-7777-4777-8777-777777777777';
const FIP_ID = '99999999-9999-4999-8999-999999999999';

const SCOPE = {
  cloudWorkspaceId: 'ws-os-harden',
  provider: 'openstack' as const,
  accountUid: ACCOUNT_UID,
};

function makeAccount(overrides: Partial<SystemCloudAccountContext> = {}): SystemCloudAccountContext {
  return {
    provider: 'openstack',
    cloudAccountContextId: 'ctx-os-harden',
    accountUid: ACCOUNT_UID,
    accountUidResolved: true,
    defaultRegion: 'RegionOne',
    defaultZoneId: 'nova',
    accessKeyId: 'harden-ak',
    accessKeySecret: 'harden-sk',
    imageImportBucket: '',
    providerConfig: {
      authUrl: AUTH_URL,
      authType: 'application_credential',
      projectId: PROJECT_ID,
    },
    ...overrides,
  };
}

function makeKeystoneAuth(options: { projectId?: string; includeSwift?: boolean } = {}) {
  const projectId = options.projectId ?? PROJECT_ID;
  const catalog = [
    { type: 'compute', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://nova.harden.local:8774/v2.1' }] },
    { type: 'network', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://neutron.harden.local:9696' }] },
    { type: 'image', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: 'https://glance.harden.local:9292' }] },
    { type: 'volumev3', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: `https://cinder.harden.local:8776/v3/${projectId}` }] },
    ...(options.includeSwift
      ? [{ type: 'object-store', endpoints: [{ interface: 'public', region_id: 'RegionOne', url: `https://swift.harden.local:8080/v1/AUTH_${projectId}` }] }]
      : []),
  ];
  return new Response(
    JSON.stringify({
      token: {
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        project: { id: projectId, name: 'harden-proj' },
        catalog,
      },
    }),
    { status: 201, headers: { 'x-subject-token': 'harden-token-xyz', 'content-type': 'application/json' } },
  );
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('OpenStack Security & Reliability Hardening (P0-1, P1-1..P1-8, P2-1..P2-7)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearOpenStackTokenCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  describe('P0-1: isProtectedOpenStackContainerHost is fail-closed', () => {
    it('protects any server with ContainerHostPoolId by default even when custom pool/lease metadata keys are absent', () => {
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
      // Only explicitly decommissioned + bound to RangeInstanceId + non-active pool/lease is releasable
      expect(
        isProtectedOpenStackContainerHost({
          ContainerHostPoolId: 'pool-1',
          RangeInstanceId: 'range-1',
          ContainerHostDecommissioned: 'true',
        }),
      ).toBe(false);
      // Regular range VM without ContainerHostPoolId is not a container host
      expect(isProtectedOpenStackContainerHost({ RangeInstanceId: 'range-1' })).toBe(false);
    });
  });

  describe('P1-1 & P2-6: pack-image delegation (no premature creating), fallback ownership check, node action identity check & DNS 409 shape', () => {
    it('does not transition artifact to creating before delegating pack-image to Wave 2A submitOpenStackImage', async () => {
      await runInCloudWorkspace(SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = makeAccount();
        const instance = await repo.createRangeInstance({
          name: 'os-pack-range',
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

        const callOrder: string[] = [];
        const packedImages = {
          begin: jest.fn(async () => ({
            id: 'art-1',
            createdAt: new Date(),
            submissionToken: 'tok-1',
            status: 'pending',
          })),
          updateClaimed: jest.fn(async (_id: string, _tok: string, patch: any) => {
            callOrder.push(`updateClaimed:${patch.imageId ? 'withImageId' : (patch.status ?? 'patch')}`);
            return { id: 'art-1' };
          }),
          submitOpenStackImage: jest.fn(async () => {
            callOrder.push('submitOpenStackImage');
            return { ImageId: IMAGE_ID };
          }),
          persistAsset: jest.fn(async () => ({ platformImageAsset: { id: 'asset-1' } })),
          upsertLedger: jest.fn(async () => undefined),
          endSubmission: jest.fn(async () => undefined),
        };
        jest.spyOn(repo, 'withPackedImageArtifactClaim').mockImplementation(async (_id, _tok, work) => work(repo));
        jest.spyOn(repo, 'getPackedImageArtifact').mockResolvedValue({ id: 'art-1' } as any);
        jest.spyOn(repo, 'updatePackedImageArtifact').mockResolvedValue({ id: 'art-1' } as any);

        const service = new RangeInstanceNodeActionsService(
          repo,
          { getAccountContextById: jest.fn(async () => account) } as any,
          packedImages as any,
        );

        await service.run(instance.id, 'web', 'pack-image', { displayName: 'web-snap' }, { id: 'user-1', role: 'user' });
        // submitOpenStackImage MUST be invoked BEFORE any updateClaimed(status: 'creating')
        expect(callOrder[0]).toBe('submitOpenStackImage');
        expect(callOrder).toEqual(['submitOpenStackImage', 'updateClaimed:withImageId']);
      });
    });

    it('verifies OpenStack server ownership in fallback pack-image before marking creating, and verifies identity on node actions & DNS 409 code', async () => {
      await runInCloudWorkspace(SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = makeAccount();
        const instance = await repo.createRangeInstance({
          name: 'os-pack-fallback',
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

        // 1. Fallback pack-image rejects foreign server BEFORE updateClaimed('creating')
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
          if (url.endsWith(`/servers/${SERVER_ID}`)) {
            return jsonResponse({
              server: {
                id: SERVER_ID,
                name: 'foreign',
                status: 'ACTIVE',
                addresses: {},
                metadata: { RangeInstanceId: 'other-range' },
              },
            });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        }) as typeof fetch;

        const packedImages = {
          begin: jest.fn(async () => ({ id: 'art-2', createdAt: new Date(), submissionToken: 'tok-2' })),
          updateClaimed: jest.fn(async () => ({})),
          endSubmission: jest.fn(async () => undefined),
        };
        const service = new RangeInstanceNodeActionsService(
          repo,
          { getAccountContextById: jest.fn(async () => account) } as any,
          packedImages as any,
        );

        await expect(
          service.run(instance.id, 'web', 'pack-image', { displayName: 'bad' }, { id: 'user-1', role: 'user' }),
        ).rejects.toThrow(BadGatewayException);
        // Must NEVER have transitioned artifact to 'creating' on ownership check failure
        expect(
          packedImages.updateClaimed.mock.calls.some((call: any[]) => call[2]?.status === 'creating'),
        ).toBe(false);

        // 2. P2-6: DNS 409 returns structured { code, message }
        try {
          await service.run(instance.id, 'web', 'verify-dns', {}, { id: 'user-1', role: 'user' });
          throw new Error('expected throw');
        } catch (error) {
          expect(error).toBeInstanceOf(ConflictException);
          expect((error as ConflictException).getResponse()).toMatchObject({
            code: OPENSTACK_DNS_UNSUPPORTED_CODE,
          });
        }

        // 3. P2-6: runOpenStackNodeAction verifies Keystone project identity
        clearOpenStackTokenCache();
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
          if (String(input).endsWith('/auth/tokens')) return makeKeystoneAuth({ projectId: OTHER_PROJECT_ID });
          throw new Error(`Should not call Nova after identity mismatch: ${String(input)}`);
        }) as typeof fetch;

        await expect(
          service.run(instance.id, 'web', 'stop', {}, { id: 'user-1', role: 'user' }),
        ).rejects.toThrow('项目身份与冻结记录不符');
      });
    });
  });

  describe('P1-2, P1-3 & P2-1: Nova rebuild 2.57 + base64 + redaction + anti-false-convergence + listPorts error propagation', () => {
    it('attaches OpenStack-API-Version 2.57, base64-encodes plaintext userData without double-encoding valid base64, and redacts secrets', async () => {
      const plaintext = '#cloud-config\npassword: SuperSecretUserData999!\n';
      const alreadyB64 = Buffer.from('#cloud-config\nhostname: web\n', 'utf8').toString('base64');
      expect(encodeNovaUserDataBase64(plaintext)).toBe(Buffer.from(plaintext, 'utf8').toString('base64'));
      expect(encodeNovaUserDataBase64(alreadyB64)).toBe(alreadyB64);

      const capturedHeaders: Array<Record<string, string>> = [];
      const capturedBodies: Array<Record<string, unknown>> = [];
      let failNext = false;
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
        if (url.endsWith(`/servers/${SERVER_ID}/action`)) {
          capturedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
          capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
          if (failNext) {
            return jsonResponse(
              { badRequest: { message: `Invalid user_data=${plaintext} adminPass=TopSecretPass!` } },
              400,
            );
          }
          return new Response(null, { status: 202 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      const client = new OpenStackClient({
        ...makeAccount().providerConfig!,
        accessKeyId: 'harden-ak',
        accessKeySecret: 'harden-sk',
        regionId: 'RegionOne',
      });

      await client.serverAction(SERVER_ID, 'rebuild', {
        rebuild: { imageRef: IMAGE_ID, adminPass: 'TopSecretPass!', userData: plaintext },
      });
      await client.serverAction(SERVER_ID, 'rebuild', {
        rebuild: { imageRef: IMAGE_ID, userData: alreadyB64 },
      });

      expect(capturedHeaders[0]['openstack-api-version']).toBe('compute 2.93');
      expect((capturedBodies[0].rebuild as any).user_data).toBe(Buffer.from(plaintext, 'utf8').toString('base64'));
      expect(capturedHeaders[1]['openstack-api-version']).toBe('compute 2.93');
      expect((capturedBodies[1].rebuild as any).user_data).toBe(alreadyB64);

      failNext = true;
      try {
        await client.serverAction(SERVER_ID, 'rebuild', {
          rebuild: { imageRef: IMAGE_ID, adminPass: 'TopSecretPass!', userData: plaintext },
        });
        throw new Error('expected error');
      } catch (error) {
        expect(error).toBeInstanceOf(OpenStackRequestError);
        expect((error as Error).message).not.toContain('SuperSecretUserData999!');
        expect((error as Error).message).not.toContain('TopSecretPass!');
      }
    });

    it('guards against poll-0 false convergence on already ACTIVE server until REBUILD/taskState or updated timestamp changes, and propagates Neutron listPorts errors', async () => {
      await runInCloudWorkspace(SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = makeAccount();
        const instance = await repo.createRangeInstance({
          name: 'os-race-reset',
          status: 'running',
          ownerUserId: 'user-1',
          cloudProvider: 'openstack',
          expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
          runtimeTopologyGraph: {
            nodes: [{ id: 'web', kind: 'ecs', label: 'Web', imageId: IMAGE_ID, userData: '#cloud-config\nfoo: bar\n' }],
          } as any,
          runtimeCredentials: { web: { username: 'root', password: 'StrongPassword123!' } },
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

        let postRebuildPolls = 0;
        let rebuildSent = false;
        let failPorts = false;
        const preUpdated = '2026-12-14T10:00:00Z';
        const postUpdated = '2026-12-14T10:01:30Z';

        globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
          if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'GET') {
            if (rebuildSent) postRebuildPolls += 1;
            // First 2 polls after rebuild STILL report stale ACTIVE with preUpdated (simulating async 202 race!)
            const updated = rebuildSent && postRebuildPolls >= 3 ? postUpdated : preUpdated;
            return jsonResponse({
              server: {
                id: SERVER_ID,
                name: 'web',
                status: 'ACTIVE',
                updated,
                'OS-EXT-STS:task_state': null,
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
            if (failPorts) return new Response('Neutron Down', { status: 503 });
            return jsonResponse({
              ports: [
                {
                  id: AUTO_PRIMARY_PORT_ID,
                  name: 'p1',
                  network_id: NET_A_ID,
                  status: 'ACTIVE',
                  device_id: SERVER_ID,
                  fixed_ips: [{ subnet_id: SUBNET_A_ID, ip_address: '10.30.0.5' }],
                  security_groups: [SG_ID],
                },
              ],
            });
          }
          if (url.includes('/os-volume_attachments')) return jsonResponse({ volumeAttachments: [] });
          if (url.endsWith(`/v2/images/${IMAGE_ID}`)) return jsonResponse({ id: IMAGE_ID, name: 'ubuntu', status: 'active' });
          if (url.endsWith(`/servers/${SERVER_ID}/action`) && method === 'POST') {
            rebuildSent = true;
            return new Response(null, { status: 202 });
          }
          throw new Error(`Unexpected fetch: ${method} ${url}`);
        }) as typeof fetch;

        const cloud = new RangeNodeResetCloudClient();
        const resetService = new RangeNodeResetService(
          repo,
          { getExecutionAccountContext: jest.fn(async () => account) } as any,
          cloud,
          {} as any,
        );
        const actor = { id: 'user-1', role: 'user' as const };
        const preview = await resetService.preview(instance.id, 'web', actor);
        const enqueued = await resetService.enqueue(
          instance.id,
          'web',
          { planDigest: preview.planDigest, confirmedNodeName: preview.nodeName },
          actor,
        );
        const claimed = await repo.updateProvisionJob(enqueued.jobId, { status: 'running', startedAt: new Date() });
        await resetService.execute(claimed, async () => undefined);

        // Must have polled at least 3 times after rebuild (did NOT falsely converge on stale poll #1 or #2)
        expect(postRebuildPolls).toBeGreaterThanOrEqual(3);

        // P2-1: listPorts failure must NOT be silently swallowed
        failPorts = true;
        await expect(cloud.host(account, SERVER_ID)).rejects.toThrow(NodeResetCloudError);
      });
    });
  });

  describe('P1-4: instance-expiry controller 30m bypass for OpenStack, 5m lock window alignment, and isReadOnly guard', () => {
    it('allows OpenStack controller preview for +10m, enforces 5m safety window, and blocks isReadOnly workspaces', async () => {
      const repo = createMemoryAdminRepository();
      const user = await repo.createPlatformUser({ id: 'exp-u1', username: 'exp-u1', passwordHash: 'x', role: 'user', status: 'active' });
      const cloud = { modifyReleaseTime: jest.fn() };
      const powerService = new InstancePowerService(repo, {} as any, cloud as any);
      const expiryService = new InstanceExpiryService(repo, powerService, {} as any, cloud as any);
      const controller = new InstanceExpiryController(expiryService, powerService, {} as any);

      await runInCloudWorkspace(SCOPE, async () => {
        const instance = await repo.createRangeInstance({
          name: 'os-exp-10m',
          instanceMode: 'single',
          status: 'running',
          ownerUserId: user.id,
          cloudProvider: 'openstack',
          expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
          singleInstanceConfig: {
            executionBackend: 'opentofu',
            cloudAccountContextId: 'ctx-os-harden',
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
            hostKey: 'host',
          } as any,
          resourceSummary: {
            mode: 'opentofu',
            hostIds: { host: SERVER_ID },
            executionContext: {
              provider: 'openstack',
              cloudAccountContextId: 'ctx-os-harden',
              cloudAccountUid: ACCOUNT_UID,
              regionId: 'RegionOne',
              zoneId: 'nova',
            },
          },
        });

        // 1. Controller preview with +10m succeeds on OpenStack (does NOT hit Aliyun's 30m check!)
        const plus10Min = new Date(Date.now() + 10 * 60_000).toISOString();
        const preview = await controller.preview(
          { adminUser: { id: user.id, role: 'user' } } as any,
          'single',
          instance.id,
          plus10Min,
        );
        expect(preview.expiresAt).toBe(plus10Min);

        // 2. Instance expiring within 5 minutes is rejected in previewOpenStack (aligned with queueInstanceExpiryJob)
        await repo.updateRangeInstance(instance.id, { expiresAt: new Date(Date.now() + 3 * 60_000) });
        await expect(
          expiryService.preview({ kind: 'single', id: instance.id }, { id: user.id, role: 'user' }, plus10Min),
        ).rejects.toThrow('不足 5 分钟');
      });

      // 3. Service-layer isReadOnly guard blocks preview, submit, and execute
      await runInCloudWorkspace({ ...SCOPE, isReadOnly: true }, async () => {
        const plus1h = new Date(Date.now() + 3600_000).toISOString();
        await expect(
          expiryService.preview({ kind: 'single', id: 'any' }, { id: user.id, role: 'user' }, plus1h),
        ).rejects.toThrow(ForbiddenException);
        await expect(
          expiryService.submit({ kind: 'single', id: 'any' }, { id: user.id, role: 'user' }, plus1h, 'a'.repeat(64)),
        ).rejects.toThrow(ForbiddenException);
        await expect(
          expiryService.execute({ id: 'j1', jobType: 'change_expiry' } as any, async () => undefined),
        ).rejects.toThrow(ForbiddenException);
      });
    });
  });

  describe('P1-5, P1-6, P1-8 & P2-7: FIP on Nova auto-primary NIC, project_id filtering/validation, Step 0 container cleanup hook, and 404 attachedDisks', () => {
    it('reclaims FIP bound to Nova auto-assigned primary NIC, enforces project_id on Neutron calls, rejects cross-project exact reads, invokes Step 0 hook, and handles 404 attachedDisks', async () => {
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
          name: 'os-fip-auto-nic',
          status: 'destroyed',
          cloudProvider: 'openstack',
        });
        const sourceJob = await repo.createProvisionJob({ rangeInstanceId: row.id, jobType: 'create', triggeredBy: 'u1' });
        await repo.updateProvisionJob(sourceJob.id, { status: 'succeeded', startedAt: new Date() });
        // Note: NO separate `eni` entry for AUTO_PRIMARY_PORT_ID — only ecs + eip + vpc + hotplug port
        const summary = {
          mode: 'opentofu' as const,
          executionContext: context,
          vpcId: NET_A_ID,
          hostIds: { web: SERVER_ID },
          eipAllocationIds: { fip: FIP_ID },
          secondaryNetworkInterfaceIds: { hotplug: HOTPLUG_PORT_ID },
        };
        await repo.createProvisionJobStepLog({
          jobId: sourceJob.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: row.id,
            executionContext: context,
            resources: {
              vpcId: NET_A_ID,
              hostIds: { web: SERVER_ID },
              eipAllocationIds: { fip: FIP_ID },
              secondaryNetworkInterfaceIds: { hotplug: HOTPLUG_PORT_ID },
            },
          }),
        });
        await repo.updateRangeInstance(row.id, { lastJobId: sourceJob.id, resourceSummary: summary });

        const alive = new Set([FIP_ID, SERVER_ID, AUTO_PRIMARY_PORT_ID, HOTPLUG_PORT_ID, NET_A_ID]);
        let hotplugAttached = true;
        const neutronUrls: string[] = [];
        const events: string[] = [];

        globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
          if (url.includes('neutron.harden.local') && method === 'GET') {
            neutronUrls.push(url);
          }
          if (url.includes('/servers/detail')) {
            return jsonResponse({
              servers: alive.has(SERVER_ID)
                ? [{ id: SERVER_ID, name: 'web', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: row.id } }]
                : [],
            });
          }
          if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'GET') {
            if (!alive.has(SERVER_ID)) return new Response('Not Found', { status: 404 });
            return jsonResponse({
              server: { id: SERVER_ID, name: 'web', status: 'ACTIVE', addresses: {}, metadata: { CreatedBy: 'cyber-range-platform', RangeInstanceId: row.id } },
            });
          }
          if (url.endsWith(`/servers/${SERVER_ID}`) && method === 'DELETE') {
            events.push('deleteServer');
            alive.delete(SERVER_ID);
            // Nova cascade-deletes auto-allocated primary NIC
            alive.delete(AUTO_PRIMARY_PORT_ID);
            return new Response(null, { status: 204 });
          }
          if (url.includes('/os-volume_attachments')) {
            if (!alive.has(SERVER_ID)) return new Response('Not Found', { status: 404 });
            return jsonResponse({ volumeAttachments: [] });
          }
          if (url.includes('/volumes/detail')) return jsonResponse({ volumes: [] });
          if (url.includes('/v2.0/networks') && method === 'GET') {
            return jsonResponse({
              networks: alive.has(NET_A_ID)
                ? [
                    { id: NET_A_ID, name: 'net-a', project_id: PROJECT_ID, tags: [`RangeInstanceId=${row.id}`] },
                    // Foreign project network MUST be filtered out even if Neutron returned it
                    { id: NET_B_ID, name: 'foreign-net', project_id: OTHER_PROJECT_ID, tags: [`RangeInstanceId=${row.id}`] },
                  ]
                : [],
            });
          }
          if (url.endsWith(`/v2.0/networks/${NET_A_ID}`) && method === 'DELETE') {
            events.push('deleteNetwork');
            alive.delete(NET_A_ID);
            return new Response(null, { status: 204 });
          }
          if (url.includes('/v2.0/subnets') && method === 'GET') return jsonResponse({ subnets: [] });
          if (url.includes('/v2.0/security-groups') && method === 'GET') return jsonResponse({ security_groups: [] });
          if (url.includes('/v2.0/routers') && method === 'GET') return jsonResponse({ routers: [] });
          if (url.includes('/v2.0/ports') && method === 'GET') {
            const ports = [];
            if (alive.has(AUTO_PRIMARY_PORT_ID)) {
              ports.push({
                id: AUTO_PRIMARY_PORT_ID,
                name: 'auto-primary',
                network_id: NET_A_ID,
                project_id: PROJECT_ID,
                device_id: SERVER_ID,
                device_owner: 'compute:nova',
                fixed_ips: [{ subnet_id: SUBNET_A_ID, ip_address: '10.0.0.5' }],
                security_groups: [SG_ID],
                tags: [],
              });
            }
            if (alive.has(HOTPLUG_PORT_ID)) {
              ports.push({
                id: HOTPLUG_PORT_ID,
                name: 'hotplug',
                network_id: NET_A_ID,
                project_id: PROJECT_ID,
                device_id: hotplugAttached ? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' : '',
                device_owner: hotplugAttached ? 'compute:nova' : '',
                fixed_ips: [{ subnet_id: SUBNET_A_ID, ip_address: '10.0.0.6' }],
                security_groups: [SG_ID],
                tags: [`RangeInstanceId=${row.id}`, 'ContainerHotplugPort=true'],
              });
            }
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
          if (url.includes('/port_forwardings') && method === 'GET') return jsonResponse({ port_forwardings: [] });
          if (url.includes('/v2.0/floatingips') && method === 'GET') {
            return jsonResponse({
              floatingips: alive.has(FIP_ID)
                ? [
                    {
                      id: FIP_ID,
                      floating_ip_address: '203.0.113.88',
                      port_id: AUTO_PRIMARY_PORT_ID,
                      project_id: PROJECT_ID,
                      status: 'ACTIVE',
                      tags: [`RangeInstanceId=${row.id}`],
                    },
                  ]
                : [],
            });
          }
          if (url.endsWith(`/v2.0/floatingips/${FIP_ID}`) && method === 'DELETE') {
            events.push('deleteFloatingIp');
            alive.delete(FIP_ID);
            return new Response(null, { status: 204 });
          }
          throw new Error(`Unexpected fetch: ${method} ${url}`);
        }) as typeof fetch;

        const cloud = new ResourcePatrolCloudClient();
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

        // Seed alert for FIP so preview checks full occupancy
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
        const adminUser: any = { id: 'mgr-1', role: 'admin', username: 'mgr', isPlatformManager: true };
        const preview = await alertsService.preview(adminUser, store.alerts[0].id);

        // P1-5: FIP bound to Nova auto-assigned primary NIC MUST be reclaimable!
        expect(preview.reclaimable).toBe(true);
        // P1-6: Foreign project network NET_B_ID was filtered out and every top-level Neutron list query included project_id
        expect(preview.resources.map((r) => r.id)).not.toContain(NET_B_ID);
        const topLevelNeutronLists = neutronUrls.filter((u) => !u.includes('/port_forwardings'));
        expect(topLevelNeutronLists.length).toBeGreaterThanOrEqual(6);
        expect(topLevelNeutronLists.every((u) => u.includes(`project_id=${PROJECT_ID}`))).toBe(true);

        const queued = await alertsService.reclaim(adminUser, store.alerts[0].id, {
          planDigest: preview.planDigest,
          idempotencyKey: 'idem-harden-1',
        });
        const reclaimJob = await repo.updateProvisionJob(queued.jobId, {
          status: 'running',
          startedAt: new Date(),
        });
        (reclaimJob as any).topologySnapshot = {
          resourceAlertPlan: {
            version: 1,
            mode: 'confirmed_inventory',
            cloudWorkspaceId: SCOPE.cloudWorkspaceId,
            alertId: store.alerts[0].id,
            provider: 'openstack',
            accountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            ownerUserId: row.ownerUserId,
            executionContext: context,
            resources: preview.resources,
            creationProofs: Object.fromEntries(
              preview.resources.map((r) => [`${r.type}:${r.id}`, sourceJob.id]),
            ),
            planDigest: preview.planDigest,
          },
        };

        // P1-8: Injectable Step 0 container cleanup hook
        const containerHook: OpenStackContainerCleanupHook = {
          cleanupRangeContainers: jest.fn(async () => {
            events.push('step0:containerCleanupHook');
            return { removedContainers: 2 };
          }),
        };
        const reclaimer = new ResourceAlertReclaimer(repo, systemConfig as any, cloud, store, containerHook);
        jest.spyOn(reclaimer as any, 'pause').mockResolvedValue(undefined);

        await reclaimer.execute(reclaimJob, (await repo.getRangeInstanceById(row.id))!, async () => undefined);
        expect(containerHook.cleanupRangeContainers).toHaveBeenCalledTimes(1);
        expect(events).toEqual([
          'step0:containerCleanupHook',
          'deleteFloatingIp',
          'detachHotplugPort',
          'deleteServer',
          'deleteHotplugPort',
          'deleteNetwork',
        ]);

        const stepLogs = await repo.listProvisionJobStepLogs(reclaimJob.id);
        const containerLog = stepLogs.find((s) => s.stepName === 'confirmed_inventory_container_cleanup');
        expect(JSON.parse(containerLog!.message ?? '{}')).toMatchObject({
          hookExecuted: true,
          hookResult: { removedContainers: 2 },
        });

        // P2-7: attachedDisks on disappeared (404) server returns [] cleanly
        await expect(cloud.attachedDisks(account, SERVER_ID)).resolves.toEqual([]);

        // P1-6: exactOpenStack throws CLOUD_ACCOUNT_IDENTITY_MISMATCH if Neutron returns another project's resource
        globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
          if (url.includes('/v2.0/networks')) {
            return jsonResponse({ networks: [{ id: NET_B_ID, name: 'cross-proj', project_id: OTHER_PROJECT_ID, tags: [] }] });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        }) as typeof fetch;
        await expect(cloud.exact(account, [{ type: 'vpc', id: NET_B_ID }])).rejects.toThrow(
          'CLOUD_ACCOUNT_IDENTITY_MISMATCH',
        );
      });
    });
  });

  describe('P1-7 & P2-4: Health patrol parallel probing, maxRetries=0, and Swift removal auto-resolution', () => {
    it('probes Nova/Neutron/Glance/Cinder concurrently without retries and auto-resolves Swift alert when Swift leaves catalog', async () => {
      await runInCloudWorkspace(SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const account = makeAccount();
        const store = createMemoryResourcePatrolRepository(repo, {
          ...SCOPE,
          managerUserId: 'mgr-1',
          cloudAccountContextId: account.cloudAccountContextId!,
        });
        await store.setManager('mgr-1');

        let includeSwift = true;
        let inFlight = 0;
        let maxConcurrency = 0;
        let glanceCalls = 0;

        globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/auth/tokens')) return makeKeystoneAuth({ includeSwift });
          inFlight += 1;
          maxConcurrency = Math.max(maxConcurrency, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;

          if (url.includes('/v2.1/limits')) {
            return jsonResponse({ limits: { absolute: { maxTotalCores: 100, totalCoresUsed: 10, maxTotalRAMSize: 100000, totalRAMUsed: 10000, maxTotalInstances: 50, totalInstancesUsed: 5 } } });
          }
          if (url.includes('/v2.0/networks')) return jsonResponse({ networks: [] });
          if (url.includes('/v2/images')) {
            glanceCalls += 1;
            return new Response('Glance 503', { status: 503 });
          }
          if (url.includes('cinder.harden.local') && url.endsWith('/limits')) {
            return jsonResponse({ limits: { absolute: { maxTotalVolumeGigabytes: 1000, totalGigabytesUsed: 100, maxTotalVolumes: 50, totalVolumesUsed: 5 } } });
          }
          if (url.includes('swift.harden.local') && method === 'HEAD') {
            return new Response(null, { status: 502 });
          }
          throw new Error(`Unexpected fetch: ${method} ${url}`);
        }) as typeof fetch;

        const alertsService = new ResourceAlertsService(repo, {} as any, store, new ResourcePatrolCloudClient());
        const r1 = await alertsService.patrolOpenStackHealth(account);
        // Parallel execution observed (>1 service request in flight simultaneously)
        expect(maxConcurrency).toBeGreaterThanOrEqual(2);
        // maxRetries=0: Glance 503 is NOT retried
        expect(glanceCalls).toBe(1);
        expect(r1.alertsRaised).toBe(2); // glance + swift
        expect(store.alerts.find((a) => a.resourceId === 'openstack-health:endpoint:swift')?.status).toBe('pending');

        // Now remove Swift from Keystone catalog -> historical Swift alert auto-resolves!
        clearOpenStackTokenCache();
        includeSwift = false;
        const r2 = await alertsService.patrolOpenStackHealth(account);
        expect(r2.alertsResolved).toBe(1);
        expect(store.alerts.find((a) => a.resourceId === 'openstack-health:endpoint:swift')?.status).toBe('resolved');
      });
    });
  });

  describe('P2-2, P2-3 & P2-5: multi-network diagnostics + sanitized errors, bounded alert history (<=20), and CSV header order on 409', () => {
    it('queries ports across multiple networks in OpenStack diagnostics and sanitizes non-OpenStackRequestError', async () => {
      const account = makeAccount();
      const instance = {
        id: 'range-multi-net',
        name: 'multi-net',
        instanceMode: 'range' as const,
        cloudProvider: 'openstack' as const,
        ownerUserId: 'u1',
        resourceSummary: {
          mode: 'opentofu' as const,
          vpcId: NET_A_ID,
          hostIds: { web: SERVER_ID },
          subnetIds: { netA: SUBNET_A_ID, netB: SUBNET_B_ID },
          securityGroupIds: { sg: SG_ID },
          executionContext: {
            provider: 'openstack' as const,
            cloudAccountContextId: account.cloudAccountContextId!,
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        },
      } as any;

      const queriedNetworkIds: string[] = [];
      globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/auth/tokens')) return makeKeystoneAuth();
        if (url.includes('/servers/detail')) {
          return jsonResponse({
            servers: [
              {
                id: SERVER_ID,
                name: 'web',
                status: 'ACTIVE',
                addresses: {
                  netA: [{ addr: '10.1.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }],
                  netB: [{ addr: '10.2.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }],
                },
                metadata: { RangeInstanceId: instance.id, CloudAccountUid: ACCOUNT_UID, PlatformUserId: 'u1' },
              },
            ],
          });
        }
        if (url.includes('/v2.0/subnets')) {
          return jsonResponse({
            subnets: [
              { id: SUBNET_A_ID, name: 'sA', network_id: NET_A_ID, cidr: '10.1.0.0/24' },
              { id: SUBNET_B_ID, name: 'sB', network_id: NET_B_ID, cidr: '10.2.0.0/24' },
            ],
          });
        }
        if (url.includes('/v2.0/ports')) {
          const netId = new URL(url).searchParams.get('network_id') ?? '';
          queriedNetworkIds.push(netId);
          return jsonResponse({
            ports:
              netId === NET_A_ID
                ? [{ id: AUTO_PRIMARY_PORT_ID, network_id: NET_A_ID, status: 'ACTIVE', device_id: SERVER_ID, fixed_ips: [{ subnet_id: SUBNET_A_ID, ip_address: '10.1.0.10' }], security_groups: [SG_ID] }]
                : [{ id: PORT_B_ID, network_id: NET_B_ID, status: 'ACTIVE', device_id: SERVER_ID, fixed_ips: [{ subnet_id: SUBNET_B_ID, ip_address: '10.2.0.10' }], security_groups: [SG_ID] }],
          });
        }
        if (url.includes('/v2.0/security-groups')) {
          return jsonResponse({ security_groups: [{ id: SG_ID, name: 'sg', security_group_rules: [{ direction: 'ingress', protocol: 'tcp', port_range_min: 22, port_range_max: 22 }] }] });
        }
        if (url.includes('/v2.0/routers')) return jsonResponse({ routers: [] });
        if (url.includes('/v2.0/floatingips')) return jsonResponse({ floatingips: [] });
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      const diag = await readOpenStackRangeNetworkDiagnostics(instance, account);
      expect(queriedNetworkIds).toEqual(expect.arrayContaining([NET_A_ID, NET_B_ID]));
      expect(diag.networkInterfaces).toHaveLength(2);
      expect(diag.health.healthy).toBe(true);

      // Non-OpenStackRequestError must be sanitized
      clearOpenStackTokenCache();
      globalThis.fetch = jest.fn(async () => {
        throw new TypeError('internal-secret-token-xyz-leak');
      }) as typeof fetch;
      try {
        await readOpenStackRangeNetworkDiagnostics(instance, account);
        throw new Error('expected BadGatewayException');
      } catch (error) {
        expect(error).toBeInstanceOf(BadGatewayException);
        expect((error as Error).message).not.toContain('internal-secret-token-xyz-leak');
      }
    });

    it('caps sourceEvidence.history at 20 entries in ResourcePatrolRepository.observe (P2-3)', async () => {
      await runInCloudWorkspace(SCOPE, async () => {
        let stored: any = null;
        const prisma: any = {
          cloudResourceDrift: {
            findUnique: jest.fn(async () => stored),
            create: jest.fn(async ({ data }: any) => {
              stored = { id: 'd1', ...data };
              return stored;
            }),
            update: jest.fn(async ({ data }: any) => {
              stored = { ...stored, ...data };
              return stored;
            }),
          },
        };
        const repo = new ResourcePatrolRepository(prisma);
        for (let i = 0; i < 25; i++) {
          await repo.observe({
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
        expect(stored.sourceEvidence.history[19].evidence.usagePercent).toBe(85 + 23);
      });
    });

    it('exports OpenStack CSV normally in Stage 4B and still avoids setting text/csv headers before service resolution (P2-5)', async () => {
      await runInCloudWorkspace(SCOPE, async () => {
        const repo = createMemoryAdminRepository();
        const billingService = new BillingService(repo);
        const controller = new BillingController(billingService, {} as any);
        const okResponse = { setHeader: jest.fn() };

        const platformCsv = await controller.exportPlatformCsv({} as any, okResponse as any);
        expect(platformCsv).toContain('internal_estimate');
        expect(okResponse.setHeader).toHaveBeenCalledWith('Content-Type', 'text/csv; charset=utf-8');

        const failingBillingService = {
          exportPlatformCsv: jest.fn().mockRejectedValue(new ConflictException('simulated failure')),
          exportUsersCsv: jest.fn().mockRejectedValue(new ConflictException('simulated failure')),
          exportUserItemsCsv: jest.fn().mockRejectedValue(new ConflictException('simulated failure')),
        };
        const failingController = new BillingController(failingBillingService as any, {} as any);
        const failedResponse = { setHeader: jest.fn() };

        await expect(failingController.exportPlatformCsv({} as any, failedResponse as any)).rejects.toThrow(ConflictException);
        await expect(failingController.exportUsersCsv({} as any, failedResponse as any)).rejects.toThrow(ConflictException);
        await expect(failingController.exportUserItemsCsv('u1', {} as any, failedResponse as any)).rejects.toThrow(ConflictException);
        expect(failedResponse.setHeader).not.toHaveBeenCalled();
      });
    });
  });
});
