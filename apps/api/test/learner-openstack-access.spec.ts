import { BadRequestException, ForbiddenException } from '@nestjs/common';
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
import { LearnerRangeNodePowerService } from '../src/teaching/learner-range-node-power.service';
import type { TeachingClassService } from '../src/teaching/teaching-class.service';
import { TeachingInstancesService } from '../src/teaching/teaching-instances.service';
import {
  checkedVisibleNodes,
  frozenTeachingTemplate,
  requireTeachingTemplateSource,
  teacherTemplate,
} from '../src/teaching/teaching-template-source';
import { rangeLaunchConfiguration } from '../src/teaching/learner-environment-state';
import { makeContainerLeaseRecord as makeContainerLease } from './support/docker-harness';

const OS_EXEC_CTX = {
  cloudAccountContextId: 'ctx-os-1',
  cloudAccountUid: 'openstack:proj-1',
  regionId: 'RegionOne',
};
const expect403 = async (calls: Array<() => Promise<unknown>>) => {
  for (const call of calls) await expect(call()).rejects.toMatchObject({ status: 403 });
};

const makeRequest = (
  userId: string,
  workspaceId: string | null = 'ws-os-1',
  headerWorkspace?: string,
): AuthenticatedPlatformRequest => {
  const user = {
    id: userId,
    username: `learner-${userId}`,
    role: 'user',
    cloudWorkspaceId: workspaceId,
    isPlatformManager: false,
    selectedCloudWorkspaceId: workspaceId,
  };
  return {
    adminUser: user,
    authContext: { user, source: 'web', oauthClientId: 'cyber-range' },
    headers: headerWorkspace ? { 'x-cloud-workspace-id': headerWorkspace } : {},
  } as unknown as AuthenticatedPlatformRequest;
};

const makeOpenStackInstanceRow = (overrides: Record<string, unknown> = {}) => {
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
    singleInstanceBatchId: null,
    powerControl: null,
    lastJob: null,
    singleInstanceConfig: { hostKey: 'vm1', ...OS_EXEC_CTX },
    accessEntry: { hostRole: 'vm1', publicIp: '10.37.129.120' },
    resourceSummary: { mode: 'opentofu', hostIds: { vm1: 'nova-srv-1' }, executionContext: OS_EXEC_CTX },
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
      environmentCloseRequestedAt: null,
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
    ...overrides,
  };
};

const makePortMappingsMock = (publicHost: string, resourceId: string, mappings: unknown[]) => ({
  resolveWorkspaceAccessConfig: jest.fn().mockResolvedValue({
    provider: 'openstack',
    targetAccessMode: 'platform_port_mapping',
    publicHost,
    providerConfig: null,
    controlPlaneIps: new Set<string>(),
  }),
  listActiveMappingsForResources: jest.fn().mockResolvedValue(new Map([[resourceId, mappings]])),
});

