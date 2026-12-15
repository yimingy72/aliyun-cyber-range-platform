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
      row: makeOpenStackInstanceRow({ id: 'inst-ctr-1' }),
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
      row: makeOpenStackInstanceRow({ id: 'inst-ctr-1' }),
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

  it('rejects non-teaching OpenStack instances, closed attempts, and null-workspace non-managers with 403 (P1-1)', async () => {
    const nonTeachingVm = makeOpenStackInstanceRow({ teachingAttemptId: null, teachingAttempt: null });
    const { controller: nonTeachingVmCtrl } = buildHarness({ row: nonTeachingVm });
    await expect(nonTeachingVmCtrl.openSingleVnc(makeRequest('learner-1'), 'inst-os-1')).rejects.toMatchObject({
      status: 403,
    });

    const nonTeachingRange = makeOpenStackInstanceRow({
      id: 'range-non-teach',
      instanceMode: 'range',
      teachingAttemptId: null,
      teachingAttempt: null,
    });
    const { controller: nonTeachingRangeCtrl } = buildHarness({ row: nonTeachingRange });
    await expect(
      nonTeachingRangeCtrl.openNodeVnc(makeRequest('learner-1'), 'range-non-teach', 'vm1'),
    ).rejects.toMatchObject({ status: 403 });

    const nonTeachingCtr = makeOpenStackInstanceRow({
      id: 'inst-ctr-1',
      teachingAttemptId: null,
      teachingAttempt: null,
    });
    const { controller: nonTeachingCtrCtrl } = buildHarness({
      row: nonTeachingCtr,
      lease: makeContainerLease(),
    });
    const noopRes = { setHeader: jest.fn() } as unknown as Response;
    await expect(
      nonTeachingCtrCtrl.issueContainerProxySession(makeRequest('learner-1'), 'inst-ctr-1', 'https', noopRes),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      nonTeachingCtrCtrl.issueContainerExecToken(makeRequest('learner-1'), 'inst-ctr-1', {}),
    ).rejects.toMatchObject({ status: 403 });

    const { controller: missingRowCtrCtrl } = buildHarness({
      row: null,
      lease: makeContainerLease(),
    });
    await expect(
      missingRowCtrCtrl.issueContainerExecToken(makeRequest('learner-1'), 'inst-ctr-1', {}),
    ).rejects.toMatchObject({ status: 403 });

    const baseRow = makeOpenStackInstanceRow({ id: 'inst-ctr-1' });
    const closedRow = makeOpenStackInstanceRow({
      id: 'inst-ctr-1',
      teachingAttempt: {
        ...(baseRow.teachingAttempt as Record<string, unknown>),
        environmentCloseRequestedAt: new Date(),
      },
    });
    const { controller: closedCtrl } = buildHarness({ row: closedRow, lease: makeContainerLease() });
    await expect(closedCtrl.openSingleVnc(makeRequest('learner-1'), 'inst-ctr-1')).rejects.toMatchObject({
      status: 403,
    });
    await expect(closedCtrl.issueContainerExecToken(makeRequest('learner-1'), 'inst-ctr-1', {})).rejects.toMatchObject({
      status: 403,
    });

    const { controller: validCtrl } = buildHarness({
      row: makeOpenStackInstanceRow({ id: 'inst-ctr-1' }),
      lease: makeContainerLease(),
    });
    await expect(validCtrl.openSingleVnc(makeRequest('learner-1', null), 'inst-ctr-1')).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      validCtrl.issueContainerExecToken(makeRequest('learner-1', null), 'inst-ctr-1', {}),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      validCtrl.issueContainerProxySession(makeRequest('learner-1', null), 'inst-ctr-1', 'https', noopRes),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('enforces visibleNodes for hybrid teaching range container exec-token and proxy-session (P2-2)', async () => {
    const hybridRangeRow = makeOpenStackInstanceRow({
      id: 'range-hybrid-1',
      instanceMode: 'range',
      resourceSummary: {
        mode: 'opentofu',
        hostIds: { vm_pub: 'nova-pub' },
        executionContext: {
          cloudAccountContextId: 'ctx-os-1',
          cloudAccountUid: 'openstack:proj-1',
          regionId: 'RegionOne',
        },
      },
    });
    const hybridLease = makeContainerLease({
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
      } as unknown as PersistedContainerHostLease['externalAccess'],
    });
    const { controller } = buildHarness({
      row: hybridRangeRow,
      lease: hybridLease,
      visibleNodes: [
        { key: 'vm_pub', ports: [22] },
        { key: 'ctr_pub', ports: [80] },
      ],
    });

    const okExec = await controller.issueContainerExecToken(makeRequest('learner-1'), 'range-hybrid-1', {
      nodeKey: 'ctr_pub',
    });
    expect(okExec.wsPath).toBe('/ws/openstack/containers/range-hybrid-1/exec');

    await expect(
      controller.issueContainerExecToken(makeRequest('learner-1'), 'range-hybrid-1', { nodeKey: 'ctr_hidden' }),
    ).rejects.toMatchObject({ status: 403 });

    const noopRes = { setHeader: jest.fn() } as unknown as Response;
    await expect(
      controller.issueContainerProxySession(makeRequest('learner-1'), 'range-hybrid-1', 'https', noopRes),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('includes kind=container nodes in teaching-template-source and hybrid getLearnerView (P2-2)', async () => {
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
            platformImageAssetId: 'asset-vm-1',
            imageId: 'glance-img-1',
            imageStrategy: { mode: 'fixed', imageId: 'glance-img-1' },
          },
          {
            id: 'ctr_web',
            kind: 'container',
            label: 'Web Container',
            image: '10.37.129.2:5050/lab/alpine-web:v1',
          },
        ],
      },
      topologySpec: {
        hosts: [{ key: 'vm_pub', name: 'Target VM' }],
        containers: [{ key: 'ctr_web', name: 'Web Container', image: '10.37.129.2:5050/lab/alpine-web:v1' }],
      },
      scenarioTemplateSpec: {
        metadata: { cloudProvider: 'openstack' },
        topology: { defaultRegion: 'RegionOne', defaultZoneId: 'nova' },
        hosts: [
          {
            key: 'vm_pub',
            platformImageAssetId: 'asset-vm-1',
            imageId: 'glance-img-1',
            imagePolicyRef: 'pol-vm',
          },
        ],
        containers: [{ key: 'ctr_web', name: 'Web Container', image: '10.37.129.2:5050/lab/alpine-web:v1' }],
        runtimePreferences: {
          imagePolicies: [
            {
              key: 'pol-vm',
              mode: 'fixed',
              platformImageAssetId: 'asset-vm-1',
              imageId: 'glance-img-1',
            },
          ],
        },
      },
      compiledProvisionSpec: {
        identity: { cloudProvider: 'openstack' },
        hosts: [
          {
            key: 'vm_pub',
            platformImageAssetId: 'asset-vm-1',
            imageId: 'glance-img-1',
            imagePolicyKey: 'pol-vm',
          },
        ],
        containers: [{ key: 'ctr_web', name: 'Web Container', image: '10.37.129.2:5050/lab/alpine-web:v1' }],
        runtimeSelections: {
          imagePolicies: {
            'pol-vm': {
              mode: 'fixed',
              platformImageAssetId: 'asset-vm-1',
              imageId: 'glance-img-1',
            },
          },
        },
      },
      compiledSpec: {
        resources: [
          {
            id: 'vm_pub',
            type: 'host',
            config: {
              platformImageAssetId: 'asset-vm-1',
              imageId: 'glance-img-1',
              imageStrategy: { mode: 'fixed', imageId: 'glance-img-1' },
            },
          },
        ],
      },
      variableSchema: {},
      outputSchema: {},
      defaultNetworkPolicy: {},
    };

    const imgMod = await import('../src/teaching/teaching-image-source');
    const imgSpy = jest.spyOn(imgMod, 'requireTeachingImageSource').mockResolvedValue({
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

    try {
      const txMock = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'tpl-hybrid-1', name: 'Hybrid Lab', provider: 'openstack' }]),
        rangeTemplateVersion: {
          findFirstOrThrow: jest.fn().mockResolvedValue(version),
        },
      };
      const source = await requireTeachingTemplateSource(
        txMock as unknown as Parameters<typeof requireTeachingTemplateSource>[0],
        'ws-os-1',
        'ver-hybrid-1',
      );
      expect(source.nodes).toHaveLength(2);
      expect(source.nodes[1]).toEqual({
        key: 'ctr_web',
        name: 'Web Container',
        kind: 'container',
        containerImage: '10.37.129.2:5050/lab/alpine-web:v1',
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
      } as Parameters<typeof rangeLaunchConfiguration>[0]);
      expect(launchCfg?.nodes).toEqual([
        { key: 'vm_pub', name: 'Target VM', ports: [22] },
        { key: 'ctr_web', name: 'Web Container', kind: 'container', ports: [80] },
      ]);

      // Verify getLearnerView returns both VM and container nodes with OpenStack capabilities
      const hybridRow = makeOpenStackInstanceRow({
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
      });
      const hybridLease = makeContainerLease({
        instanceId: 'range-hybrid-view-1',
        leaseKind: 'range_exclusive',
        deploymentDetails: {
          deployments: [{ nodeKey: 'ctr_web', containerId: 'docker-ctr-web', status: 'running' }],
        },
        externalAccess: {
          mode: 'http_proxy',
          upstreamUrl: 'http://10.37.129.155:30080',
        },
      });
      const readTeachingRangeNodes = jest.fn().mockResolvedValue({
        facts: new Map([['vm_pub', { state: 'running', ip: '10.37.129.120' }]]),
      });
      const txView = {
        rangeInstance: {
          findMany: jest.fn().mockResolvedValue([hybridRow]),
          count: jest.fn().mockResolvedValue(1),
        },
        provisionJob: { findMany: jest.fn().mockResolvedValue([]) },
        idempotentOperation: { findMany: jest.fn().mockResolvedValue([]) },
      };
      const dbView = {
        $transaction: jest.fn((cb: (txClient: typeof txView) => unknown) => cb(txView)),
        rangeInstance: {
          findUnique: jest.fn().mockResolvedValue({ runtimeTopologyGraph: version.topologyGraph }),
        },
      } as unknown as PrismaService;
      const persistenceView = {
        listLeases: jest.fn().mockResolvedValue([hybridLease]),
      } as unknown as ContainerHostPoolPersistenceService;
      const service = new TeachingInstancesService(
        dbView,
        {} as TeachingClassService,
        { readTeachingRangeNodes } as unknown as RangeInstanceNodeActionsService,
        undefined,
        undefined,
        persistenceView,
        execTerminal,
        proxyAuth,
      );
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
        question: { id: 'paper-item-1', type: 'practical', templateSource: source, visibleNodes: visible },
        deadline: new Date(Date.now() + 3600_000),
      } as Awaited<ReturnType<typeof scopeMod.resolveLearnerInstanceTarget>>);
      const envSpy = jest.spyOn(envMod, 'learnerEnvironmentState').mockResolvedValue({
        ports: [],
        nodes: launchCfg!.nodes,
        configured: true,
        environment: {
          mode: 'range',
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
        expect(readTeachingRangeNodes).toHaveBeenCalledWith(expect.anything(), ['vm_pub']);
        expect(view.items).toHaveLength(1);
        const item = view.items[0] as { nodes: Array<Record<string, unknown>> };
        expect(item.nodes).toHaveLength(2);
        expect(item.nodes[0]).toMatchObject({
          id: 'vm_pub',
          kind: 'vm',
          canOpenVnc: true,
          canExecTerminal: false,
          httpProxyEnabled: false,
        });
        expect(item.nodes[1]).toMatchObject({
          id: 'ctr_web',
          kind: 'container',
          state: 'running',
          canOpenVnc: false,
          canExecTerminal: true,
          httpProxyEnabled: true,
          proxyPath: '/container-proxy/range-hybrid-view-1/',
        });
      } finally {
        resolveSpy.mockRestore();
        envSpy.mockRestore();
      }
    } finally {
      imgSpy.mockRestore();
    }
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

  it('P0-4: masks raw OpenStack FIP entries in getLearnerView when targetAccessMode is platform_port_mapping', async () => {
    const openStackRow = makeOpenStackInstanceRow({
      id: 'inst-os-mapped',
      cloudProvider: 'openstack',
      accessEntry: { hostRole: 'vm1', publicIp: '10.37.129.120' },
    });

    const tx = {
      rangeInstance: {
        findMany: jest.fn().mockResolvedValueOnce([openStackRow]).mockResolvedValueOnce([]),
      },
      provisionJob: { findMany: jest.fn().mockResolvedValue([]) },
      idempotentOperation: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const db = {
      $transaction: jest.fn((cb: (txClient: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const persistence = {
      listLeases: jest.fn().mockResolvedValue([]),
    } as unknown as ContainerHostPoolPersistenceService;
    const portMappings = {
      resolveWorkspaceAccessConfig: jest.fn().mockResolvedValue({
        provider: 'openstack',
        targetAccessMode: 'platform_port_mapping',
        publicHost: '39.107.114.93',
        providerConfig: null,
        controlPlaneIps: new Set<string>(),
      }),
      listActiveMappingsForResources: jest.fn().mockResolvedValue(
        new Map([
          [
            'inst-os-mapped',
            [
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
            ],
          ],
        ]),
      ),
    };

    const service = new TeachingInstancesService(
      db,
      {} as TeachingClassService,
      {} as RangeInstanceNodeActionsService,
      undefined,
      undefined,
      persistence,
      execTerminal,
      proxyAuth,
      undefined,
      portMappings as never,
    );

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
      ports: [22, 80],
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
      expect(view.items).toHaveLength(1);
      const item = view.items[0] as Record<string, unknown>;
      // Raw OpenStack FIP MUST NOT leak in entries under platform_port_mapping
      expect(item.entries).toEqual([]);
      expect(item.targetAccessMode).toBe('platform_port_mapping');
      expect(item.platformPortMappings).toEqual([
        expect.objectContaining({
          publicHost: '39.107.114.93',
          publicPort: 32001,
          accessAddress: '39.107.114.93:32001',
        }),
      ]);
    } finally {
      resolveSpy.mockRestore();
      envSpy.mockRestore();
    }
  });

  it('hides raw FIP and returns mapped entries in LearnerRangeNodePowerService.inspect under platform_port_mapping (P1-4)', async () => {
    const updatedAt = new Date('2026-12-15T06:00:00.000Z');
    const tx = {
      provisionJob: { count: jest.fn().mockResolvedValue(0) },
      idempotentOperation: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const db = {
      $transaction: jest.fn((cb: (txClient: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const actions = {
      readTeachingRangeNodes: jest.fn().mockResolvedValue({
        facts: new Map([['vm-1', { state: 'running', ip: '10.37.129.188' }]]),
      }),
    } as unknown as RangeInstanceNodeActionsService;
    const portMappings = {
      resolveWorkspaceAccessConfig: jest.fn().mockResolvedValue({
        provider: 'openstack',
        targetAccessMode: 'platform_port_mapping',
        publicHost: 'localhost',
        providerConfig: null,
        controlPlaneIps: new Set(),
      }),
      listActiveMappingsForResources: jest.fn().mockResolvedValue(
        new Map([
          [
            'range-os-1',
            [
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
            ],
          ],
        ]),
      ),
    };

    const powerService = new LearnerRangeNodePowerService(db, actions, {} as TeachingClassService, portMappings as never);
    const inspected = await powerService.inspect(makeRequest('learner-1'), {
      id: 'range-os-1',
      resolveWorkspaceNode: async () => ({
        eligibility: { workspaceId: 'ws-os-1', deadline: new Date(Date.now() + 3600_000) },
        row: { id: 'range-os-1', status: 'running', updatedAt } as never,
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

    expect(inspected.targetAccessMode).toBe('platform_port_mapping');
    expect(inspected.platformPortMappings).toHaveLength(2);
    expect(inspected.nodes[0]).toMatchObject({
      id: 'vm-1',
      ip: null,
      targetAccessMode: 'platform_port_mapping',
    });
    expect(inspected.nodes[0]?.platformPortMappings).toEqual([
      expect.objectContaining({ accessAddress: 'localhost:32010' }),
    ]);
  });

  it('matches dnat-<nodeId>-* and returns range-level container DNAT mappings in TeachingInstancesService.activity (P1-5)', async () => {
    const tx = {
      rangeInstance: {
        findFirst: jest.fn().mockResolvedValue({
          cloudWorkspaceId: 'ws-os-1',
          cloudProvider: 'openstack',
          status: 'running',
          resourceSummary: { hostIds: { 'vm-1': 'nova-1' } },
          powerControl: { hosts: { 'vm-1': { instanceId: 'nova-1', status: 'Running', publicIp: '10.37.129.190' } } },
          runtimeTopologyGraph: { nodes: [{ id: 'vm-1', kind: 'ecs', label: 'Target VM' }] },
        }),
      },
      provisionJob: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const db = {
      $transaction: jest.fn((cb: (txClient: typeof tx) => unknown) => cb(tx)),
    } as unknown as PrismaService;
    const classes = {
      authorizedClassScope: jest.fn().mockResolvedValue({ where: {}, scope: { platformAdmin: true } }),
    } as unknown as TeachingClassService;
    const portMappings = {
      resolveWorkspaceAccessConfig: jest.fn().mockResolvedValue({
        provider: 'openstack',
        targetAccessMode: 'platform_port_mapping',
        publicHost: 'localhost',
        providerConfig: null,
        controlPlaneIps: new Set(),
      }),
      listActiveMappingsForResources: jest.fn().mockResolvedValue(
        new Map([
          [
            'range-teach-1',
            [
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
            ],
          ],
        ]),
      ),
    };

    const service = new TeachingInstancesService(
      db,
      classes,
      {} as RangeInstanceNodeActionsService,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      portMappings as never,
    );
    const activity = await service.activity(makeRequest('admin-1'), 'range', 'range-teach-1');
    expect(activity.targetAccessMode).toBe('platform_port_mapping');
    expect(activity.platformPortMappings).toHaveLength(2);
    expect(activity.nodes[0]).toMatchObject({
      id: 'vm-1',
      ip: null,
      targetAccessMode: 'platform_port_mapping',
    });
    expect((activity.nodes[0] as { platformPortMappings?: unknown[] } | undefined)?.platformPortMappings).toEqual([
      expect.objectContaining({ nodeKey: 'dnat-vm-1-tcp-2222', accessAddress: 'localhost:32015' }),
    ]);
  });
});
