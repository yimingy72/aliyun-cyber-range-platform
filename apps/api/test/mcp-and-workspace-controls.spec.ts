import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { RangeInstanceRecord } from '../src/admin/admin-record.types';
import { imageRpc } from '../src/admin/aliyun-image-rpc';
import { McpManagementService, type McpServiceHealthStatus } from '../src/admin/mcp-management.service';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import type { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangesController } from '../src/admin/ranges.controller';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { SystemConfigController } from '../src/admin/system-config.controller';
import type { SystemConfigService } from '../src/admin/system-config.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { PRESET_ROLES, type PresetRoleKey } from '../src/authorization/permission-catalog';
import type { PlatformAccessService } from '../src/authorization/platform-access.service';
import type { PrismaService } from '../src/database/prisma.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { attachmentObject, DEFAULT_LOCAL_ATTACHMENT_ROOT } from '../src/teaching/practical-attachment-store';
import { WorkspaceAttachmentStorage } from '../src/teaching/workspace-attachment-storage';
import { createGate, saveEnv } from './support/aliyun-harness';
import { createPrismaStub } from './support/prisma-stub';

describe('MCP access auditing, confirmation cycles, unsupported cloud fences & workspace attachment storage', () => {
  describe.each(['single', 'range'] as const)('%s credential access auditing', (kind) => {
    const actor = { id: 'user-1', username: 'user', role: 'user' as const };
    const req = {
      headers: { 'x-request-id': 'audit-request' },
      adminUser: actor,
      authContext: { user: actor, source: 'mcp', oauthClientId: 'fixture-mcp' },
    } as AuthenticatedPlatformRequest;
    const setup = () => {
      const getAccessById = jest.fn(),
        runAction = jest.fn(),
        audit = jest.fn().mockResolvedValue(undefined);
      const ctrl =
        kind === 'single'
          ? new SingleInstancesController(
              { getAccessById, runAction } as never,
              { audit } as never,
              {} as never,
            )
          : new RangesController(
              { getAccessById, runAction } as never,
              { run: runAction } as never,
              { audit } as never,
            );
      return {
        audit,
        getAccessById,
        runAction,
        access: () => ctrl.getAccess(req, 'owned-instance'),
        vnc: () =>
          ctrl instanceof SingleInstancesController
            ? ctrl.runAction(req, 'owned-instance', 'open-vnc', {})
            : ctrl.runNodeAction(req, 'owned-instance', 'node-1', 'open-vnc', {}),
      };
    };

    it('audits after ownership check, skips audit on rejection, and awaits audit before returning sensitive output', async () => {
      const f = setup(),
        gate = createGate();
      f.getAccessById.mockImplementation(async () => {
        await gate.promise;
        return { id: 'owned-instance', password: 'fixture-private-value' };
      });
      const res = f.access();
      expect(f.audit).not.toHaveBeenCalled();
      gate.release();
      await expect(res).resolves.toEqual({ id: 'owned-instance', password: 'fixture-private-value' });
      expect(f.audit.mock.calls[0][0]).toMatchObject({
        actorUserId: 'user-1',
        phase: 'succeeded',
        targetId: 'owned-instance',
      });
      expect(JSON.stringify(f.audit.mock.calls)).not.toContain('fixture-private-value');

      const fRej = setup();
      fRej.getAccessById.mockRejectedValue(new ForbiddenException('Not owned'));
      await expect(fRej.access()).rejects.toThrow('Not owned');
      expect(fRej.audit).not.toHaveBeenCalled();

      for (const action of ['access', 'vnc'] as const) {
        const fWait = setup(),
          auditGate = createGate();
        fWait.audit.mockReturnValue(auditGate.promise);
        fWait.getAccessById.mockResolvedValue({ id: 'owned-instance' });
        fWait.runAction.mockResolvedValue({ nodeId: 'node-1' });
        let settled = false;
        const done = fWait[action]().then(() => {
          settled = true;
        });
        await new Promise((r) => setImmediate(r));
        expect([fWait.audit.mock.calls.length, settled]).toEqual([1, false]);
        auditGate.release();
        await done;
        expect(settled).toBe(true);
      }
    });
  });

  it('enforces MCP controller confirmation cycles across power delegation, node reboots, and system config updates', async () => {
    const workspace = {
      cloudWorkspaceId: 'mcp-fixture-space',
      provider: 'alibaba_cloud' as const,
      accountUid: '100001',
    };
    const user = {
      id: 'user-1',
      username: 'alice',
      role: 'admin' as const,
      cloudWorkspaceId: workspace.cloudWorkspaceId,
      isPlatformManager: false,
      selectedCloudWorkspaceId: null,
    };
    const manager = {
      id: 'manager',
      username: 'manager',
      role: 'admin' as const,
      cloudWorkspaceId: null,
      isPlatformManager: true,
      selectedCloudWorkspaceId: workspace.cloudWorkspaceId,
    };
    const baseReq: AuthenticatedPlatformRequest = {
      headers: {},
      adminUser: user,
      authContext: { user, source: 'mcp', oauthClientId: 'mcp-gateway' },
    };
    const confirm = async (action: (r: AuthenticatedPlatformRequest) => Promise<unknown>, r = baseReq) => {
      let cid: string | undefined;
      try {
        await action(r);
      } catch (e) {
        expect(e).toBeInstanceOf(ConflictException);
        cid = ((e as ConflictException).getResponse() as { confirmationId: string }).confirmationId;
      }
      expect(cid).toEqual(expect.any(String));
      return action({ ...r, headers: { ...r.headers, 'x-confirmation-id': cid } });
    };

    await runInCloudWorkspace(workspace, async () => {
      const delegated = jest.fn().mockResolvedValue(true);
      const submit = jest.fn().mockResolvedValue({ status: 'pending', jobId: 'original-job' });
      const sCtrl = new SingleInstancesController(
        {
          mcpUsesDelegation: delegated,
          workspacePower: submit,
          prepareWorkspacePowerConfirmation: async () => ({
            targetId: 'one',
            targetSnapshot: {
              mode: 'workspace',
              targetId: 'one',
              action: 'resume',
              expectedVersion: 'v1',
              requestId: 'one-request',
            },
            summary: {},
          }),
        } as never,
        new OperationControlService(createPrismaStub().prisma),
        {} as never,
        { validateTarget: () => ({ kind: 'single', id: 'one' }) } as never,
      );
      const req = { ...baseReq, headers: { 'x-idempotency-key': 'stable' } };
      const send = (cur: AuthenticatedPlatformRequest) =>
        sCtrl.immediatePower(cur, 'one', { action: 'resume' });
      await expect(confirm(send, req)).resolves.toMatchObject({ jobId: 'original-job' });
      await send(req);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0][2]).toEqual({
        action: 'resume',
        expectedVersion: 'v1',
        requestId: 'one-request',
      });
      delegated.mockRejectedValueOnce(new Error('撤权'));
      await expect(send(req)).rejects.toThrow('撤权');

      const run = jest.fn().mockResolvedValue({ status: 'submitted' });
      const rCtrl = new RangesController(
        {
          prepareActionConfirmation: async () => ({ targetId: 'range-1', targetSnapshot: null, summary: {} }),
        } as unknown as RangeInstancesService,
        { run } as unknown as RangeInstanceNodeActionsService,
        new OperationControlService(createPrismaStub().prisma),
      );
      await confirm((c) => rCtrl.runNodeAction(c, 'range-1', 'ecs-1', 'reboot', {}));
      await confirm((c) => rCtrl.runNodeAction(c, 'range-1', 'ecs-1', 'reboot', {}));
      expect(run).toHaveBeenCalledTimes(2);

      const updateSnapshot = jest
        .fn()
        .mockResolvedValue({ accessKeyId: 'test-key', accessKeySecret: 'test-secret' });
      const cCtrl = new SystemConfigController(
        { updateSnapshot } as unknown as SystemConfigService,
        new OperationControlService(createPrismaStub().prisma),
      );
      const mgrReq = {
        ...baseReq,
        adminUser: manager,
        authContext: { ...baseReq.authContext, user: manager },
      };
      await confirm((c) => cCtrl.updateSnapshot(c, { defaultRegion: 'cn-hangzhou' }), mgrReq);
      await confirm((c) => cCtrl.updateSnapshot(c, { defaultRegion: 'cn-shanghai' }), mgrReq);
      expect(updateSnapshot).toHaveBeenCalledTimes(2);
      expect(updateSnapshot).toHaveBeenLastCalledWith({ defaultRegion: 'cn-shanghai' });
    });
  });

  it('blocks unsupported cloud providers across execution, network, image RPC, node actions, and image packing', async () => {
    const account = {
      provider: 'tencent_cloud',
      accountUid: '100001',
      cloudAccountContextId: 'tc-context',
      defaultRegion: 'ap-nanjing',
      defaultZoneId: 'ap-nanjing-1',
      accessKeyId: 'synthetic-id',
      accessKeySecret: 'synthetic-secret',
      accountUidResolved: true,
      imageImportBucket: '',
    };
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected cloud request'));
    try {
      const getAccountContextById = jest.fn().mockResolvedValue(account);
      const batchSvc = new SingleInstanceBatchExecutionService(
        {} as never,
        { getAccountContextById } as never,
      );
      await expect(
        batchSvc.resolveInstanceAccount({ cloudProvider: 'tencent_cloud' } as RangeInstanceRecord),
      ).rejects.toThrow('尚未开放');
      expect(getAccountContextById).not.toHaveBeenCalled();
      await expect(
        batchSvc.resolveInstanceAccount({
          cloudProvider: 'alibaba_cloud',
          singleInstanceConfig: { cloudAccountContextId: 'tc-context', cloudAccountUid: account.accountUid },
        } as RangeInstanceRecord),
      ).rejects.toThrow('厂商');

      const bootstrap = jest.fn(),
        findFirst = jest.fn();
      await expect(
        new SingleInstanceNetworkService(
          { singleInstanceNetworkProfile: { findFirst } } as never,
          {} as never,
          { bootstrapDefaultProfile: bootstrap } as never,
          { serialize: async (w: () => unknown) => w() } as never,
        ).ensureDefaultProfile({ ...account, provider: 'unknown_cloud' } as never),
      ).rejects.toThrow('尚未开放');
      expect(bootstrap).not.toHaveBeenCalled();
      expect(findFirst).not.toHaveBeenCalled();

      for (const provider of ['tencent_cloud', 'unknown_cloud'])
        await expect(
          imageRpc({ ...account, provider, regionId: account.defaultRegion }, 'CreateImage'),
        ).rejects.toThrow('尚未适配');
      await expect(
        new RangeInstanceNodeActionsService(
          {
            rangeInstance: {
              findUnique: jest
                .fn()
                .mockResolvedValue({ id: 'tc-range', cloudProvider: 'tencent_cloud', ownerUserId: 'owner' }),
            },
          } as never,
          {} as never,
          {} as never,
        ).run('tc-range', 'host', 'reboot', {}, { id: 'owner', role: 'user' }),
      ).rejects.toThrow('尚未开放');
      const createPacked = jest.fn();
      await expect(
        new PackedImagesService(
          {
            packedImageArtifact: { create: createPacked },
            rangeInstance: { findUnique: async () => null },
          } as never,
          {} as never,
        ).begin(
          {
            cloudAccountContextId: 'tc-context',
            cloudAccountUid: account.accountUid,
            regionId: account.defaultRegion,
            ownerUserId: 'owner',
            sourceRangeInstanceId: 'range',
            sourceHostKey: 'host',
            sourceInstanceId: 'ins-existing',
          },
          {
            ...account,
            id: 'tc-context',
            regionId: account.defaultRegion,
            zoneId: account.defaultZoneId,
            status: 'ready',
          } as never,
        ),
      ).rejects.toThrow('尚未开放');
      expect(createPacked).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('isolates teaching workspace attachment storage across cloud-workspace, local, and static OSS modes', async () => {
    const prev = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k.startsWith('TEACHING_ATTACHMENT_')),
    );
    const clear = () => {
      for (const k of Object.keys(process.env))
        if (k.startsWith('TEACHING_ATTACHMENT_')) delete process.env[k];
    };
    const ctx = {
      provider: 'alibaba_cloud',
      accountUid: '123',
      accountUidResolved: true,
      accessKeyId: 'fixture',
      accessKeySecret: 'fixture',
      defaultRegion: 'cn-beijing',
    };
    const bucket = 'fixture-teaching';
    try {
      clear();
      process.env.TEACHING_ATTACHMENT_STORAGE = 'cloud-workspace';
      const row = {
        id: 'region',
        imageImportBucket: bucket,
        cloudWorkspace: { activeCloudAccountContextId: 'another-region' },
      };
      const db1 = {
        cloudAccountContext: {
          findMany: jest.fn().mockResolvedValue([row]),
          findFirst: jest.fn().mockResolvedValue(row),
        },
      };
      const s1 = new WorkspaceAttachmentStorage(
        db1 as never,
        { getAccountContextById: jest.fn().mockResolvedValue(ctx) } as never,
      );
      const st1 = await s1.forUpload('space');
      const file = {
        ...attachmentObject(st1, 'space', 'teacher', '题目.txt', Buffer.from('fixture')),
        cloudWorkspaceId: 'space',
      };
      expect(file.objectKey).toContain(
        `/${createHash('sha256').update('space').digest('hex').slice(0, 32)}/123.cn-beijing.${bucket}/`,
      );
      await expect(s1.forFile(file)).resolves.toMatchObject({ bucket, region: 'cn-beijing' });
      await expect(
        s1.forFile({ ...file, objectKey: file.objectKey.replace(`${bucket}/`, `${bucket}.1735689600000/`) }),
      ).resolves.toMatchObject({ bucket, region: 'cn-beijing' });
      await expect(s1.forFile({ ...file, cloudWorkspaceId: 'other' })).rejects.toThrow();
      expect(db1.cloudAccountContext.findFirst).toHaveBeenCalledTimes(2);

      clear();
      process.env.TEACHING_ATTACHMENT_STORAGE = 'local';
      const db2 = { cloudAccountContext: { findMany: jest.fn(), findFirst: jest.fn() } };
      const s2 = new WorkspaceAttachmentStorage(db2 as never, { getAccountContextById: jest.fn() } as never);
      for (const ws of ['openstack-ws', 'tencent-ws', 'aliyun-no-oss-ws']) {
        const st = await s2.forUpload(ws);
        expect(st).toEqual({ mode: 'local', environment: 'production', root: DEFAULT_LOCAL_ATTACHMENT_ROOT });
        const att = {
          ...attachmentObject(st, ws, 'teacher', 'lab.txt', Buffer.from('data')),
          cloudWorkspaceId: ws,
        };
        const wp = {
          ...attachmentObject(st, ws, 'teacher', 'wp.md', Buffer.from('# WP'), 'teacher-wp'),
          cloudWorkspaceId: ws,
        };
        await expect(s2.forFile(att)).resolves.toEqual(st);
        await expect(s2.forFile(wp)).resolves.toEqual(st);
        await expect(s2.forFile({ ...att, cloudWorkspaceId: 'foreign-ws' })).rejects.toThrow(
          '教学附件不属于当前教学空间',
        );
      }
      await expect(
        s2.forFile({
          cloudWorkspaceId: 'openstack-ws',
          objectKey: '../etc/passwd',
          size: 1,
          sha256: 'a'.repeat(64),
        }),
      ).rejects.toThrow();
      expect(db2.cloudAccountContext.findMany).not.toHaveBeenCalled();

      clear();
      Object.assign(process.env, {
        TEACHING_ATTACHMENT_STORAGE: 'oss',
        TEACHING_ATTACHMENT_ENVIRONMENT: 'production',
        TEACHING_ATTACHMENT_OSS_BUCKET: bucket,
        TEACHING_ATTACHMENT_OSS_REGION: 'cn-beijing',
        TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: 'FixtureKey',
        TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: 'FixtureSecret',
      });
      const db3 = { cloudAccountContext: { findMany: jest.fn(), findFirst: jest.fn() } };
      const s3 = new WorkspaceAttachmentStorage(db3 as never, { getAccountContextById: jest.fn() } as never);
      const st3 = await s3.forUpload('ws-oss');
      const f3 = {
        ...attachmentObject(st3, 'ws-oss', 'teacher', 'guide.txt', Buffer.from('ok')),
        cloudWorkspaceId: 'ws-oss',
      };
      await expect(s3.forFile(f3)).resolves.toMatchObject({ bucket, region: 'cn-beijing' });
      await expect(s3.forFile({ ...f3, cloudWorkspaceId: 'ws-other' })).rejects.toThrow(
        '教学附件不属于当前教学空间',
      );
      expect(db3.cloudAccountContext.findMany).not.toHaveBeenCalled();
    } finally {
      clear();
      Object.assign(process.env, prev);
    }
  });
});