describe('Learner OpenStack VNC & Container Access Routes', () => {
  const execTerminal = new ContainerExecTerminalService(
    { tokenSecret: 'test-learner-exec-secret-0123456789abcdef' },
    {} as never,
  );
  const proxyAuth = new ContainerProxyAuthService('test-learner-proxy-secret-0123456789abcdef');
  const noopRes = () => ({ setHeader: jest.fn() }) as unknown as Response;

  afterEach(() => jest.restoreAllMocks());

  function buildHarness(options: {
    row?: Record<string, unknown> | null;
    lease?: PersistedContainerHostLease | null;
    visibleNodes?: Array<{ key: string; ports: number[] }>;
    vncUrl?: string;
  }) {
    const openVerifiedClassVnc = jest
      .fn()
      .mockResolvedValue(options.vncUrl ?? 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok1');
    const runNodeAction = jest
      .fn()
      .mockResolvedValue({
        status: 'accepted',
        action: 'open-vnc',
        vncUrl: options.vncUrl ?? 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok2',
        webTerminalUrl: options.vncUrl ?? 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok2',
      });
    const db = {
      rangeInstance: { findUnique: jest.fn().mockResolvedValue(options.row ?? null) },
      theoryAssessmentAttempt: {
        findUnique: jest
          .fn()
          .mockResolvedValue(
            options.visibleNodes
              ? {
                  paperSnapshot: { questions: [{ id: 'paper-item-1', visibleNodes: options.visibleNodes }] },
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
      getSingleDeployment: jest.fn(),
      listRangeDeployments: jest.fn().mockReturnValue([]),
    } as unknown as ContainerHostPoolService;
    const service = new TeachingInstancesService(
      db,
      {} as TeachingClassService,
      { openVerifiedClassVnc, run: runNodeAction } as unknown as RangeInstanceNodeActionsService,
      undefined,
      pool,
      persistence,
      execTerminal,
      proxyAuth,
    );
    return {
      controller: new LearnerInstanceAccessController(service),
      service,
      openVerifiedClassVnc,
      runNodeAction,
      db,
      persistence,
    };
  }

  async function withLearnerScopeMocks<T>(
    opts: {
      mode: 'single' | 'range';
      question?: Record<string, unknown>;
      ports?: number[];
      nodes?: unknown[];
    },
    fn: () => Promise<T>,
  ) {
    const scopeMod = await import('../src/teaching/learner-instance-scope');
    const envMod = await import('../src/teaching/learner-environment-state');
    const s1 = jest.spyOn(scopeMod, 'resolveLearnerInstanceTarget').mockResolvedValue({
      userId: 'learner-1',
      workspaceId: 'ws-os-1',
      target: { attemptId: 'attempt-1', paperItemId: 'paper-item-1' },
      taskId: 'task-1',
      paperVersionId: 'pv-1',
      classId: 'class-1',
      environmentLimit: 2,
      question: { id: 'paper-item-1', type: 'practical', ...opts.question },
      deadline: new Date(Date.now() + 3600_000),
    } as never);
    const s2 = jest.spyOn(envMod, 'learnerEnvironmentState').mockResolvedValue({
      ports: opts.ports ?? [80],
      nodes: (opts.nodes ?? []) as never,
      configured: true,
      environment: {
        mode: opts.mode,
        source: 'ready',
        used: 1,
        limit: 2,
        deadline: new Date(Date.now() + 3600_000).toISOString(),
        canLaunch: false,
      },
    });
    try {
      return await fn();
    } finally {
      s1.mockRestore();
      s2.mockRestore();
    }
  }

  it('allows owner VNC, container proxy cookie, and exec-token while blocking non-owners, hidden nodes, non-running & cross-workspace requests', async () => {
    const req1 = makeRequest('learner-1');
    const single = buildHarness({ row: makeOpenStackInstanceRow() });
    expect(await single.controller.openSingleVnc(req1, 'inst-os-1')).toEqual({
      status: 'accepted',
      action: 'open-vnc',
      vncUrl: 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok1',
      webTerminalUrl: 'https://localhost:8443/vnc-proxy/vnc_auto.html?token=tok1',
    });
    await expect403([
      () => single.controller.openSingleVnc(makeRequest('learner-2'), 'inst-os-1'),
      () => single.controller.openSingleVnc(makeRequest('learner-1', 'ws-os-1', 'ws-other'), 'inst-os-1'),
    ]);
    expect(single.openVerifiedClassVnc).toHaveBeenCalledTimes(1);
    await expect(
      buildHarness({ row: makeOpenStackInstanceRow({ status: 'creating' }) }).controller.openSingleVnc(
        req1,
        'inst-os-1',
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Range node VNC visibility
    const range = buildHarness({
      row: makeOpenStackInstanceRow({
        id: 'range-os-1',
        instanceMode: 'range',
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { vm_pub: 'nova-pub', vm_hidden: 'nova-hidden' },
          executionContext: OS_EXEC_CTX,
        },
      }),
      visibleNodes: [{ key: 'vm_pub', ports: [22] }],
    });
    expect((await range.controller.openNodeVnc(req1, 'range-os-1', 'vm_pub')).vncUrl).toContain(
      '/vnc-proxy/',
    );
    expect(range.openVerifiedClassVnc).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: 'range-os-1', nodeId: 'vm_pub', hostId: 'nova-pub' }),
    );
    await expect403([
      () => range.controller.openNodeVnc(req1, 'range-os-1', 'vm_hidden'),
      () => range.controller.openNodeVnc(makeRequest('learner-other'), 'range-os-1', 'vm_pub'),
    ]);

    // Container proxy cookie + exec token
    const ctr = buildHarness({
      row: makeOpenStackInstanceRow({ id: 'inst-ctr-1' }),
      lease: makeContainerLease(),
    });
    const res = noopRes();
    expect(await ctr.controller.issueContainerProxySession(req1, 'inst-ctr-1', 'https', res)).toMatchObject({
      ok: true,
      proxyPath: '/container-proxy/inst-ctr-1/',
    });
    const cookie = (res.setHeader as jest.Mock).mock.calls[0][1] as string;
    for (const part of [
      `${CONTAINER_PROXY_COOKIE_NAME}=`,
      'HttpOnly',
      'Path=/container-proxy/inst-ctr-1',
      'Secure',
    ])
      expect(cookie).toContain(part);
    const otherRes = noopRes();
    await expect403([
      () =>
        ctr.controller.issueContainerProxySession(makeRequest('learner-2'), 'inst-ctr-1', 'https', otherRes),
    ]);
    expect(otherRes.setHeader).not.toHaveBeenCalled();

    const tok = await ctr.controller.issueContainerExecToken(req1, 'inst-ctr-1', {});
    expect(tok.wsPath).toBe('/ws/openstack/containers/inst-ctr-1/exec');
    expect(execTerminal.inspectTokenUnconsumed(tok.token)).toMatchObject({
      userId: 'learner-1',
      workspaceId: 'ws-os-1',
      instanceId: 'inst-ctr-1',
      hostKey: 'chost-1',
      containerId: 'docker-ctr-abc123',
    });
    await expect403([
      () => ctr.controller.issueContainerExecToken(makeRequest('learner-2'), 'inst-ctr-1', {}),
    ]);
  });

  it('rejects non-teaching instances, missing rows, closed attempts, null-workspace users, and hidden hybrid container nodes (P1-1 & P2-2)', async () => {
    const req1 = makeRequest('learner-1'),
      reqNull = makeRequest('learner-1', null);
    const nonTeach = { teachingAttemptId: null, teachingAttempt: null };
    const ntCtr = buildHarness({
      row: makeOpenStackInstanceRow({ id: 'inst-ctr-1', ...nonTeach }),
      lease: makeContainerLease(),
    });
    const baseRow = makeOpenStackInstanceRow({ id: 'inst-ctr-1' });
    const closed = buildHarness({
      row: {
        ...baseRow,
        teachingAttempt: { ...(baseRow.teachingAttempt as object), environmentCloseRequestedAt: new Date() },
      },
      lease: makeContainerLease(),
    });
    const valid = buildHarness({ row: baseRow, lease: makeContainerLease() });
    await expect403([
      () =>
        buildHarness({ row: makeOpenStackInstanceRow(nonTeach) }).controller.openSingleVnc(req1, 'inst-os-1'),
      () =>
        buildHarness({
          row: makeOpenStackInstanceRow({ id: 'range-nt', instanceMode: 'range', ...nonTeach }),
        }).controller.openNodeVnc(req1, 'range-nt', 'vm1'),
      () => ntCtr.controller.issueContainerProxySession(req1, 'inst-ctr-1', 'https', noopRes()),
      () => ntCtr.controller.issueContainerExecToken(req1, 'inst-ctr-1', {}),
      () =>
        buildHarness({ row: null, lease: makeContainerLease() }).controller.issueContainerExecToken(
          req1,
          'inst-ctr-1',
          {},
        ),
      () => closed.controller.openSingleVnc(req1, 'inst-ctr-1'),
      () => closed.controller.issueContainerExecToken(req1, 'inst-ctr-1', {}),
      () => valid.controller.openSingleVnc(reqNull, 'inst-ctr-1'),
      () => valid.controller.issueContainerExecToken(reqNull, 'inst-ctr-1', {}),
      () => valid.controller.issueContainerProxySession(reqNull, 'inst-ctr-1', 'https', noopRes()),
    ]);

    // Hybrid visibleNodes enforcement
    const hybrid = buildHarness({
      row: makeOpenStackInstanceRow({
        id: 'range-hybrid-1',
        instanceMode: 'range',
        resourceSummary: { mode: 'opentofu', hostIds: { vm_pub: 'nova-pub' }, executionContext: OS_EXEC_CTX },
      }),
      lease: makeContainerLease({
        instanceId: 'range-hybrid-1',
        leaseKind: 'range_exclusive',
        deploymentDetails: {
          deployments: [
            { nodeKey: 'ctr_pub', containerId: 'docker-ctr-pub', status: 'running' },
            { nodeKey: 'ctr_hidden', containerId: 'docker-ctr-hidden', status: 'running' },
          ],
        },
        externalAccess: {
          mode: 'http_proxy',
          upstreamUrl: 'http://10.240.0.10:30080',
          nodeKey: 'ctr_hidden',
        } as never,
      }),
      visibleNodes: [
        { key: 'vm_pub', ports: [22] },
        { key: 'ctr_pub', ports: [80] },
      ],
    });
    expect(
      (await hybrid.controller.issueContainerExecToken(req1, 'range-hybrid-1', { nodeKey: 'ctr_pub' }))
        .wsPath,
    ).toBe('/ws/openstack/containers/range-hybrid-1/exec');
    await expect403([
      () => hybrid.controller.issueContainerExecToken(req1, 'range-hybrid-1', { nodeKey: 'ctr_hidden' }),
      () => hybrid.controller.issueContainerProxySession(req1, 'range-hybrid-1', 'https', noopRes()),
    ]);
  });

  it('includes kind=container nodes in teaching-template-source and hybrid getLearnerView (P2-2)', async () => {
    const imgRef = { platformImageAssetId: 'asset-vm-1', imageId: 'glance-img-1' };
    const ctrNode = { key: 'ctr_web', name: 'Web Container', image: '10.37.129.2:5050/lab/alpine-web:v1' };
    const version = {
      id: 'ver-hybrid-1',
      templateId: 'tpl-hybrid-1',
      cloudWorkspaceId: 'ws-os-1',
      version: '1.0.0',
      status: 'published',
      publishedAt: new Date('2026-12-14T00:00:00.000Z'),
      modulePathOrRef: 'infra/opentofu/modules/openstack',
      topologyGraph: {
        nodes: [
          { id: 'r1', kind: 'router', label: 'Router' },
          { id: 'sw1', kind: 'switch', label: 'Subnet' },
          {
            id: 'vm_pub',
            kind: 'ecs',
            label: 'Target VM',
            ...imgRef,
            imageStrategy: { mode: 'fixed', imageId: 'glance-img-1' },
          },
          { id: 'ctr_web', kind: 'container', label: 'Web Container', image: ctrNode.image },
        ],
      },
      topologySpec: { hosts: [{ key: 'vm_pub', name: 'Target VM' }], containers: [ctrNode] },
      scenarioTemplateSpec: {
        metadata: { cloudProvider: 'openstack' },
        topology: { defaultRegion: 'RegionOne', defaultZoneId: 'nova' },
        hosts: [{ key: 'vm_pub', ...imgRef, imagePolicyRef: 'pol-vm' }],
        containers: [ctrNode],
        runtimePreferences: { imagePolicies: [{ key: 'pol-vm', mode: 'fixed', ...imgRef }] },
      },
      compiledProvisionSpec: {
        identity: { cloudProvider: 'openstack' },
        hosts: [{ key: 'vm_pub', ...imgRef, imagePolicyKey: 'pol-vm' }],
        containers: [ctrNode],
        runtimeSelections: { imagePolicies: { 'pol-vm': { mode: 'fixed', ...imgRef } } },
      },
      compiledSpec: {
        resources: [
          {
            id: 'vm_pub',
            type: 'host',
            config: { ...imgRef, imageStrategy: { mode: 'fixed', imageId: 'glance-img-1' } },
          },
        ],
      },
      variableSchema: {},
      outputSchema: {},
      defaultNetworkPolicy: {},
    };
    const imgMod = await import('../src/teaching/teaching-image-source');
    jest.spyOn(imgMod, 'requireTeachingImageSource').mockResolvedValue({
      assetId: 'asset-vm-1',
      name: 'Ubuntu 24.04',
      sourceSnapshotId: 'snap-1',
      cloudWorkspaceId: 'ws-os-1',
      provider: 'openstack',
      cloudAccountUid: 'openstack:proj-1',
      cloudAccountContextId: 'ctx-os-1',
      regionId: 'RegionOne',
      zoneId: 'nova',
      imageId: 'glance-img-1',
      sourceScope: 'public',
    });

    const source = await requireTeachingTemplateSource(
      {
        $queryRaw: jest
          .fn()
          .mockResolvedValue([{ id: 'tpl-hybrid-1', name: 'Hybrid Lab', provider: 'openstack' }]),
        rangeTemplateVersion: { findFirstOrThrow: jest.fn().mockResolvedValue(version) },
      } as never,
      'ws-os-1',
      'ver-hybrid-1',
    );
    expect(source.nodes).toHaveLength(2);
    expect(source.nodes[1]).toEqual({
      key: 'ctr_web',
      name: 'Web Container',
      kind: 'container',
      containerImage: ctrNode.image,
    });
    expect(frozenTeachingTemplate(source)).toEqual(source);
    expect(teacherTemplate(source).nodes).toEqual([
      { key: 'vm_pub', name: 'Target VM' },
      { key: 'ctr_web', name: 'Web Container', kind: 'container' },
    ]);
    const visible = checkedVisibleNodes(
      [
        { key: 'vm_pub', ports: [22] },
        { key: 'ctr_web', ports: [80] },
      ],
      source,
    );
    const launchCfg = rangeLaunchConfiguration({
      userId: 'learner-1',
      workspaceId: 'ws-os-1',
      target: { attemptId: 'attempt-1', paperItemId: 'paper-item-1' },
      taskId: 'task-1',
      paperVersionId: 'pv-1',
      classId: 'class-1',
      environmentLimit: 2,
      deadline: new Date(Date.now() + 3600_000),
      question: { id: 'paper-item-1', type: 'practical', templateSource: source, visibleNodes: visible },
    } as never);
    expect(launchCfg?.nodes).toEqual([
      { key: 'vm_pub', name: 'Target VM', ports: [22] },
      { key: 'ctr_web', name: 'Web Container', kind: 'container', ports: [80] },
    ]);

    const readTeachingRangeNodes = jest
      .fn()
      .mockResolvedValue({ facts: new Map([['vm_pub', { state: 'running', ip: '10.37.129.120' }]]) });
    const txView = {
      rangeInstance: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            makeOpenStackInstanceRow({
              id: 'range-hybrid-view-1',
              instanceMode: 'range',
              resourceSummary: {
                mode: 'opentofu',
                hostIds: { vm_pub: 'nova-vm-1' },
                executionContext: {
                  cloudAccountContextId: 'ctx-os-1',
                  cloudAccountUid: 'openstack:proj-1',
                  regionId: 'RegionOne',
                  zoneId: 'nova',
                },
              },
            }),
          ]),
        count: jest.fn().mockResolvedValue(1),
      },
      provisionJob: { findMany: jest.fn().mockResolvedValue([]) },
      idempotentOperation: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new TeachingInstancesService(
      {
        $transaction: jest.fn((cb: any) => cb(txView)),
        rangeInstance: {
          findUnique: jest.fn().mockResolvedValue({ runtimeTopologyGraph: version.topologyGraph }),
        },
      } as never,
      {} as TeachingClassService,
      { readTeachingRangeNodes } as never,
      undefined,
      undefined,
      {
        listLeases: jest
          .fn()
          .mockResolvedValue([
            makeContainerLease({
              instanceId: 'range-hybrid-view-1',
              leaseKind: 'range_exclusive',
              deploymentDetails: {
                deployments: [{ nodeKey: 'ctr_web', containerId: 'docker-ctr-web', status: 'running' }],
              },
              externalAccess: { mode: 'http_proxy', upstreamUrl: 'http://10.37.129.155:30080' },
            }),
          ]),
      } as never,
      execTerminal,
      proxyAuth,
    );
    await withLearnerScopeMocks(
      {
        mode: 'range',
        ports: [],
        nodes: launchCfg!.nodes,
        question: { templateSource: source, visibleNodes: visible },
      },
      async () => {
        const view = await service.getLearnerView(makeRequest('learner-1'), {
          attemptId: 'attempt-1',
          paperItemId: 'paper-item-1',
        });
        expect(readTeachingRangeNodes).toHaveBeenCalledWith(expect.anything(), ['vm_pub']);
        const nodes = (view.items[0] as { nodes: Array<Record<string, unknown>> }).nodes;
        expect(nodes[0]).toMatchObject({
          id: 'vm_pub',
          kind: 'vm',
          canOpenVnc: true,
          canExecTerminal: false,
          httpProxyEnabled: false,
        });
        expect(nodes[1]).toMatchObject({
          id: 'ctr_web',
          kind: 'container',
          state: 'running',
          canOpenVnc: false,
          canExecTerminal: true,
          httpProxyEnabled: true,
          proxyPath: '/container-proxy/range-hybrid-view-1/',
        });
      },
    );
  });

  it('marks all 4 learner OpenStack endpoints internally authorized & enriches getLearnerView + platform_port_mapping', async () => {
    const guard = new AdminAuthGuard() as unknown as {
      skipsCloudWorkspace(p: string): boolean;
      isAuthenticatedUserRoute(p: string, m: string): boolean;
    };
    for (const p of [
      '/learner/instances/inst-1/open-vnc',
      '/learner/instances/inst-1/nodes/node-a/open-vnc',
      '/learner/instances/inst-1/containers/proxy-session',
      '/learner/instances/inst-1/containers/exec-token',
    ]) {
      expect(internallyAuthorizedRoute('POST', p)).toBe(true);
      expect(internallyAuthorizedRoute('GET', p)).toBe(false);
      expect(guard.skipsCloudWorkspace(p)).toBe(true);
      expect(guard.isAuthenticatedUserRoute(p, 'POST')).toBe(true);
    }

    // Single instances enrichment (OpenStack VM/Container vs Aliyun)
    const rows = [
      makeOpenStackInstanceRow({ id: 'inst-os-vm' }),
      makeOpenStackInstanceRow({ id: 'inst-ali-vm', cloudProvider: 'alibaba_cloud' }),
      makeOpenStackInstanceRow({ id: 'inst-os-ctr' }),
    ];
    const makeListSvc = (
      listRows: unknown[],
      leases: PersistedContainerHostLease[],
      portMappings?: unknown,
    ) => {
      const tx = {
        rangeInstance: { findMany: jest.fn().mockResolvedValueOnce(listRows).mockResolvedValueOnce([]) },
        provisionJob: { findMany: jest.fn().mockResolvedValue([]) },
        idempotentOperation: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const svc = new TeachingInstancesService(
        { $transaction: jest.fn((cb: any) => cb(tx)) } as never,
        {} as TeachingClassService,
        {} as RangeInstanceNodeActionsService,
        undefined,
        undefined,
        { listLeases: jest.fn().mockResolvedValue(leases) } as never,
        execTerminal,
        proxyAuth,
        undefined,
        portMappings as never,
      );
      (svc as any).powerList = jest.fn().mockResolvedValue(new Map());
      (svc as any).rebootList = jest.fn().mockResolvedValue(new Map());
      return svc;
    };

    await withLearnerScopeMocks({ mode: 'single', ports: [22, 80] }, async () => {
      const view = await makeListSvc(rows, [
        makeContainerLease({ instanceId: 'inst-os-ctr' }),
      ]).getLearnerView(makeRequest('learner-1'), { attemptId: 'attempt-1', paperItemId: 'paper-item-1' });
      const byId = new Map(view.items.map((i) => [i.id, i as Record<string, unknown>]));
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
      for (const prop of ['kind', 'canOpenVnc', 'canExecTerminal', 'httpProxyEnabled', 'proxyPath'])
        expect(byId.get('inst-ali-vm')).not.toHaveProperty(prop);

      // P0-4: masks raw OpenStack FIP under platform_port_mapping
      const mapped = await makeListSvc(
        [makeOpenStackInstanceRow({ id: 'inst-os-mapped' })],
        [],
        makePortMappingsMock('39.107.114.93', 'inst-os-mapped', [
          {
            id: 'pm-1',
            resourceType: 'single_vm',
            resourceId: 'inst-os-mapped',
            nodeKey: 'vm1',
            label: 'SSH',
            protocol: 'tcp',
            publicHost: '39.107.114.93',
            publicPort: 32001,
            targetPort: 22,
            accessAddress: '39.107.114.93:32001',
          },
        ]),
      ).getLearnerView(makeRequest('learner-1'), { attemptId: 'attempt-1', paperItemId: 'paper-item-1' });
      expect(mapped.items[0]).toMatchObject({
        entries: [],
        targetAccessMode: 'platform_port_mapping',
        platformPortMappings: [
          expect.objectContaining({
            publicHost: '39.107.114.93',
            publicPort: 32001,
            accessAddress: '39.107.114.93:32001',
          }),
        ],
      });
    });
  });

  it('masks raw FIP in LearnerRangeNodePowerService.inspect and matches dnat-<nodeId>-* in TeachingInstancesService.activity (P1-4 & P1-5)', async () => {
    const pm = makePortMappingsMock('localhost', 'range-os-1', [
      {
        id: 'pm-vm-1',
        resourceType: 'range_vm',
        resourceId: 'range-os-1',
        nodeKey: 'vm-1',
        label: 'SSH',
        protocol: 'tcp',
        publicHost: 'localhost',
        publicPort: 32010,
        targetPort: 22,
        accessAddress: 'localhost:32010',
      },
      {
        id: 'pm-dnat-ctr',
        resourceType: 'range_dnat',
        resourceId: 'range-os-1',
        nodeKey: 'dnat-ctr-1-tcp-8080',
        label: 'DNAT 8080→80',
        protocol: 'tcp',
        publicHost: 'localhost',
        publicPort: 32019,
        targetPort: 8080,
        accessAddress: 'localhost:32019',
      },
    ]);
    const powerSvc = new LearnerRangeNodePowerService(
      {
        $transaction: jest.fn((cb: any) =>
          cb({
            provisionJob: { count: jest.fn().mockResolvedValue(0) },
            idempotentOperation: { findMany: jest.fn().mockResolvedValue([]) },
          }),
        ),
      } as never,
      {
        readTeachingRangeNodes: jest
          .fn()
          .mockResolvedValue({ facts: new Map([['vm-1', { state: 'running', ip: '10.37.129.188' }]]) }),
      } as never,
      {} as TeachingClassService,
      pm as never,
    );
    const inspected = await powerSvc.inspect(makeRequest('learner-1'), {
      id: 'range-os-1',
      resolveWorkspaceNode: async () => ({
        eligibility: { workspaceId: 'ws-os-1', deadline: new Date(Date.now() + 3600_000) },
        row: {
          id: 'range-os-1',
          status: 'running',
          updatedAt: new Date('2026-12-15T06:00:00.000Z'),
        } as never,
        source: {
          cloudAccountContextId: 'ctx-os-1',
          cloudAccountUid: 'openstack:proj-1',
          provider: 'openstack',
          versionFingerprint: 'v1',
        },
        nodes: [{ key: 'vm-1', name: 'Target VM' }],
        accountVersion: 'acc-v1',
        cloudWorkspaceId: 'ws-os-1',
        actorUserId: 'learner-1',
        toolName: 'workspace_range_node_dispatch',
      }),
    });
    expect(inspected).toMatchObject({ targetAccessMode: 'platform_port_mapping' });
    expect(inspected.platformPortMappings).toHaveLength(2);
    expect(inspected.nodes[0]).toMatchObject({
      id: 'vm-1',
      ip: null,
      targetAccessMode: 'platform_port_mapping',
      platformPortMappings: [expect.objectContaining({ accessAddress: 'localhost:32010' })],
    });

    const actTx = {
      rangeInstance: {
        findFirst: jest
          .fn()
          .mockResolvedValue({
            cloudWorkspaceId: 'ws-os-1',
            cloudProvider: 'openstack',
            status: 'running',
            resourceSummary: { hostIds: { 'vm-1': 'nova-1' } },
            powerControl: {
              hosts: { 'vm-1': { instanceId: 'nova-1', status: 'Running', publicIp: '10.37.129.190' } },
            },
            runtimeTopologyGraph: { nodes: [{ id: 'vm-1', kind: 'ecs', label: 'Target VM' }] },
          }),
      },
      provisionJob: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
    };
    const actSvc = new TeachingInstancesService(
      { $transaction: jest.fn((cb: any) => cb(actTx)) } as never,
      {
        authorizedClassScope: jest.fn().mockResolvedValue({ where: {}, scope: { platformAdmin: true } }),
      } as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makePortMappingsMock('localhost', 'range-teach-1', [
        {
          id: 'pm-dnat-vm',
          resourceType: 'range_dnat',
          resourceId: 'range-teach-1',
          nodeKey: 'dnat-vm-1-tcp-2222',
          label: 'DNAT 2222→22',
          protocol: 'tcp',
          publicHost: 'localhost',
          publicPort: 32015,
          targetPort: 2222,
          accessAddress: 'localhost:32015',
        },
        {
          id: 'pm-dnat-ctr',
          resourceType: 'range_dnat',
          resourceId: 'range-teach-1',
          nodeKey: 'dnat-ctr-1-tcp-8080',
          label: 'DNAT 8080→80',
          protocol: 'tcp',
          publicHost: 'localhost',
          publicPort: 32019,
          targetPort: 8080,
          accessAddress: 'localhost:32019',
        },
      ]) as never,
    );
    const activity = await actSvc.activity(makeRequest('admin-1'), 'range', 'range-teach-1');
    expect(activity.targetAccessMode).toBe('platform_port_mapping');
    expect(activity.platformPortMappings).toHaveLength(2);
    expect(activity.nodes[0]).toMatchObject({
      id: 'vm-1',
      ip: null,
      targetAccessMode: 'platform_port_mapping',
      platformPortMappings: [
        expect.objectContaining({ nodeKey: 'dnat-vm-1-tcp-2222', accessAddress: 'localhost:32015' }),
      ],
    });
  });

  it('strips learner user/caps exec TTL/allowlists shell, blocks hidden hybrid http_proxy fallback, and prevents dnat-<nodeKey> prefix/suffix collisions', async () => {
    const issueExecToken = jest.fn((args: any) => ({
      token: 'cexec-v1.mock.sig',
      payload: args,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    }));
    const soonDeadline = Date.now() + 25_000;
    const svc = new TeachingInstancesService(
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      { issueExecToken } as any,
      new ContainerProxyAuthService('p'.repeat(64)),
    );
    const hiddenProxy = {
      mode: 'http_proxy',
      nodeKey: 'hidden-flag',
      upstreamUrl: 'http://10.90.0.10:30012',
    };
    const webProxy = { mode: 'http_proxy', nodeKey: 'web', upstreamUrl: 'http://10.90.0.10:30011' };
    const hybridLease = {
      id: 'lease-h1',
      cloudWorkspaceId: 'ws-os',
      hostKey: 'host-1',
      leaseKind: 'range_hybrid',
      instanceId: 'range-1',
      ownerUserId: 'learner-1',
      status: 'active',
      externalAccess: hiddenProxy,
      deploymentDetails: {
        containerId: 'ctr-1',
        deployments: [
          { nodeKey: 'web', containerId: 'ctr-web', externalAccess: webProxy },
          { nodeKey: 'hidden-flag', containerId: 'ctr-flag', externalAccess: hiddenProxy },
        ],
        nodeExternalAccess: { web: webProxy, 'hidden-flag': hiddenProxy },
      },
    };
    const row = {
      id: 'range-1',
      instanceMode: 'range',
      teachingAttemptId: 'att-1',
      teachingPaperItemId: 'item-1',
    };
    const resolveSpy = jest
      .spyOn(svc as any, 'resolveOwnedRunningOpenStackContainerLease')
      .mockResolvedValue({ workspaceId: 'ws-os', effectiveDeadline: soonDeadline, lease: hybridLease, row });
    jest.spyOn(svc as any, 'resolveVisibleTeachingRangeNodeKeys').mockResolvedValue(new Set(['web']));
    const req = makeRequest('learner-1');
    const ctrl = new LearnerInstanceAccessController(svc);

    await ctrl.issueContainerExecToken(req, 'range-1', {
      user: 'root',
      nodeKey: 'web',
      shell: ['/bin/bash'],
      ttlSeconds: 300,
    });
    expect(issueExecToken).toHaveBeenCalledWith(
      expect.objectContaining({
        user: undefined,
        shell: ['/bin/bash'],
        maxSessionEndAt: Math.floor(soonDeadline / 1000),
      }),
    );
    expect(issueExecToken.mock.calls[0]![0].ttlSeconds).toBeLessThanOrEqual(25);
    await expect(
      svc.learnerIssueContainerExecToken(req, 'range-1', {
        nodeKey: 'web',
        shell: ['/bin/sh', '-c', 'cat /etc/shadow'],
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      svc.learnerIssueContainerExecToken(req, 'range-1', { nodeKey: 'web', shell: ['/usr/bin/python3'] }),
    ).rejects.toThrow(BadRequestException);

    const headers: Record<string, string> = {};
    expect(
      await ctrl.issueContainerProxySession(
        req,
        'range-1',
        'https',
        {
          setHeader: (k: string, v: string) => {
            headers[k] = v;
          },
        } as any,
        'web',
      ),
    ).toMatchObject({ ok: true, nodeKey: 'web' });
    expect(headers['Set-Cookie']).toContain(`${CONTAINER_PROXY_COOKIE_NAME}=`);
    await expect(
      ctrl.issueContainerProxySession(req, 'range-1', 'https', noopRes(), 'hidden-flag'),
    ).rejects.toThrow(/无权/);

    const noWebProxyLease = {
      ...hybridLease,
      deploymentDetails: {
        deployments: [
          { nodeKey: 'web', containerId: 'ctr-web' },
          { nodeKey: 'hidden-flag', containerId: 'ctr-flag', externalAccess: hiddenProxy },
        ],
        nodeExternalAccess: { 'hidden-flag': hiddenProxy },
      },
    };
    resolveSpy
      .mockResolvedValueOnce({
        workspaceId: 'ws-os',
        effectiveDeadline: soonDeadline,
        lease: noWebProxyLease,
        row,
      })
      .mockResolvedValueOnce({
        workspaceId: 'ws-os',
        effectiveDeadline: soonDeadline,
        lease: noWebProxyLease,
        row,
      });
    await expect(
      svc.learnerIssueContainerProxySession(req, 'range-1', 'https', noopRes(), 'web'),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      svc.learnerIssueContainerProxySession(req, 'range-1', 'https', noopRes(), undefined),
    ).rejects.toThrow(ForbiddenException);

    const filteringSvc = new TeachingInstancesService(
      { rangeInstance: { findUnique: jest.fn(async () => ({ runtimeTopologyGraph: null })) } } as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      makePortMappingsMock('ingress.local', 'range-col-1', [
        {
          nodeKey: 'dnat-web-80',
          protocol: 'tcp',
          targetPort: 80,
          publicPort: 30080,
          publicHost: 'ingress.local',
        },
        {
          nodeKey: 'dnat-web-tcp-80',
          protocol: 'tcp',
          targetPort: 80,
          publicPort: 30081,
          publicHost: 'ingress.local',
        },
        {
          nodeKey: 'dnat-web-22',
          protocol: 'tcp',
          targetPort: 22,
          publicPort: 30022,
          publicHost: 'ingress.local',
        },
        {
          nodeKey: 'dnat-web-admin-80',
          protocol: 'tcp',
          targetPort: 80,
          publicPort: 30082,
          publicHost: 'ingress.local',
        },
        {
          nodeKey: 'internal-web',
          protocol: 'tcp',
          targetPort: 80,
          publicPort: 30083,
          publicHost: 'ingress.local',
        },
        {
          nodeKey: 'dnat-flag-80',
          protocol: 'tcp',
          targetPort: 80,
          publicPort: 30084,
          publicHost: 'ingress.local',
        },
      ]) as any,
    );
    const projected = await (filteringSvc as any).projectLearnerRangeNodes(
      req,
      { type: 'attempt', attemptId: 'att-1' },
      {
        eligibility: { workspaceId: 'ws-os', userId: 'learner-1' },
        configuration: {
          source: {
            cloudAccountContextId: 'ctx-1',
            cloudAccountUid: 'uid-1',
            regionId: 'r1',
            zoneId: 'z1',
            provider: 'openstack',
          },
          nodes: [{ key: 'web', name: 'Web', kind: 'vm', ports: [80] }],
        },
        rows: [
          {
            id: 'range-col-1',
            cloudWorkspaceId: 'ws-os',
            cloudProvider: 'openstack',
            status: 'running',
            name: 'Filter',
            updatedAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
            resourceSummary: { executionContext: {} },
            provisionJobs: [],
            singleInstanceConfig: null,
          },
        ],
        busy: new Set(),
        pendingNodeActions: [],
      },
    );
    expect(projected[0].platformPortMappings.map((m: any) => m.nodeKey)).toEqual([
      'dnat-web-80',
      'dnat-web-tcp-80',
    ]);
  });
});
