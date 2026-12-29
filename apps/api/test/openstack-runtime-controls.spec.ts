import { BadGatewayException, ConflictException, ForbiddenException } from '@nestjs/common';

import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { InstancePowerService } from '../src/admin/instance-power.service';
import { InstancePowerCloudClient } from '../src/admin/instance-power-cloud';
import { RangeNodeResetService } from '../src/admin/range-node-reset.service';
import { NodeResetCloudError, RangeNodeResetCloudClient } from '../src/admin/range-node-reset-cloud.client';
import { InstanceExpiryController } from '../src/admin/instance-expiry.controller';
import { InstanceExpiryService } from '../src/admin/instance-expiry.service';
import { RangeDnsVerificationService } from '../src/admin/range-dns-verification.service';
import {
  clearOpenStackTokenCache,
  encodeNovaUserDataBase64,
  OpenStackClient,
  OpenStackRequestError,
} from '../src/admin/openstack-client';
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
import { buildOpenStackAccountUid } from '../src/admin/openstack-types';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { SystemCloudAccountContext } from '../src/admin/system-config.service';
import { createBillingLedgerResourceQuery } from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import { createPrismaStub } from './support/prisma-stub';
import { saveEnv } from './support/aliyun-harness';
import {
  jsonResponse,
  makeKeystoneTokenResponse,
  makeOpenStackAccount,
  mockOpenStackFetch,
  OS_IDS,
} from './support/openstack-harness';

const AUTH_URL = 'https://keystone.private.local:5000/v3';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_UID = buildOpenStackAccountUid(AUTH_URL, PROJECT_ID);
const {
  serverId: SERVER_ID,
  imageId: IMAGE_ID,
  netId: NETWORK_ID,
  subnetId: SUBNET_ID,
  portId: PORT_ID,
  sgId: SG_ID,
  routerId: ROUTER_ID,
  fipId: FIP_ID,
  dnatId: PF_ID,
} = OS_IDS;
const SCOPE = { cloudWorkspaceId: 'ws-openstack-1', provider: 'openstack' as const, accountUid: ACCOUNT_UID };

const makeAccount = (overrides: Partial<SystemCloudAccountContext> = {}) =>
  makeOpenStackAccount({
    accountUid: ACCOUNT_UID,
    accessKeyId: 'app-cred-id',
    accessKeySecret: 'app-cred-secret-xyz',
    providerConfig: {
      authUrl: AUTH_URL,
      authType: 'application_credential',
      projectId: PROJECT_ID,
      novncPublicBaseUrl: 'https://portal.example.com/vnc-proxy/os1',
    },
    ...overrides,
  });

const execCtx = (ctxId = 'ctx-os-1') => ({
  provider: 'openstack' as const,
  cloudAccountContextId: ctxId,
  cloudAccountUid: ACCOUNT_UID,
  regionId: 'RegionOne',
  zoneId: 'nova',
});
const tokenOpts = { baseUrl: 'https://os.private.local', projectId: PROJECT_ID };

