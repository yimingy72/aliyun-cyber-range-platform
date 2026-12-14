import { ForbiddenException, HttpException } from '@nestjs/common';
import type { Response } from 'express';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import type { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import type { AuthenticatedPlatformRequest } from '../src/auth/request-auth-context';
import { internallyAuthorizedRoute } from '../src/authorization/api-permissions';
import { ContainerExecTerminalService } from '../src/container-runtime/container-exec-terminal.service';
import type {
  ContainerHostPoolPersistenceService,
  PersistedContainerHostLease,
} from '../src/container-runtime/container-host-pool-persistence.service';
import type { ContainerHostPoolService } from '../src/container-runtime/container-host-pool.service';
import {
  CONTAINER_PROXY_COOKIE_NAME,
  ContainerProxyAuthService,
} from '../src/container-runtime/container-proxy-auth.service';
import type { PrismaService } from '../src/database/prisma.service';
import { LearnerInstanceAccessController } from '../src/teaching/learner-instances.controller';
import type { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';

function makeRequest(userId: string, workspaceId: string | null = 'ws-os-1', headerWorkspace?: string): AuthenticatedPlatformRequest {
  return {
    adminUser: {
      id: userId,
      username: `learner-${userId}`,
      role: 'user',
      cloudWorkspaceId: workspaceId,
      isPlatformManager: false,
      selectedCloudWorkspaceId: workspaceId,
    },
    authContext: {
      user: {
        id: userId,
        username: `learner-${userId}`,
        role: 'user',
        cloudWorkspaceId: workspaceId,
        isPlatformManager: false,
        selectedCloudWorkspaceId: workspaceId,
      },
      source: 'web',
      oauthClientId: 'cyber-range',
    },
    headers: headerWorkspace ? { 'x-cloud-workspace-id': headerWorkspace } : {},
  } as unknown as AuthenticatedPlatformRequest;
}

function makeOpenStackInstanceRow(overrides: Record<string, unknown> = {}) {
  const future = new Date(Date.now() + 3600_000);
  const past = new Date(Date.now() - 60_000);
  return {
    id: 'inst-os-1',
    name: 'os-single-vm',
    status: 'running',
    cloudWorkspaceId: 'ws-os-1',
    cloudProvider: 'openstack',
    ownerUserId: 'learner-1',
    creatorUserId: 'learner-1',
    rebuildOrigin: null,
    teachingPaperItemId: 'paper-item-1',
    instanceMode: 'single',
    singleInstanceConfig: {
      hostKey: 'vm1',
      cloudAccountContextId: 'ctx-os-1',
      cloudAccountUid: 'openstack:proj-1',
      regionId: 'RegionOne',
    },
    singleInstanceBatchId: null,
    accessEntry: { hostRole: 'vm1', publicIp: '10.37.129.120' },
    resourceSummary: {
      mode: 'opentofu',
      hostIds: { vm1: 'nova-srv-1' },
      executionContext: {
        cloudAccountContextId: 'ctx-os-1',
        cloudAccountUid: 'openstack:proj-1',
        regionId: 'RegionOne',
      },
    },
    powerControl: null,
    updatedAt: new Date('2026-12-14T10:00:00.000Z'),
    expiresAt: future,
    teachingAttemptId: 'attempt-1',
    teachingAttempt: {
      number: 1,
      id: 'attempt-1',
      userId: 'learner-1',
      state: 'in_progress',
      startedAt: past,
      deadline: future,
      paperSnapshot: { paperVersionId: 'pv-1' },
      participant: {
        username: 'learner-1',
        revokedAt: null,
        task: {
          id: 'task-1',
          kind: 'practice',
          title: 'OpenStack Lab',
          className: 'Class A',
          classId: 'class-1',
          publishedAt: past,
          opensAt: past,
          closesAt: future,
          paperVersionId: 'pv-1',
          class: {
            expiresAt: future,
            deletedAt: null,
            cloudWorkspaceId: 'ws-os-1',
            cloudWorkspace: { provider: 'openstack', accountUid: 'openstack:proj-1' },
          },
        },
      },
    },
    teachingPaperItem: {
      id: 'paper-item-1',
      paperVersionId: 'pv-1',
      questionVersion: { title: 'Practical Q1', type: 'practical' },
    },
    lastJob: null,
    ...overrides,
  };
}

function makeContainerLease(overrides: Partial<PersistedContainerHostLease> = {}): PersistedContainerHostLease {
  return {
    id: 'lease-1',
    cloudWorkspaceId: 'ws-os-1',
    hostPoolNodeId: 'pool-node-1',
    hostKey: 'chost-1',
    leaseKind: 'single_isolated',
    instanceId: 'inst-ctr-1',
    ownerUserId: 'learner-1',
    status: 'active',
    reservedPortIds: [],
    deploymentDetails: {
      containerId: 'docker-ctr-abc123',
      nodeKey: 'web-ctr',
    },
    externalAccess: {
      mode: 'http_proxy',
      upstreamUrl: 'http://10.37.129.110:18080',
    },
    billingStartAt: new Date(),
    billingEndAt: null,
    releasedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('Learner OpenStack VNC & Container Access Routes', () => {
  const execTerminal = new ContainerExecTerminalService(
    { tokenSecret: 'test-learner-exec-secret-0123456789abcdef' },
    {} as never,
  );
  const proxyAuth = new ContainerProxyAuthService('test-learner-proxy-secret-0123456789abcdef');

  function buildHarness(options: {
    row?: Record<string, unknown> | null;
    lease?: PersistedContainerHostLease | null;
    visibleNodes?: Array<{ key: string; ports: number[] }>;
    vncUrl?: string;
  }) {
    const openVerifiedClassVnc = jest.fn().mockResolvedValue(options.vncUrl ?? 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok1');
    const runNodeAction = jest.fn().mockResolvedValue({
      status: 'accepted',
      action: 'open-vnc',
      vncUrl: options.vncUrl ?? 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok2',
      webTerminalUrl: options.vncUrl ?? 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok2',
    });

    const db = {
      rangeInstance: {
        findUnique: jest.fn().mockResolvedValue(options.row ?? null),
      },
      theoryAssessmentAttempt: {
        findUnique: jest.fn().mockResolvedValue(
          options.visibleNodes
            ? {
                paperSnapshot: {
                  questions: [{ id: 'paper-item-1', visibleNodes: options.visibleNodes }],
                },
                participant: null,
              }
            : null,
        ),
      },
    } as unknown as PrismaService;

    const persistence = {
      findActiveLeaseByInstanceId: jest.fn().mockResolvedValue(options.lease ?? null),
      findActiveLeaseByInstanceIdAnyWorkspace: jest.fn().mockResolvedValue(options.lease ?? null),
      listLeases: jest.fn().mockResolvedValue(options.lease ? [options.lease] : []),
    } as unknown as ContainerHostPoolPersistenceService;

    const pool = {
      getSingleDeployment: jest.fn().mockReturnValue(undefined),
      listRangeDeployments: jest.fn().mockReturnValue([]),
    } as unknown as ContainerHostPoolService;

    const nodeActions = {
      openVerifiedClassVnc,
      run: runNodeAction,
    } as unknown as RangeInstanceNodeActionsService;

    const service = new TeachingInstancesService(
      db,
      {} as TeachingClassService,
      nodeActions,
      undefined,
      pool,
      persistence,
      execTerminal,
      proxyAuth,
    );
    const controller = new LearnerInstanceAccessController(service);
    return { controller, service, openVerifiedClassVnc, runNodeAction, db, persistence };
  }

  it('allows owner to open single OpenStack VM noVNC and blocks non-owner with 403', async () => {
    const { controller, openVerifiedClassVnc } = buildHarness({
      row: makeOpenStackInstanceRow(),
    });

    const own = await controller.openSingleVnc(makeRequest('learner-1'), 'inst-os-1');
    expect(own).toEqual({
      status: 'accepted',
      action: 'open-vnc',
      vncUrl: 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok1',
      webTerminalUrl: 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok1',
    });
    expect(openVerifiedClassVnc).toHaveBeenCalledTimes(1);

    await expect(controller.openSingleVnc(makeRequest('learner-2'), 'inst-os-1')).rejects.toMatchObject({
      status: 403,
    });
    expect(openVerifiedClassVnc).toHaveBeenCalledTimes(1);
  });

  it('allows owner to open visible range node VNC, blocks hidden node and non-owner with 403', async () => {
    const rangeRow = makeOpenStackInstanceRow({
      id: 'range-os-1',
      instanceMode: 'range',
      resourceSummary: {
        mode: 'opentofu',
        hostIds: { vm_pub: 'nova-pub', vm_hidden: 'nova-hidden' },
        executionContext: {
          cloudAccountContextId: 'ctx-os-1',
          cloudAccountUid: 'openstack:proj-1',
          regionId: 'RegionOne',
        },
      },
    });
    const { controller, openVerifiedClassVnc } = buildHarness({
      row: rangeRow,
      visibleNodes: [{ key: 'vm_pub', ports: [22] }],
    });

    const own = await controller.openNodeVnc(makeRequest('learner-1'), 'range-os-1', 'vm_pub');
    expect(own.vncUrl).toContain('/vnc-proxy/');
    expect(openVerifiedClassVnc).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'range-os-1', nodeId: 'vm_pub', hostId: 'nova-pub' }),
    );

    await expect(controller.openNodeVnc(makeRequest('learner-1'), 'range-os-1', 'vm_hidden')).rejects.toMatchObject({
      status: 403,
    });
    await expect(controller.openNodeVnc(makeRequest('learner-other'), 'range-os-1', 'vm_pub')).rejects.toMatchObject({
      status: 403,
    });
  });

  it('issues HttpOnly container proxy-session cookie for owner and rejects non-owner with 403', async () => {
    const { controller } = buildHarness({
      row: null,
      lease: makeContainerLease(),
    });

    const setHeader = jest.fn();
    const res = { setHeader } as unknown as Response;

    const result = await controller.issueContainerProxySession(makeRequest('learner-1'), 'inst-ctr-1', 'https', res);
    expect(result.ok).toBe(true);
    expect(result.proxyPath).toBe('/container-proxy/inst-ctr-1/');
    expect(setHeader).toHaveBeenCalledWith(
      'Set-Cookie',
      expect.stringContaining(`${CONTAINER_PROXY_COOKIE_NAME}=`),
    );
    const cookieHeader = setHeader.mock.calls[0][1] as string;
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('Path=/container-proxy/inst-ctr-1');
    expect(cookieHeader).toContain('Secure');

    const otherSetHeader = jest.fn();
    await expect(
      controller.issueContainerProxySession(
        makeRequest('learner-2'),
        'inst-ctr-1',
        'https',
        { setHeader: otherSetHeader } as unknown as Response,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(otherSetHeader).not.toHaveBeenCalled();
  });

  it('issues cexec-token WebSocket exec token for owner and rejects non-owner with 403', async () => {
    const { controller } = buildHarness({
      row: null,
      lease: makeContainerLease(),
    });

    const result = await controller.issueContainerExecToken(makeRequest('learner-1'), 'inst-ctr-1', {});
    expect(result.wsPath).toBe('/ws/openstack/containers/inst-ctr-1/exec');
    expect(typeof result.token).toBe('string');
    const decoded = execTerminal.inspectTokenUnconsumed(result.token);
    expect(decoded).toMatchObject({
      userId: 'learner-1',
      workspaceId: 'ws-os-1',
      instanceId: 'inst-ctr-1',
      hostKey: 'chost-1',
      containerId: 'docker-ctr-abc123',
    });

    await expect(
      controller.issueContainerExecToken(makeRequest('learner-2'), 'inst-ctr-1', {}),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects non-running instances with 409 and cross-workspace headers with 403', async () => {
    const { controller: stoppedCtrl } = buildHarness({
      row: makeOpenStackInstanceRow({ status: 'creating' }),
    });
    await expect(stoppedCtrl.openSingleVnc(makeRequest('learner-1'), 'inst-os-1')).rejects.toMatchObject({
      status: 409,
    });

    const { controller: wsCtrl } = buildHarness({
      row: makeOpenStackInstanceRow(),
    });
    await expect(
      wsCtrl.openSingleVnc(makeRequest('learner-1', 'ws-os-1', 'ws-other'), 'inst-os-1'),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('marks all 4 learner OpenStack endpoints as internally authorized in api-permissions and AdminAuthGuard', () => {
    const paths = [
      '/learner/instances/inst-1/open-vnc',
      '/learner/instances/inst-1/nodes/node-a/open-vnc',
      '/learner/instances/inst-1/containers/proxy-session',
      '/learner/instances/inst-1/containers/exec-token',
    ];
    const guard = new AdminAuthGuard() as unknown as {
      skipsCloudWorkspace(path: string): boolean;
      isAuthenticatedUserRoute(path: string, method: string): boolean;
    };
    for (const p of paths) {
      expect(internallyAuthorizedRoute('POST', p)).toBe(true);
      expect(internallyAuthorizedRoute('GET', p)).toBe(false);
      expect(guard.skipsCloudWorkspace(p)).toBe(true);
      expect(guard.isAuthenticatedUserRoute(p, 'POST')).toBe(true);
    }
  });

  it('enriches OpenStack single instances in getLearnerView while preserving Aliyun response shape', async () => {
    const openStackRow = makeOpenStackInstanceRow({ id: 'inst-os-vm', cloudProvider: 'openstack' });
    const aliyunRow = makeOpenStackInstanceRow({ id: 'inst-ali-vm', cloudProvider: 'alibaba_cloud' });
    const openStackCtrRow = makeOpenStackInstanceRow({ id: 'inst-os-ctr', cloudProvider: 'openstack' });
    const ctrLease = makeContainerLease({ instanceId: 'inst-os-ctr' });

    const tx = {
      rangeInstance: {
        findMany: jest.fn().mockResolvedValueOnce([openStackRow, aliyunRow, openStackCtrRow]).mockResolvedValueOnce([]),
      },
      provisionJob: { findMany: jest.fn().mockResolvedValue([]) },
      idempotentOperation: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const db = {
      $transaction: jest.fn((cb: (txClient: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const persistence = {
      listLeases: jest.fn().mockResolvedValue([ctrLease]),
    } as unknown as ContainerHostPoolPersistenceService;

    const service = new TeachingInstancesService(
      db,
      {} as TeachingClassService,
      {} as RangeInstanceNodeActionsService,
      undefined,
      undefined,
      persistence,
      execTerminal,
      proxyAuth,
    );

    // Stub learner eligibility/availability helpers by mocking internal list helpers on service
    const svcAny = service as unknown as Record<string, jest.Mock>;
    svcAny.powerList = jest.fn().mockResolvedValue(new Map());
    svcAny.rebootList = jest.fn().mockResolvedValue(new Map());

    const scopeMod = await import('../src/teaching/learner-instance-scope');
    const envMod = await import('../src/teaching/learner-environment-state');
    const resolveSpy = jest.spyOn(scopeMod, 'resolveLearnerInstanceTarget').mockResolvedValue({
      userId: 'learner-1',
      workspaceId: 'ws-os-1',
      target: { attemptId: 'attempt-1', paperItemId: 'paper-item-1' },
      taskId: 'task-1',
      paperVersionId: 'pv-1',
      classId: 'class-1',
      environmentLimit: 2,
      question: { id: 'paper-item-1', type: 'practical' },
      deadline: new Date(Date.now() + 3600_000),
    });
    const envSpy = jest.spyOn(envMod, 'learnerEnvironmentState').mockResolvedValue({
      ports: [80],
      nodes: [],
      configured: true,
      environment: {
        mode: 'single',
        source: 'ready',
        used: 1,
        limit: 2,
        deadline: new Date(Date.now() + 3600_000).toISOString(),
        canLaunch: false,
      },
    });

    try {
      const view = await service.getLearnerView(makeRequest('learner-1'), {
        attemptId: 'attempt-1',
        paperItemId: 'paper-item-1',
      });
      const byId = new Map(view.items.map((item) => [item.id, item as Record<string, unknown>]));

      expect(byId.get('inst-os-vm')).toMatchObject({
        kind: 'vm',
        canOpenVnc: true,
        canExecTerminal: false,
        httpProxyEnabled: false,
        proxyPath: null,
      });
      expect(byId.get('inst-os-ctr')).toMatchObject({
        kind: 'container',
        canOpenVnc: false,
        canExecTerminal: true,
        httpProxyEnabled: true,
        proxyPath: '/container-proxy/inst-os-ctr/',
      });
      // Aliyun item must NOT have OpenStack-only fields added
      const aliyunItem = byId.get('inst-ali-vm')!;
      expect(aliyunItem).not.toHaveProperty('kind');
      expect(aliyunItem).not.toHaveProperty('canOpenVnc');
      expect(aliyunItem).not.toHaveProperty('canExecTerminal');
      expect(aliyunItem).not.toHaveProperty('httpProxyEnabled');
      expect(aliyunItem).not.toHaveProperty('proxyPath');
    } finally {
      resolveSpy.mockRestore();
      envSpy.mockRestore();
    }
  });
});