describe('McpManagementService', () => {
  type StoredMcp = {
    id: string;
    enabled: boolean;
    agentPrompt: string | null;
    disabledTools: string[];
    updatedByUserId: string | null;
    createdAt: Date;
    updatedAt: Date;
  };
  let restoreEnv: () => void;
  beforeEach(() => {
    restoreEnv = saveEnv('PLATFORM_RBAC_MODE', 'PLATFORM_AUTH_MODE', 'MCP_PUBLIC_URL');
    Object.assign(process.env, {
      PLATFORM_RBAC_MODE: 'enforce',
      PLATFORM_AUTH_MODE: 'keycloak',
      MCP_PUBLIC_URL: 'https://range.example.com/mcp',
    });
  });
  afterEach(() => {
    restoreEnv();
  });

  function createHarness() {
    let row: StoredMcp | null = null;
    const audits: Array<Record<string, unknown>> = [];
    const users = new Map(
      [
        ['admin-1', 'admin'],
        ['teacher-1', 'teacher1'],
        ['author-1', 'author1'],
        ['learner-1', 'learner1'],
        ['mcp-mgr-1', 'mcpmgr'],
      ].map(([id, u]) => [id, { id, displayName: u, loginUsername: u, username: u }]),
    );
    const tx = {
      mcpRuntimeConfig: {
        findUnique: jest.fn(async () => row),
        upsert: jest.fn(
          async ({ create, update }: { create: Partial<StoredMcp>; update: Partial<StoredMcp> }) => {
            const now = new Date('2026-12-15T06:00:00.000Z');
            row = !row
              ? {
                  id: 'default',
                  enabled: create.enabled ?? true,
                  agentPrompt: create.agentPrompt ?? null,
                  disabledTools: create.disabledTools ?? [],
                  updatedByUserId: create.updatedByUserId ?? null,
                  createdAt: now,
                  updatedAt: now,
                }
              : {
                  ...row,
                  enabled: update.enabled ?? row.enabled,
                  agentPrompt: update.agentPrompt !== undefined ? update.agentPrompt : row.agentPrompt,
                  disabledTools: update.disabledTools ?? row.disabledTools,
                  updatedByUserId: update.updatedByUserId ?? row.updatedByUserId,
                  updatedAt: now,
                };
            return row;
          },
        ),
      },
      platformAuditEvent: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          audits.push(data);
          return { id: `audit-${audits.length}`, ...data };
        }),
      },
      platformUser: {
        findUnique: jest.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
      },
    };
    const prisma = {
      ...tx,
      $transaction: jest.fn(async (cb: (c: typeof tx) => Promise<unknown>) => cb(tx)),
    } as unknown as PrismaService;
    const summaries = new Map<string, { isAdmin: boolean; summary: Record<string, unknown> }>();
    const addPreset = (uid: string, key: PresetRoleKey, scopeType: 'platform' | 'workspace') => {
      const role = PRESET_ROLES[key];
      summaries.set(uid, {
        isAdmin: key === 'platform_admin',
        summary: {
          rbacMode: 'enforce',
          roles: [{ id: `role-${key}`, name: role.name }],
          permissions: scopeType === 'platform' ? [...role.permissions] : [],
          permissionGrants: [
            {
              scopeType,
              scopeId: scopeType === 'platform' ? '' : 'ws-1',
              permissions: [...role.permissions],
            },
          ],
        },
      });
    };
    for (const [uid, k, st] of [
      ['admin-1', 'platform_admin', 'platform'],
      ['teacher-1', 'teacher', 'workspace'],
      ['author-1', 'range_author', 'workspace'],
      ['learner-1', 'learner', 'platform'],
    ] as const)
      addPreset(uid, k, st);
    const mgrPerms = ['module.workbench.access', 'platform.mcp.use', 'platform.mcp.manage'];
    summaries.set('mcp-mgr-1', {
      isAdmin: false,
      summary: {
        rbacMode: 'enforce',
        roles: [{ id: 'role-custom-mcp', name: 'MCP 管理员' }],
        permissions: mgrPerms,
        permissionGrants: [{ scopeType: 'platform', scopeId: '', permissions: mgrPerms }],
      },
    });
    const access = {
      summarize: jest.fn(
        async (uid: string) =>
          summaries.get(uid)?.summary ?? {
            rbacMode: 'enforce',
            roles: [],
            permissions: [],
            permissionGrants: [],
          },
      ),
      platformAdmin: jest.fn(async (a: { id: string }) => summaries.get(a.id)?.isAdmin === true),
    } as unknown as PlatformAccessService;
    const probe = jest.fn(async (): Promise<McpServiceHealthStatus> => ({
      reachable: true,
      ok: true,
      mcpEnabled: row ? row.enabled : true,
      checkedAt: '2026-12-15T06:00:00.000Z',
      error: null,
    }));
    const req = (uid: string, role: 'admin' | 'user', isPlatformManager = false) =>
      ({
        headers: { 'x-request-id': `req-${uid}` },
        adminUser: { id: uid, username: uid, role, isPlatformManager, cloudWorkspaceId: 'ws-1' },
        authContext: {
          user: { id: uid, username: uid, role, isPlatformManager, cloudWorkspaceId: 'ws-1' },
          source: 'web',
          oauthClientId: 'cyber-range',
        },
      }) as unknown as AuthenticatedPlatformRequest;
    return { service: new McpManagementService(prisma, access), audits, probe, req };
  }

  it('filters catalog by role permissions, enforces guards/validation, and persists toggles, presets, prompts & audit logs', async () => {
    const { service, audits, probe, req } = createHarness();
    const adminReq = req('admin-1', 'admin', true);
    const adminCfg = await service.getConfig(adminReq, probe);
    expect(adminCfg).toMatchObject({
      enabled: true,
      canManage: true,
      mcpPublicUrl: 'https://range.example.com/mcp',
      serviceStatus: { reachable: true, ok: true, mcpEnabled: true },
    });
    expect(adminCfg.renderedAgentPrompt).toContain('https://range.example.com/mcp');
    expect(adminCfg.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['billing_summary_get', 'range_template_list', 'teaching_class_list']),
    );
    expect(adminCfg.tools.some((t) => t.name === 'admin_user_list')).toBe(false);

    const teacherCfg = await service.getConfig(req('teacher-1', 'user'), probe);
    expect([
      teacherCfg.canManage,
      teacherCfg.tools.length,
      teacherCfg.tools.every((t) => t.group === 'teaching'),
    ]).toEqual([false, 6, true]);
    const authorCfg = await service.getConfig(req('author-1', 'user'), probe);
    expect(authorCfg.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'range_template_list',
        'platform_image_list',
        'single_instance_list',
        'range_instance_list',
      ]),
    );
    for (const hidden of ['billing_summary_get', 'cloud_account_bind', 'teaching_class_list'])
      expect(authorCfg.tools.some((t) => t.name === hidden)).toBe(false);

    await expect(service.getConfig(req('learner-1', 'user'), probe)).rejects.toThrow(ForbiddenException);
    for (const [uid, body] of [
      ['teacher-1', { enabled: false }],
      ['author-1', { toolToggle: { name: 'range_template_list', enabled: false } }],
      ['learner-1', { agentPrompt: 'hijack' }],
    ] as const) {
      await expect(service.updateConfig(req(uid, 'user'), body as never, probe)).rejects.toThrow(
        ForbiddenException,
      );
    }
    for (const bad of [
      { disabledTools: ['nonexistent_tool'] },
      { toolToggle: { name: 'nonexistent_tool', enabled: false } },
      { groupToggle: { group: 'invalid_group', enabled: false } },
      { agentPrompt: 'a'.repeat(2001) },
    ]) {
      await expect(service.updateConfig(adminReq, bad as never, probe)).rejects.toThrow(BadRequestException);
    }

    expect((await service.updateConfig(adminReq, { enabled: false }, probe)).enabled).toBe(false);
    expect(audits[0]).toMatchObject({
      action: 'mcp_server_toggle',
      targetType: 'mcp_runtime_config',
      actorUserId: 'admin-1',
    });
    expect(
      (
        await service.updateConfig(
          adminReq,
          { enabled: true, toolToggle: { name: 'teaching_class_list', enabled: false } },
          probe,
        )
      ).disabledTools,
    ).toContain('teaching_class_list');
    expect((await service.getConfig(req('teacher-1', 'user'), probe)).tools).toHaveLength(5);

    const readOnly = await service.updateConfig(adminReq, { presetAction: 'read_only_only' }, probe);
    expect(readOnly.tools.filter((t) => t.enabled).every((t) => t.operationType === 'read')).toBe(true);
    expect(audits.at(-1)).toMatchObject({ action: 'mcp_tools_update' });
    expect(
      (await service.updateConfig(adminReq, { presetAction: 'enable_all' }, probe)).disabledTools,
    ).toEqual([]);

    const custom = await service.updateConfig(
      adminReq,
      { agentPrompt: '请连接 {{mcpUrl}}，仅执行只读核查。' },
      probe,
    );
    expect([custom.customAgentPrompt, custom.renderedAgentPrompt]).toEqual([
      '请连接 {{mcpUrl}}，仅执行只读核查。',
      '请连接 https://range.example.com/mcp，仅执行只读核查。',
    ]);
    expect(audits.at(-1)).toMatchObject({ action: 'mcp_agent_prompt_update' });
    const reset = await service.updateConfig(adminReq, { resetAgentPrompt: true }, probe);
    expect([reset.customAgentPrompt, reset.agentPrompt === reset.defaultAgentPrompt]).toEqual([null, true]);

    const mgr = await service.updateConfig(
      req('mcp-mgr-1', 'user'),
      { groupToggle: { group: 'billing_patrol', enabled: false } },
      probe,
    );
    expect(
      mgr.canManage && mgr.tools.filter((t) => t.group === 'billing_patrol').every((t) => !t.enabled),
    ).toBe(true);
  });
});