describe('OpenStack runtime controls, noVNC, power (#18), reset, expiry, DNS, and diagnostics', () => {
  let restoreEnv: () => void;
  beforeEach(() => {
    restoreEnv = saveEnv('OPENSTACK_NOVNC_PUBLIC_BASE_URL', 'OPENSTACK_ECONOMICAL_STOP_MODE');
    clearOpenStackTokenCache();
    delete process.env.OPENSTACK_NOVNC_PUBLIC_BASE_URL;
    delete process.env.OPENSTACK_ECONOMICAL_STOP_MODE;
  });
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  it('controls node start/stop/reboot, rewrites noVNC URL via providerConfig or env fallback, and guards pack-image/DNS/Keystone project', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const { prisma, adminTx } = createPrismaStub();
      const account = makeAccount();
      const instance = await prisma.rangeInstance.create({
        data: {
          name: 'os-range-1',
          status: 'running',
          ownerUserId: 'user-1',
          cloudProvider: 'openstack',
          resourceSummary: { mode: 'opentofu', hostIds: { web: SERVER_ID }, executionContext: execCtx() },
        },
      });

      let serverStatus = 'ACTIVE';
      const actionsCalled: Array<Record<string, unknown>> = [];
      mockOpenStackFetch(
        [
          (url, init) => {
            const m = init?.method ?? 'GET';
            if (url.endsWith(`/servers/${SERVER_ID}`) && m === 'GET') {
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
            if (url.endsWith(`/servers/${SERVER_ID}/action`) && m === 'POST') {
              const p = JSON.parse(String(init?.body ?? '{}'));
              actionsCalled.push(p);
              if ('os-stop' in p) serverStatus = 'SHUTOFF';
              if ('os-start' in p || 'unshelve' in p) serverStatus = 'ACTIVE';
              return new Response(null, { status: 202 });
            }
            if (url.endsWith(`/servers/${SERVER_ID}/remote-consoles`) && m === 'POST') {
              return jsonResponse({
                remote_console: {
                  protocol: 'vnc',
                  type: 'novnc',
                  url: 'http://192.168.100.10:6080/vnc_auto.html?path=%3Ftoken%3Dabc123',
                },
              });
            }
            return null;
          },
        ],
        tokenOpts,
      );

      const cfg = {
        getAccountContextById: jest.fn(async () => account),
        getExecutionAccountContext: jest.fn(async () => account),
      };
      const svc = new RangeInstanceNodeActionsService(prisma, cfg as any, {} as any);
      const user = { id: 'user-1', role: 'user' as const };

      expect(await svc.run(instance.id, 'web', 'open-vnc', {}, user)).toMatchObject({
        status: 'accepted',
        action: 'open-vnc',
        webTerminalUrl:
          'https://portal.example.com/vnc-proxy/os1/vnc_auto.html?path=vnc-proxy%2Fos1%2F%3Ftoken%3Dabc123',
      });

      process.env.OPENSTACK_NOVNC_PUBLIC_BASE_URL = 'https://env-portal.example.com/vnc-proxy';
      cfg.getAccountContextById.mockResolvedValue(
        makeAccount({
          providerConfig: { authUrl: AUTH_URL, authType: 'application_credential', projectId: PROJECT_ID },
        }),
      );
      expect(await svc.run(instance.id, 'web', 'open-vnc', {}, user)).toMatchObject({
        webTerminalUrl:
          'https://env-portal.example.com/vnc-proxy/vnc_auto.html?path=vnc-proxy%2F%3Ftoken%3Dabc123',
      });

      await svc.run(instance.id, 'web', 'stop', {}, user);
      await svc.run(instance.id, 'web', 'start', {}, user);
      await svc.run(instance.id, 'web', 'reboot', {}, user);
      expect(actionsCalled).toEqual([
        { 'os-stop': null },
        { 'os-start': null },
        { reboot: { type: 'SOFT' } },
      ]);
      await expect(svc.run(instance.id, 'web', 'verify-dns', {}, user)).rejects.toThrow(
        OPENSTACK_DNS_UNSUPPORTED_MESSAGE,
      );

      // pack-image delegates before creating, rejects foreign ownership, and verifies Keystone project on stop
      await prisma.packedImageArtifact.create({
        data: {
          id: 'art-1',
          cloudProvider: 'openstack',
          cloudAccountContextId: account.cloudAccountContextId!,
          cloudAccountUid: ACCOUNT_UID,
          regionId: 'RegionOne',
          ownerUserId: 'user-1',
          sourceRangeInstanceId: instance.id,
          sourceHostKey: 'web',
          sourceInstanceId: SERVER_ID,
          sourceDiskIds: [],
          status: 'pending',
        } as any,
      });
      const callOrder: string[] = [];
      const packed = {
        begin: jest.fn(async () => ({
          id: 'art-1',
          createdAt: new Date(),
          submissionToken: 'tok-1',
          status: 'pending',
        })),
        updateClaimed: jest.fn(async (_id: string, _t: string, patch: any) => {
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
      jest
        .spyOn(AdminTransactionsService.prototype, 'withPackedImageArtifactClaim')
        .mockImplementation(async (_id, _t, work) => work(prisma, adminTx));
      await new RangeInstanceNodeActionsService(
        prisma,
        { getAccountContextById: jest.fn(async () => account) } as any,
        packed as any,
      ).run(instance.id, 'web', 'pack-image', { displayName: 'web-snap' }, user);
      expect(callOrder).toEqual(['submitOpenStackImage', 'updateClaimed:withImageId']);

      jest.restoreAllMocks();
      mockOpenStackFetch(
        [
          (url) =>
            url.includes('/servers/')
              ? jsonResponse({
                  server: {
                    id: SERVER_ID,
                    name: 'foreign',
                    status: 'ACTIVE',
                    addresses: {},
                    metadata: { RangeInstanceId: 'other-range' },
                  },
                })
              : null,
        ],
        tokenOpts,
      );
      const fbPacked = {
        begin: jest.fn(async () => ({ id: 'art-2', createdAt: new Date(), submissionToken: 'tok-2' })),
        updateClaimed: jest.fn(async () => ({})),
        endSubmission: jest.fn(async () => undefined),
      };
      const fbSvc = new RangeInstanceNodeActionsService(
        prisma,
        { getAccountContextById: jest.fn(async () => account) } as any,
        fbPacked as any,
      );
      await expect(fbSvc.run(instance.id, 'web', 'pack-image', { displayName: 'bad' }, user)).rejects.toThrow(
        BadGatewayException,
      );
      expect(fbPacked.updateClaimed.mock.calls.some((c: any[]) => c[2]?.status === 'creating')).toBe(false);
      await expect(fbSvc.run(instance.id, 'web', 'verify-dns', {}, user)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: OPENSTACK_DNS_UNSUPPORTED_CODE }),
      });

      clearOpenStackTokenCache();
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        if (String(input).endsWith('/auth/tokens'))
          return makeKeystoneTokenResponse({ projectId: '99999999-bbbb-4999-8999-999999999999' });
        throw new Error('should not call Nova');
      });
      await expect(fbSvc.run(instance.id, 'web', 'stop', {}, user)).rejects.toThrow('项目身份与冻结记录不符');
    });
  });

  it('defaults economical_stop to os-stop/os-start (#18), supports opt-in shelve/unshelve, and protects *-shelved images', async () => {
    await runInCloudWorkspace(SCOPE, async () => {
      const { prisma, adminTx } = createPrismaStub();
      const user = await prisma.platformUser.create({
        data: {
          id: 'owner1',
          username: 'owner1',
          loginUsername: 'owner1',
          passwordHash: 'x',
          role: 'user',
          status: 'active',
        },
      });
      const account = makeAccount();
      const instance = await prisma.rangeInstance.create({
        data: {
          name: 'os-single-power',
          instanceMode: 'single',
          status: 'running',
          ownerUserId: user.id,
          cloudProvider: 'openstack',
          expiresAt: new Date(Date.now() + 2 * 3600_000),
        },
      });
      const createJob = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: instance.id,
          jobType: 'create',
          triggeredBy: user.id,
          status: 'succeeded',
          startedAt: new Date(),
        },
      });
      await createBillingLedgerResourceQuery(prisma, {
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
      await prisma.rangeInstance.update({
        where: { id: instance.id },
        data: {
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
          resourceSummary: { mode: 'opentofu', hostIds: { host: SERVER_ID }, executionContext: execCtx() },
        },
      });

      let status = 'ACTIVE';
      const actions: string[] = [];
      mockOpenStackFetch(
        [
          (url, init) => {
            const m = init?.method ?? 'GET';
            if (url.endsWith(`/servers/${SERVER_ID}`) && m === 'GET')
              return jsonResponse({
                server: {
                  id: SERVER_ID,
                  name: 'os-host',
                  status,
                  addresses: { net1: [{ addr: '10.20.0.5', version: 4, 'OS-EXT-IPS:type': 'fixed' }] },
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    RangeInstanceId: instance.id,
                    PlatformUserId: user.id,
                    PlatformCreateJobId: createJob.id,
                  },
                },
              });
            if (url.includes('/ports?') && m === 'GET')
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
            if (url.includes('/os-volume_attachments')) return jsonResponse({ volumeAttachments: [] });
            if (url.endsWith(`/servers/${SERVER_ID}/action`) && m === 'POST') {
              const act = Object.keys(JSON.parse(String(init?.body ?? '{}')))[0];
              actions.push(act);
              if (act === 'os-stop') status = 'SHUTOFF';
              if (act === 'shelve') status = 'SHELVED_OFFLOADED';
              if (act === 'os-start' || act === 'unshelve') status = 'ACTIVE';
              return new Response(null, { status: 202 });
            }
            return null;
          },
        ],
        tokenOpts,
      );

      const cloud = new InstancePowerCloudClient();
      const powerService = new InstancePowerService(
        prisma,
        { getAccountContextById: jest.fn(async () => account) } as any,
        cloud,
        undefined,
        adminTx,
      );
      const actor = { id: user.id, role: 'user' as const };
      const target = { kind: 'single' as const, id: instance.id };
      expect(resolveOpenStackPowerStopMode(account)).toBe('os-stop');

      for (const op of ['economical_stop', 'resume'] as const) {
        const preview = await powerService.preview(target, op, actor);
        const accepted = await powerService.submit(target, op, actor, preview.planDigest);
        const job: any = await prisma.provisionJob.update({
          where: { id: accepted.items[0].jobId! },
          data: { status: 'running', startedAt: new Date() },
        });
        expect(await powerService.execute(job, async () => undefined)).toEqual({
          pending: false,
          failed: false,
        });
        if (op === 'economical_stop')
          expect(
            ((await prisma.rangeInstance.findUnique({ where: { id: instance.id } })) as any)?.powerControl
              ?.state,
          ).toBe('economical_stopped');
      }
      expect(actions).toEqual(['os-stop', 'os-start']);

      const shelveAcc = makeAccount({
        providerConfig: { ...account.providerConfig!, powerStopMode: 'shelve' },
      });
      expect(resolveOpenStackPowerStopMode(shelveAcc)).toBe('shelve');
      await cloud.stopEconomical(shelveAcc, SERVER_ID);
      await cloud.start(shelveAcc, SERVER_ID);
      expect(actions).toEqual(['os-stop', 'os-start', 'shelve', 'unshelve']);

      expect(isOpenStackShelvedImage({ name: 'web-node-shelved' })).toBe(true);
      expect(
        isOpenStackShelvedImage({ name: 'custom-image', properties: { shelved_at: '2026-12-14T00:00:00Z' } }),
      ).toBe(true);
      expect(isOpenStackShelvedImage({ name: 'ubuntu-22.04', properties: {} })).toBe(false);
    });
  });

  it('rebuilds node via Nova 2.93 with base64/redaction, prevents poll-0 false convergence, fails on ERROR, and propagates listPorts errors', async () => {
    const plain = '#cloud-config\npassword: SuperSecretUserData999!\n';
    const b64 = Buffer.from('#cloud-config\nhostname: web\n', 'utf8').toString('base64');
    expect(encodeNovaUserDataBase64(plain)).toBe(Buffer.from(plain, 'utf8').toString('base64'));
    expect(encodeNovaUserDataBase64(b64)).toBe(b64);

    const headers: Array<Record<string, string>> = [];
    let failAction = false;
    mockOpenStackFetch(
      [
        (url, init) => {
          if (!url.endsWith(`/servers/${SERVER_ID}/action`)) return null;
          headers.push(Object.fromEntries(new Headers(init?.headers).entries()));
          return failAction
            ? jsonResponse(
                { badRequest: { message: `Invalid user_data=${plain} adminPass=TopSecretPass!` } },
                400,
              )
            : new Response(null, { status: 202 });
        },
      ],
      tokenOpts,
    );
    const osClient = new OpenStackClient({
      ...makeAccount().providerConfig!,
      accessKeyId: 'ak',
      accessKeySecret: 'sk',
      regionId: 'RegionOne',
    });
    await osClient.serverAction(SERVER_ID, 'rebuild', {
      rebuild: { imageRef: IMAGE_ID, adminPass: 'TopSecretPass!', userData: plain },
    });
    expect(headers[0]['openstack-api-version']).toBe('compute 2.93');
    failAction = true;
    const redErr = await osClient
      .serverAction(SERVER_ID, 'rebuild', {
        rebuild: { imageRef: IMAGE_ID, adminPass: 'TopSecretPass!', userData: plain },
      })
      .catch((e) => e);
    expect(redErr).toBeInstanceOf(OpenStackRequestError);
    expect(redErr.message).not.toMatch(/SuperSecretUserData999!|TopSecretPass!/);

    await runInCloudWorkspace(SCOPE, async () => {
      const { prisma, adminTx } = createPrismaStub();
      const account = makeAccount();
      const inst: any = await prisma.rangeInstance.create({
        data: {
          name: 'os-reset-range',
          status: 'running',
          ownerUserId: 'user-1',
          cloudProvider: 'openstack',
          expiresAt: new Date(Date.now() + 3 * 3600_000),
          runtimeTopologyGraph: {
            nodes: [{ id: 'web', kind: 'ecs', label: 'Web Server', imageId: IMAGE_ID }],
          } as any,
          runtimeCredentials: { web: { username: 'root', password: 'StrongPassword123!' } },
          resourceSummary: {
            mode: 'opentofu',
            hostIds: { web: SERVER_ID },
            resolvedImageIds: { web: IMAGE_ID },
            executionContext: execCtx(),
          },
        },
      });
      const cj = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: inst.id,
          jobType: 'create',
          triggeredBy: 'user-1',
          status: 'succeeded',
          startedAt: new Date(),
        },
      });
      await prisma.provisionJobStepLog.create({
        data: {
          jobId: cj.id,
          stepName: 'range_resource_inventory',
          status: 'succeeded',
          message: JSON.stringify({
            version: 1,
            rangeInstanceId: inst.id,
            executionContext: inst.resourceSummary.executionContext,
            resources: { hostIds: { web: SERVER_ID } },
          }),
        },
      });

      let mode: 'transition' | 'race' | 'error' = 'transition';
      let polls = 0;
      let sent = false;
      let failPorts = false;
      const payloads: Array<Record<string, unknown>> = [];
      jest.restoreAllMocks();
      mockOpenStackFetch(
        [
          (url, init) => {
            const m = init?.method ?? 'GET';
            if (url.endsWith(`/servers/${SERVER_ID}`) && m === 'GET') {
              if (sent) polls += 1;
              const status = !sent
                ? 'ACTIVE'
                : mode === 'race'
                  ? 'ACTIVE'
                  : polls === 1
                    ? 'REBUILD'
                    : mode === 'error'
                      ? 'ERROR'
                      : 'ACTIVE';
              const updated =
                mode === 'race' && sent && polls >= 3 ? '2026-12-14T10:01:30Z' : '2026-12-14T10:00:00Z';
              return jsonResponse({
                server: {
                  id: SERVER_ID,
                  name: 'web',
                  status,
                  updated,
                  'OS-EXT-STS:task_state': status === 'REBUILD' ? 'rebuilding' : null,
                  image: { id: IMAGE_ID },
                  addresses: { net1: [{ addr: '10.30.0.5', version: 4, 'OS-EXT-IPS:type': 'fixed' }] },
                  metadata: {
                    CreatedBy: 'cyber-range-platform',
                    RangeInstanceId: inst.id,
                    CloudAccountUid: ACCOUNT_UID,
                    CloudAccountContextId: account.cloudAccountContextId!,
                    PlatformHostKey: 'web',
                    PlatformUserId: 'user-1',
                    PlatformCreateJobId: cj.id,
                  },
                },
              });
            }
            if (url.includes('/ports?'))
              return failPorts
                ? new Response('Down', { status: 503 })
                : jsonResponse({
                    ports: [
                      {
                        id: PORT_ID,
                        name: 'web-port',
                        network_id: NETWORK_ID,
                        status: 'ACTIVE',
                        device_id: SERVER_ID,
                        fixed_ips: [{ subnet_id: SUBNET_ID, ip_address: '10.30.0.5' }],
                        security_groups: [SG_ID],
                      },
                    ],
                  });
            if (url.includes('/os-volume_attachments')) return jsonResponse({ volumeAttachments: [] });
            if (url.endsWith(`/v2/images/${IMAGE_ID}`))
              return jsonResponse({ id: IMAGE_ID, name: 'ubuntu', status: 'active' });
            if (url.endsWith(`/servers/${SERVER_ID}/action`) && m === 'POST') {
              sent = true;
              polls = 0;
              payloads.push(JSON.parse(String(init?.body ?? '{}')));
              return new Response(null, { status: 202 });
            }
            return null;
          },
        ],
        tokenOpts,
      );

      const cloud = new RangeNodeResetCloudClient();
      const resetSvc = new RangeNodeResetService(
        prisma,
        { getExecutionAccountContext: jest.fn(async () => account) } as any,
        cloud,
        {} as any,
        undefined,
        adminTx,
      );
      const actor = { id: 'user-1', role: 'user' as const };
      const runReset = async () => {
        const prev = await resetSvc.preview(inst.id, 'web', actor);
        expect(prev).toMatchObject({ provider: 'openstack', hasDns: false });
        const enq = await resetSvc.enqueue(
          inst.id,
          'web',
          { planDigest: prev.planDigest, confirmedNodeName: prev.nodeName },
          actor,
        );
        const job: any = await prisma.provisionJob.update({
          where: { id: enq.jobId },
          data: { status: 'running', startedAt: new Date() },
        });
        await resetSvc.execute(job, async () => undefined);
        await prisma.provisionJob.update({
          where: { id: job.id },
          data: { status: 'succeeded', finishedAt: new Date() },
        });
        return job.id;
      };

      const job1 = await runReset();
      expect(payloads[0]).toEqual({ rebuild: { imageRef: IMAGE_ID, adminPass: 'StrongPassword123!' } });
      expect(
        (await prisma.provisionJobStepLog.findMany({ where: { jobId: job1 } })).map((s: any) => s.stepName),
      ).toContain('node_reset_verified');

      mode = 'race';
      sent = false;
      await runReset();
      expect(polls).toBeGreaterThanOrEqual(3);

      mode = 'error';
      sent = false;
      await expect(runReset()).rejects.toThrow('RESET_OPENSTACK_REBUILD_ERROR');

      failPorts = true;
      await expect(cloud.host(account, SERVER_ID)).rejects.toThrow(NodeResetCloudError);
    });
  });

  it('updates expiry purely in DB with guards/isReadOnly, rejects OpenStack DNS cleanly, inspects diagnostics, and routes Teaching dispatchPower', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const user = await prisma.platformUser.create({
      data: {
        id: 'owner-exp',
        username: 'owner-exp',
        loginUsername: 'owner-exp',
        passwordHash: 'x',
        role: 'user',
        status: 'active',
      },
    });
    const cloud = { modifyReleaseTime: jest.fn() };
    const powerSvc = new InstancePowerService(prisma, {} as any, cloud as any, undefined, adminTx);
    const expirySvc = new InstanceExpiryService(prisma, powerSvc, {} as any, cloud as any, adminTx);
    const ctrl = new InstanceExpiryController(expirySvc, powerSvc, {} as any);
    const actor = { id: user.id, role: 'user' as const };

    await runInCloudWorkspace(SCOPE, async () => {
      const inst = await prisma.rangeInstance.create({
        data: {
          name: 'os-exp',
          instanceMode: 'single',
          status: 'running',
          ownerUserId: user.id,
          cloudProvider: 'openstack',
          expiresAt: new Date(Date.now() + 2 * 3600_000),
          singleInstanceConfig: {
            executionBackend: 'opentofu',
            cloudAccountContextId: 'ctx-os-1',
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
            zoneId: 'nova',
            hostKey: 'host',
            hostName: 'os-exp',
            baseName: 'os-exp',
            quantityIndex: 1,
            platformImageAssetId: 'asset-1',
            imageId: IMAGE_ID,
            imageDisplayName: 'Ubuntu',
            cpu: 2,
            memory: 4,
            systemDiskSize: 40,
          },
          resourceSummary: { mode: 'opentofu', hostIds: { host: SERVER_ID }, executionContext: execCtx() },
        },
      });
      const target = { kind: 'single' as const, id: inst.id };
      await expect(
        expirySvc.preview(target, actor, new Date(Date.now() - 60_000).toISOString()),
      ).rejects.toThrow('晚于当前时间');
      await expect(
        expirySvc.preview(target, actor, new Date(Date.now() + 1200 * 86_400_000).toISOString()),
      ).rejects.toThrow('允许上限');

      const nextExp = new Date(Date.now() + 5 * 3600_000).toISOString();
      const prev = await expirySvc.preview(target, actor, nextExp);
      const sub = await expirySvc.submit(target, actor, nextExp, prev.planDigest);
      expect(sub.status).toBe('accepted');
      expect(cloud.modifyReleaseTime).not.toHaveBeenCalled();
      expect(
        (await prisma.rangeInstance.findUnique({ where: { id: inst.id } }))?.expiresAt?.toISOString(),
      ).toBe(nextExp);
      expect((await prisma.provisionJob.findUnique({ where: { id: sub.items[0].jobId } }))?.status).toBe(
        'succeeded',
      );
      expect(
        (await prisma.provisionJobStepLog.findMany({ where: { jobId: sub.items[0].jobId } })).some(
          (s: any) => s.stepName === 'expiry_db_only_updated',
        ),
      ).toBe(true);

      const plus10 = new Date(Date.now() + 10 * 60_000).toISOString();
      expect((await ctrl.preview({ adminUser: actor } as any, 'single', inst.id, plus10)).expiresAt).toBe(
        plus10,
      );
      await prisma.rangeInstance.update({
        where: { id: inst.id },
        data: { expiresAt: new Date(Date.now() + 3 * 60_000) },
      });
      await expect(expirySvc.preview(target, actor, plus10)).rejects.toThrow('不足 5 分钟');
    });
    await runInCloudWorkspace({ ...SCOPE, isReadOnly: true }, async () => {
      const plus1h = new Date(Date.now() + 3600_000).toISOString();
      await expect(expirySvc.preview({ kind: 'single', id: 'any' }, actor, plus1h)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        expirySvc.submit({ kind: 'single', id: 'any' }, actor, plus1h, 'a'.repeat(64)),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        expirySvc.execute({ id: 'j1', jobType: 'change_expiry' } as any, async () => undefined),
      ).rejects.toThrow(ForbiddenException);
    });

    // DNS client + RangeDnsVerificationService reject/skip OpenStack
    const dnsClient = new DnsGuestCommandClient();
    const account = makeAccount();
    for (const call of [
      () => dnsClient.assertOwned({} as any, 'web', SERVER_ID, account),
      () => dnsClient.submit(account, SERVER_ID, 'echo hi', 'n1'),
      () => dnsClient.read(account, 'inv-1', SERVER_ID),
    ]) {
      await expect(call()).rejects.toMatchObject({
        status: 409,
        response: { code: OPENSTACK_DNS_UNSUPPORTED_CODE, message: OPENSTACK_DNS_UNSUPPORTED_MESSAGE },
      });
    }
    const dnsRange: any = {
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
        hostIds: { win: SERVER_ID },
        executionContext: execCtx('ctx-os-ctrl'),
      },
    };
    const dnsMockClient = { assertOwned: jest.fn(), submit: jest.fn(), read: jest.fn() };
    const dnsSvc = new RangeDnsVerificationService(
      {
        rangeInstance: { findUnique: jest.fn(async () => dnsRange) },
        provisionJob: {
          findMany: jest.fn(async () => []),
          findUnique: jest.fn(async () => ({ status: 'succeeded', rangeInstanceId: dnsRange.id })),
        },
      } as any,
      { getAccountContextById: jest.fn(async () => account), runInWorkspace: jest.fn() } as any,
      dnsMockClient as any,
      {
        check: jest.fn(async () => ({
          source: {
            provider: 'openstack',
            cloudAccountUid: ACCOUNT_UID,
            cloudAccountContextId: 'ctx-os-ctrl',
          },
          scope: { workspaceId: SCOPE.cloudWorkspaceId, attemptId: 'a1', paperItemId: 'p1', learnerId: 'u1' },
        })),
      } as any,
      { updateRangeInstanceDnsState: jest.fn(async () => true) } as any,
    );
    expect(
      dnsSvc.scheduleAll('range-os-1', 'job-1', SCOPE.cloudWorkspaceId, { provider: 'openstack' }),
    ).toEqual({ skipped: true, reason: OPENSTACK_DNS_UNSUPPORTED_CODE });
    expect(await dnsSvc.verifyAll('range-os-1', 'job-1')).toEqual({
      skipped: true,
      reason: OPENSTACK_DNS_UNSUPPORTED_CODE,
    });
    await expect(dnsSvc.verify('range-os-1', 'win', { id: 'u1', role: 'user' })).rejects.toThrow(
      ConflictException,
    );
    await expect(
      dnsSvc.teachingDns('range-os-1', 'win', 'u1', SCOPE.cloudWorkspaceId, false, 'hash'),
    ).rejects.toThrow(ConflictException);
    expect(dnsMockClient.submit).not.toHaveBeenCalled();

    // Network diagnostics (single + multi-network + sanitized failure)
    const netB = '44444444-4444-4444-8444-444444444442';
    const subB = '55555555-5555-4555-8555-555555555552';
    const portB = '66666666-6666-4666-8666-666666666662';
    const diagInst: any = {
      id: 'range-os-diag-1',
      name: 'os-diag',
      instanceMode: 'range',
      cloudProvider: 'openstack',
      ownerUserId: 'user-1',
      resourceSummary: {
        mode: 'opentofu',
        vpcId: NETWORK_ID,
        hostIds: { web: SERVER_ID },
        subnetIds: { dmz: SUBNET_ID, netB: subB },
        securityGroupIds: { webSg: SG_ID },
        natGatewayIds: { router: ROUTER_ID },
        eipAllocationIds: { entry: FIP_ID },
        dnatEntryIds: { webHttp: `${FIP_ID}:${PF_ID}` },
        executionContext: execCtx(),
      },
    };
    const queriedNets: string[] = [];
    mockOpenStackFetch(
      [
        (url) => {
          if (url.includes('/servers/detail'))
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
                    net2: [{ addr: '10.41.0.10', version: 4, 'OS-EXT-IPS:type': 'fixed' }],
                  },
                  metadata: {
                    RangeInstanceId: diagInst.id,
                    CloudAccountUid: ACCOUNT_UID,
                    PlatformUserId: 'user-1',
                  },
                },
              ],
            });
          if (url.includes('/v2.0/subnets'))
            return jsonResponse({
              subnets: [
                { id: SUBNET_ID, name: 'dmz', network_id: NETWORK_ID, cidr: '10.40.0.0/24' },
                { id: subB, name: 'netB', network_id: netB, cidr: '10.41.0.0/24' },
              ],
            });
          if (url.includes('/v2.0/ports')) {
            const n = new URL(url).searchParams.get('network_id') ?? '';
            queriedNets.push(n);
            return jsonResponse({
              ports: [
                n === netB
                  ? {
                      id: portB,
                      name: 'p2',
                      network_id: netB,
                      status: 'ACTIVE',
                      device_id: SERVER_ID,
                      device_owner: 'compute:nova',
                      fixed_ips: [{ subnet_id: subB, ip_address: '10.41.0.10' }],
                      security_groups: [SG_ID],
                    }
                  : {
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
          if (url.includes('/v2.0/security-groups'))
            return jsonResponse({
              security_groups: [
                {
                  id: SG_ID,
                  name: 'web-sg',
                  tags: [`RangeInstanceId=${diagInst.id}`],
                  security_group_rules: [
                    {
                      direction: 'ingress',
                      protocol: 'tcp',
                      port_range_min: 80,
                      port_range_max: 80,
                      remote_ip_prefix: '0.0.0.0/0',
                    },
                  ],
                },
              ],
            });
          if (url.includes('/v2.0/routers'))
            return jsonResponse({
              routers: [
                {
                  id: ROUTER_ID,
                  name: 'range-router',
                  status: 'ACTIVE',
                  admin_state_up: true,
                  external_gateway_info: {
                    network_id: OS_IDS.extNetId,
                    enable_snat: true,
                    external_fixed_ips: [{ ip_address: '203.0.113.1' }],
                  },
                  tags: [`RangeInstanceId=${diagInst.id}`],
                },
              ],
            });
          if (url.includes(`/v2.0/floatingips/${FIP_ID}/port_forwardings`))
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
          if (url.includes('/v2.0/floatingips'))
            return jsonResponse({
              floatingips: [
                {
                  id: FIP_ID,
                  floating_ip_address: '203.0.113.50',
                  fixed_ip_address: '10.40.0.10',
                  floating_network_id: OS_IDS.extNetId,
                  router_id: ROUTER_ID,
                  port_id: PORT_ID,
                  status: 'ACTIVE',
                  tags: [`RangeInstanceId=${diagInst.id}`],
                },
              ],
            });
          return null;
        },
      ],
      tokenOpts,
    );

    const diag = await readOpenStackRangeNetworkDiagnostics(diagInst, account);
    expect(diag).toMatchObject({
      status: 'succeeded',
      provider: 'openstack',
      regionId: 'RegionOne',
      health: { healthy: true },
    });
    expect(queriedNets).toEqual(expect.arrayContaining([NETWORK_ID, netB]));
    expect(diag.networkInterfaces).toHaveLength(2);
    expect(diag.instances[0]).toMatchObject({
      nodeId: 'web',
      instanceId: SERVER_ID,
      online: true,
      privateIp: '10.40.0.10',
    });
    expect(diag.forwardEntries[0]).toMatchObject({
      externalPort: '8080',
      internalPort: '80',
      status: 'Available',
    });

    const diagSvc = new RangeNetworkDiagnosticsService(
      {
        billingLedgerResource: {
          findMany: jest.fn(async () => [
            {
              cloudResourceId: SERVER_ID,
              ownerUserId: 'user-1',
              rangeInstanceId: diagInst.id,
              cloudAccountUid: ACCOUNT_UID,
              regionId: 'RegionOne',
            },
          ]),
        },
      } as any,
      { getExecutionAccountContext: jest.fn(async () => account) } as any,
    );
    expect(await diagSvc.get(diagInst, { id: 'user-1', role: 'user' })).toMatchObject({
      status: 'succeeded',
      provider: 'openstack',
    });

    clearOpenStackTokenCache();
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('internal-secret-token-xyz-leak'));
    const diagErr = await readOpenStackRangeNetworkDiagnostics(diagInst, account).catch((e) => e);
    expect(diagErr).toBeInstanceOf(BadGatewayException);
    expect(diagErr.message).not.toContain('internal-secret-token-xyz-leak');

    // TeachingInstancesService.dispatchPower OpenStack routing vs tencent_cloud rejection
    const mkPower = (
      provider: 'openstack' | 'tencent_cloud',
      planProvider?: 'openstack' | 'tencent_cloud',
    ) => {
      const t = new Date('2026-12-14T10:00:00.000Z');
      const fut = new Date(Date.now() + 3600_000);
      const job: any = {
        id: 'j-p',
        rangeInstanceId: 's-1',
        cloudWorkspaceId: SCOPE.cloudWorkspaceId,
        jobType: 'economical_stop',
        status: 'running',
        triggeredBy: 'admin-1',
        startedAt: t,
      };
      const tx: any = {
        platformUser: {
          findUnique: jest.fn(async () => ({ id: 'admin-1', username: 'admin', role: 'admin' })),
        },
        cloudWorkspace: { findUnique: jest.fn(async () => ({ provider })) },
      };
      const svc = new TeachingInstancesService(
        { $transaction: jest.fn(async (w: any) => w(tx)) } as any,
        {} as any,
        {} as any,
        {} as any,
      );
      jest
        .spyOn(svc as any, 'lockSingleTarget')
        .mockResolvedValue({
          id: 's-1',
          name: 's',
          instanceMode: 'single',
          status: 'running',
          cloudProvider: provider,
          cloudWorkspaceId: SCOPE.cloudWorkspaceId,
          ownerUserId: 'l1',
          expiresAt: fut,
          updatedAt: t,
          lastJobId: job.id,
          lastJob: job,
          singleInstanceConfig: {
            hostKey: 'ecs',
            cloudAccountContextId: 'ctx-1',
            cloudAccountUid: ACCOUNT_UID,
            regionId: 'RegionOne',
          },
          resourceSummary: { mode: 'opentofu', hostIds: { ecs: SERVER_ID } },
          powerControl: { jobId: job.id, phase: 'stopping', state: 'running' },
        });
      jest
        .spyOn(svc as any, 'readyPower')
        .mockResolvedValue({
          deadline: fut.valueOf(),
          account: {
            id: 'ctx-1',
            accountUid: ACCOUNT_UID,
            cloudWorkspaceId: SCOPE.cloudWorkspaceId,
            provider,
            regionId: 'RegionOne',
            updatedAt: t,
          },
        });
      return {
        svc,
        job,
        plan: {
          target: { kind: 'single', id: 's-1' },
          instanceId: 's-1',
          cloudWorkspaceId: SCOPE.cloudWorkspaceId,
          instanceMode: 'single',
          ownerUserId: 'l1',
          provider: planProvider,
          cloudAccountContextId: 'ctx-1',
          accountUid: ACCOUNT_UID,
          regionId: 'RegionOne',
          workspaceDelegated: true,
          expiresAt: fut.toISOString(),
          hosts: [{ nodeId: 'ecs', instanceId: SERVER_ID }],
        } as any,
      };
    };
    const os1 = mkPower('openstack', undefined);
    expect(await os1.svc.dispatchPower(os1.job, os1.plan, async () => 'ok-os')).toBe('ok-os');
    const tc = mkPower('tencent_cloud', 'tencent_cloud');
    await expect(tc.svc.dispatchPower(tc.job, tc.plan, async () => 'nope')).rejects.toThrow(
      'POWER_ACTOR_NO_LONGER_AUTHORIZED',
    );
  });
});
