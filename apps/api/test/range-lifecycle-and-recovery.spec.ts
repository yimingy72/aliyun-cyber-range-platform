import {
  compileTemplateTopology,
  type ScenarioGraphDraft,
  type TemplateAuthoringMetadata,
} from '@aliyun-cyber-range/scenario-runtime/compiled';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';

import { AdminAuthGuard } from '../src/admin/admin-auth.guard';
import type {
  CreateIdempotentOperationInput,
  RangeInstanceRecord,
  RangeLaunchReceipt,
} from '../src/admin/admin-record.types';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import {
  buildRangeChangeApproval,
  expectedRangeChangeSummary,
  rangeDraftSourceDigest,
  rangeRuntimeIdentityDigest,
} from '../src/admin/range-draft-change-policy';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { buildRangeRecoverySummary } from '../src/admin/range-instance-recovery';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { rangeLaunchBatches } from '../src/admin/range-launch-batches';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { RangesController } from '../src/admin/ranges.controller';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstancesController } from '../src/admin/single-instances.controller';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { collectPlatformImageAssetQuery, getRangeTemplateByIdQuery } from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  listRangeLaunchReceiptsQuery,
} from '../src/database/admin-transactions.service';
import { OperationControlService } from '../src/operations/operation-control.service';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { assertWorkspaceCanApply, type WorkspaceState } from '../src/provisioning/opentofu-state-evidence';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import {
  assertApprovedRangeUpdatePlan,
  preserveDeployedRangeHostFacts,
  type RangeChangeApproval,
} from '../src/provisioning/range-update-plan-safety';
import { teachingGraphFields } from '../src/teaching/teaching-topology-draft';
import { createPrismaStub } from './support/prisma-stub';
import { makeRangeInstanceFixture } from './support/topology-builder';

const actor = { id: 'owner', role: 'user' as const };
const baseScope = {
  cloudWorkspaceId: 'template-copy-workspace',
  provider: 'alibaba_cloud' as const,
  accountUid: '1001',
  cloudAccountContextId: 'context-a',
};

async function createRangeDraftFixture(
  provider: 'alibaba_cloud' | 'tencent_cloud' = 'alibaba_cloud',
  teaching = false,
) {
  const { prisma, adminTx } = createPrismaStub();
  const actualScope = { ...baseScope, provider };
  const run = <T>(work: () => T) => runInCloudWorkspace(actualScope, work);
  const metadata: TemplateAuthoringMetadata = {
    name: 'Original',
    slug: 'original',
    version: 'v1',
    cloudProvider: provider,
    iacType: 'opentofu',
    modulePathOrRef: `infra/opentofu/modules/${provider === 'alibaba_cloud' ? 'alicloud' : 'tencentcloud'}-enterprise-range`,
    primaryVpcCidr: '10.0.0.0/16',
    defaultRegion: provider === 'alibaba_cloud' ? 'cn-hangzhou' : 'ap-nanjing',
    defaultZoneId: provider === 'alibaba_cloud' ? 'cn-hangzhou-h' : 'ap-nanjing-1',
  };
  return run(async () => {
    const snapshot = await prisma.cloudImageSnapshot.create({
      data: {
        provider,
        accountUid: baseScope.accountUid,
        accountScopeKey: baseScope.accountUid,
        regionId: metadata.defaultRegion!,
        scope: 'public',
        imageId: 'img-entry',
        sourceImageName: 'Image',
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date(),
      },
    });
    const asset = await collectPlatformImageAssetQuery(prisma, {
      snapshotId: snapshot.id,
      displayName: 'Image',
      ownerUserId: actor.id,
      visibility: 'private',
    });
    const graph: ScenarioGraphDraft = {
      schemaVersion: '2.0.0',
      nodes: [
        {
          id: 'router',
          kind: 'router',
          label: 'Router',
          routeRole: 'vpc',
          egressType: 'none',
          bindEip: false,
        },
        {
          id: 'switch',
          kind: 'switch',
          label: 'Switch',
          zoneKey: 'dmz',
          cidr: '10.0.1.0/24',
          purpose: 'public-entry',
          aclRules: [],
          nat: {
            snatEnabled: provider === 'tencent_cloud',
            dnatMappings: [
              { key: 'ssh', targetHostId: 'entry', externalPort: 22, internalPort: 22, protocol: 'tcp' },
            ],
          },
        },
        {
          id: 'entry',
          kind: 'ecs',
          label: 'Entry',
          zoneKey: 'dmz',
          role: 'entry',
          privateIp: '10.0.1.10',
          exposePublic: true,
          image: 'Image',
          imageId: 'img-entry',
          platformImageAssetId: asset.id,
          imageStrategy: { mode: 'fixed', imageId: 'img-entry' },
          instanceTypeStrategy: { mode: 'auto' },
          nics: [
            {
              id: 'nic',
              switchId: 'switch',
              privateIp: '10.0.1.10',
              secondaryIps: [],
              securityGroupRules: [],
            },
          ],
          networkInterfaces: [],
          dnatMappings: [],
          portGroups: [],
          initScript: '',
          customPassword: 'Legacy-Password!123',
        },
      ],
      edges: [
        { id: 'a', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' },
        { id: 'b', fromNodeId: 'switch', toNodeId: 'entry', relationType: 'manual' },
      ],
    };
    (graph as any).runtimeCredentials = { password: 'TopLevel-Runtime!123' };
    (graph.nodes[2] as any).cloudInstanceId = 'i-annotated';
    (graph.nodes[2] as any).nics[0].networkInterfaceId = 'eni-annotated';
    const compiled = JSON.parse(JSON.stringify(compileTemplateTopology(graph, metadata)));
    const source = await adminTx.createRangeTemplate({
      ...compiled,
      name: 'Original',
      slug: 'original',
      version: 'v1',
      modulePathOrRef: metadata.modulePathOrRef,
      cloudProvider: provider,
      createdBy: 'author',
      ownerUserId: 'author',
      visibility: 'platform',
    });
    const instance = (await prisma.rangeInstance.create({
      data: {
        name: 'Running',
        expiresAt: new Date('2099-01-01T00:00:00Z'),
        status: 'running',
        cloudProvider: provider,
        instanceMode: 'range',
        ownerUserId: actor.id,
        ...(teaching ? { teachingAttemptId: 'round', teachingPaperItemId: 'item' } : {}),
        templateId: source.id,
        sourceTemplateVersionId: source.currentDraftVersionId,
        templateSlugSnapshot: 'original',
        templateVersionSnapshot: 'v1',
        templateModulePathSnapshot: metadata.modulePathOrRef,
        runtimeTopologyGraph: compiled.topologyGraph,
        runtimeScenarioTemplateSpec: compiled.scenarioTemplateSpec,
        runtimeCompiledProvisionSpec: compiled.compiledProvisionSpec,
        runtimeCredentials: { entry: { username: 'root', password: 'Runtime-Password!123' } },
        resourceSummary: {
          mode: 'opentofu',
          vpcId: 'vpc-original',
          hostIds: { entry: 'i-original' },
          executionContext: {
            provider,
            cloudAccountContextId: baseScope.cloudAccountContextId,
            cloudAccountUid: baseScope.accountUid,
            regionId: metadata.defaultRegion!,
            zoneId: metadata.defaultZoneId!,
          },
        },
        draftTopologyGraph: compiled.topologyGraph,
        draftTopologySpec: compiled.topologySpec,
        draftScenarioTemplateSpec: compiled.scenarioTemplateSpec,
        draftCompiledProvisionSpec: compiled.compiledProvisionSpec,
        draftRevision: 1,
      } as any,
    })) as unknown as RangeInstanceRecord;
    const worker = { dispatch: jest.fn() };
    const system = {
      getExecutionAccountContext: jest
        .fn()
        .mockResolvedValue({
          provider,
          defaultRegion: metadata.defaultRegion,
          defaultZoneId: metadata.defaultZoneId,
          accountUid: baseScope.accountUid,
          cloudAccountContextId: baseScope.cloudAccountContextId,
          accountUidResolved: true,
        }),
    };
    const service = new RangeInstancesService(
      prisma,
      new RangeTemplatesService(prisma, system as any, adminTx),
      system as any,
      {} as any,
      worker as any,
    );
    return { prisma, adminTx, source, instance, service, worker, run, asset, system };
  });
}

describe('Range preview, template copy, retry, recovery, launch batches, plan safety & web idempotency', () => {
  afterEach(() => jest.restoreAllMocks());

  it('enforces preview-bound apply, immutable identity policy, and added-network preview summary', async () => {
    const f = await createRangeDraftFixture();
    await f.run(async () => {
      const preview = await f.service.previewDraft(f.instance.id, { expectedDraftRevision: 1 }, actor);
      expect(preview).toMatchObject({
        kind: 'expected-topology-diff',
        addedHosts: [],
        deletedHosts: [],
        ruleChanges: [],
      });
      expect(preview.sourceDigest).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(JSON.stringify(preview)).not.toMatch(
        /Runtime-Password|Legacy-Password|TopLevel-Runtime|runtimeCredentials|initScript/,
      );
      const job = await f.service.applyDraft(
        f.instance.id,
        { expectedDraftRevision: 1, previewToken: preview.previewToken },
        actor,
      );
      expect(job.topologySnapshot?.changeApproval).toMatchObject({
        version: 1,
        addedHostKeys: [],
        deletedHostKeys: [],
      });
      await expect(
        f.service.applyDraft(
          f.instance.id,
          { expectedDraftRevision: 1, previewToken: preview.previewToken },
          actor,
        ),
      ).rejects.toThrow();
    });

    for (const cause of [
      'revision',
      'host-id',
      'expiry',
      'last-job',
      'account',
      'actor',
      'expired-token',
    ] as const) {
      const fs1 = await createRangeDraftFixture();
      await fs1.run(async () => {
        const p = await fs1.service.previewDraft(fs1.instance.id, { expectedDraftRevision: 1 }, actor);
        if (cause === 'revision')
          await fs1.prisma.rangeInstance.update({
            where: { id: fs1.instance.id },
            data: { draftRevision: 2 },
          });
        if (cause === 'host-id')
          await fs1.prisma.rangeInstance.update({
            where: { id: fs1.instance.id },
            data: {
              resourceSummary: { ...fs1.instance.resourceSummary!, hostIds: { entry: 'i-rep' } } as any,
            },
          });
        if (cause === 'expiry')
          await fs1.prisma.rangeInstance.update({
            where: { id: fs1.instance.id },
            data: { expiresAt: new Date('2098-01-01') },
          });
        if (cause === 'last-job')
          await fs1.prisma.rangeInstance.update({
            where: { id: fs1.instance.id },
            data: { lastJobId: 'other' },
          });
        if (cause === 'account')
          await fs1.prisma.rangeInstance.update({
            where: { id: fs1.instance.id },
            data: {
              resourceSummary: {
                ...fs1.instance.resourceSummary!,
                executionContext: {
                  ...fs1.instance.resourceSummary!.executionContext!,
                  cloudAccountUid: 'diff',
                },
              } as any,
            },
          });
        if (cause === 'expired-token')
          await fs1.prisma.operationConfirmation.update({
            where: { id: p.previewToken },
            data: { expiresAt: new Date(0) },
          });
        await expect(
          fs1.service.applyDraft(
            fs1.instance.id,
            { expectedDraftRevision: 1, previewToken: p.previewToken },
            cause === 'actor' ? { id: 'admin', role: 'admin' } : actor,
          ),
        ).rejects.toThrow();
        expect(fs1.worker.dispatch).not.toHaveBeenCalled();
      });
    }

    // Rule-only update allowed with disabled old image; immutable deployed fields blocked; identity digest stability
    const fr = await createRangeDraftFixture();
    await fr.run(async () => {
      await fr.prisma.platformImageAsset.update({ where: { id: fr.asset.id }, data: { enabled: false } });
      const g = structuredClone(fr.instance.runtimeTopologyGraph!) as unknown as ScenarioGraphDraft;
      (g.nodes.find((n) => n.kind === 'switch') as any).aclRules = [
        {
          key: 'deny',
          direction: 'inbound',
          protocol: 'tcp',
          portRange: '445/445',
          sourceCidr: '0.0.0.0/0',
          policy: 'drop',
          priority: 10,
        },
      ];
      const comp = JSON.parse(
        JSON.stringify(
          compileTemplateTopology(g, {
            name: 'Original',
            slug: 'original',
            version: 'v1',
            cloudProvider: 'alibaba_cloud',
            iacType: 'opentofu',
            modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
            primaryVpcCidr: '10.0.0.0/16',
            defaultRegion: 'cn-hangzhou',
            defaultZoneId: 'cn-hangzhou-h',
          }),
        ),
      );
      const saved = await fr.service.saveDraft(
        fr.instance.id,
        {
          expectedDraftRevision: 1,
          draftTopologyGraph: comp.topologyGraph,
          draftTopologySpec: comp.topologySpec,
          draftScenarioTemplateSpec: comp.scenarioTemplateSpec,
          draftCompiledProvisionSpec: comp.compiledProvisionSpec,
        },
        actor,
      );
      const pv = await fr.service.previewDraft(
        fr.instance.id,
        { expectedDraftRevision: saved.draftRevision! },
        actor,
      );
      expect(pv.ruleChanges).toEqual([{ nodeId: 'switch', name: 'Switch', nodeKind: 'switch' }]);
      await expect(
        fr.service.applyDraft(
          fr.instance.id,
          { expectedDraftRevision: saved.draftRevision!, previewToken: pv.previewToken },
          actor,
        ),
      ).resolves.toMatchObject({ jobType: 'update' });
    });

    for (const field of [
      'imageId',
      'cpu',
      'privateIp',
      'initScript',
      'customPassword',
      'dns',
      'nic-ip',
      'nic-order',
      'cidr',
    ] as const) {
      const g = structuredClone(f.instance.runtimeTopologyGraph!) as any;
      const h = g.nodes.find((n: any) => n.kind === 'ecs');
      if (field === 'nic-ip') h.nics[0].privateIp = '10.0.1.12';
      else if (field === 'nic-order')
        h.nics.unshift({ ...h.nics[0], id: 'other-nic', privateIp: '10.0.1.11' });
      else if (field === 'cidr') g.nodes.find((n: any) => n.kind === 'switch').cidr = '10.0.2.0/24';
      else
        h[field] =
          field === 'cpu' ? 8 : field === 'dns' ? { servers: ['10.0.1.2'], nicIds: ['nic'] } : 'different';
      expect(() =>
        buildRangeChangeApproval(f.instance, {
          draftRevision: 1,
          topologyGraph: g,
          topologySpec: {},
          scenarioTemplateSpec: {},
          compiledProvisionSpec: {},
          compiledSpec: {},
          templateModulePath: 'f',
        }),
      ).toThrow();
    }
    const origDig = rangeRuntimeIdentityDigest(f.instance);
    expect(
      rangeRuntimeIdentityDigest({
        ...f.instance,
        lastJobId: 'j',
        draftRevision: 100,
        resourceSummary: { ...f.instance.resourceSummary!, dnsVerification: {}, dataDiskIds: {} },
      }),
    ).toBe(origDig);
    expect(rangeDraftSourceDigest(f.instance, actor.id, baseScope.cloudWorkspaceId)).not.toBe(
      rangeDraftSourceDigest({ ...f.instance, lastJobId: 'changed' }, actor.id, baseScope.cloudWorkspaceId),
    );
    const newSw = {
      id: 'switch-new',
      kind: 'switch',
      label: '新增交换机',
      zoneKey: 'network-new',
      cidr: '10.0.20.0/24',
    };
    expect(
      expectedRangeChangeSummary(
        f.instance,
        {
          topologyGraph: {
            ...f.instance.runtimeTopologyGraph,
            nodes: [...(f.instance.runtimeTopologyGraph!.nodes as any[]), newSw],
          },
          draftRevision: 2,
        } as any,
        {
          version: 1,
          addedHostKeys: [],
          deletedHostKeys: [],
          runtimeIdentityDigest: 'r',
          topologyDigest: 'd',
          allowDnatRemoval: false,
          allowSnatRemoval: false,
        },
      ).addedNetworks,
    ).toEqual([{ nodeId: 'switch-new', name: '新增交换机', zoneKey: 'network-new', cidr: '10.0.20.0/24' }]);
  });

  it('saves drafts as new private templates across providers/teaching, enforces isolation/idempotency, and classifies recovery summaries', async () => {
    // Recovery summary classification
    const mkRec = (o: Partial<RangeInstanceRecord>) =>
      makeRangeInstanceFixture({
        id: 'r-1',
        name: '恢复',
        ownerUserId: null,
        templateId: 't',
        status: 'create_failed',
        ...o,
      });
    expect(
      buildRangeRecoverySummary({
        instance: mkRec({ errorSummary: 'No saleable ECS instance type found', lastJobId: 'j1' }),
        job: {
          id: 'j1',
          rangeInstanceId: 'r-1',
          jobType: 'create',
          topologySnapshot: null,
          status: 'failed',
          triggeredBy: 'admin',
          startedAt: null,
          finishedAt: null,
          retryCount: 0,
          errorSummary: 'No saleable ECS instance type found',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        steps: [],
      }),
    ).toMatchObject({ category: 'capacity', severity: 'warning', canRetry: true });
    expect(
      buildRangeRecoverySummary({
        instance: mkRec({ errorSummary: 'Missing required OpenTofu setting: ALICLOUD_ACCESS_KEY' }),
        job: null,
        steps: [],
      }),
    ).toMatchObject({ category: 'credentials', severity: 'critical', canRetry: false });

    // Save as new template for Alibaba & Tencent, strip secrets, preserve visual regions, replay idempotency & block mismatches
    for (const provider of ['alibaba_cloud', 'tencent_cloud'] as const) {
      const f = await createRangeDraftFixture(provider);
      await f.run(async () => {
        const regions = [
          {
            kind: 'manual',
            id: 'copy-area',
            title: '标注',
            color: '#247a51',
            borderStyle: 'dashed',
            fill: 'none',
            x: 12,
            y: 24,
            width: 200,
            height: 100,
          },
        ];
        await f.prisma.rangeInstance.update({
          where: { id: f.instance.id },
          data: { draftTopologyGraph: { ...f.instance.draftTopologyGraph, regions } as any },
        });
        const res = await f.service.saveAsNewTemplate(
          f.instance.id,
          { name: 'Copy', expectedDraftRevision: 1 },
          actor,
          'copy-1',
        );
        const copy = await getRangeTemplateByIdQuery(f.prisma, res.templateId as string);
        expect(copy).toMatchObject({
          name: 'Copy',
          ownerUserId: actor.id,
          visibility: 'private',
          revision: 1,
          cloudProvider: provider,
        });
        expect(copy?.currentDraftVersion?.topologyGraph?.regions).toEqual(regions);
        expect(JSON.stringify(copy)).not.toMatch(
          /Runtime-Password|Legacy-Password|vpc-original|i-original|runtimeCredentials|customPassword|i-annotated/,
        );
        expect(
          await f.service.saveAsNewTemplate(
            f.instance.id,
            { name: 'Copy', expectedDraftRevision: 1 },
            actor,
            'copy-1',
          ),
        ).toEqual(res);
        await expect(
          f.service.saveAsNewTemplate(
            f.instance.id,
            { name: 'Diff', expectedDraftRevision: 1 },
            actor,
            'copy-1',
          ),
        ).rejects.toThrow('another request');
      });
      await expect(
        runInCloudWorkspace({ ...baseScope, provider, cloudWorkspaceId: 'other-ws' }, () =>
          f.service.saveAsNewTemplate(
            f.instance.id,
            { name: 'Copy', expectedDraftRevision: 1 },
            { id: 'admin', role: 'admin' },
            'k',
          ),
        ),
      ).rejects.toThrow('not found');
    }

    // Teaching draft save/preview/copy/sync/apply & advanced draft protection
    const ft = await createRangeDraftFixture('alibaba_cloud', true);
    const op = { id: 'author', role: 'user' as const, permissions: ['range.template.write'] };
    const permit = {
      check: async () => ({
        scope: {
          classId: 'c',
          workspaceId: baseScope.cloudWorkspaceId,
          learnerId: actor.id,
          attemptId: 'round',
          paperItemId: 'item',
          deadline: ft.instance.expiresAt!.toISOString(),
        },
        source: {
          provider: baseScope.provider,
          cloudAccountUid: baseScope.accountUid,
          cloudAccountContextId: baseScope.cloudAccountContextId,
          nodes: [{ key: 'entry', imageSource: { assetId: ft.asset.id } }],
        },
      }),
      guard: () => async () => {},
      templateAuthor: async () => {},
    };
    const ranges = new RangeInstancesService(
      ft.prisma,
      new RangeTemplatesService(ft.prisma, ft.system as never, ft.adminTx),
      ft.system as never,
      {} as never,
      ft.worker as never,
      undefined,
      undefined,
      permit as never,
    );
    const call = (
      a: Parameters<typeof ranges.teachingDraft>[3],
      b?: Parameters<typeof ranges.teachingDraft>[4],
    ) => ranges.teachingDraft(op, baseScope.cloudWorkspaceId, ft.instance.id, a, b);
    const edits = teachingGraphFields(ft.instance.runtimeTopologyGraph!);
    edits.nodes[0].label = '更新后的 VPC';
    await call('save', { expectedDraftRevision: 1, graph: edits });
    const pv: any = await call('preview', { expectedDraftRevision: 2 });
    expect(JSON.stringify(pv)).not.toContain('Password!');
    const copyIn = {
      expectedDraftRevision: 2,
      expectedTemplateRevision: ft.source.revision,
      name: '教学副本',
      requestId: 'a1234567-abcd-4abc-9abc-123456789012',
    };
    await expect(call('copy', copyIn)).rejects.toThrow('无权使用所选镜像');
    await ft.run(() =>
      ft.prisma.platformImageAsset.update({ where: { id: ft.asset.id }, data: { visibility: 'platform' } }),
    );
    expect(await call('copy', copyIn)).toHaveProperty('templateId');
    expect(
      await call('sync', { expectedDraftRevision: 2, expectedTemplateRevision: ft.source.revision }),
    ).toMatchObject({ templateId: ft.source.id });
    expect(await call('apply', { expectedDraftRevision: 2, previewToken: pv.previewToken })).toHaveProperty(
      'jobId',
    );
    const adv = structuredClone(ft.instance.runtimeTopologyGraph!);
    (adv.nodes as any[])[2].initScript = 'private';
    await ft.run(() =>
      ft.prisma.rangeInstance.update({
        where: { id: ft.instance.id },
        data: { status: 'running', draftTopologyGraph: adv as any, draftRevision: 3 },
      }),
    );
    await expect(call('discard', { expectedDraftRevision: 3 })).rejects.toThrow();
    await expect(call('save', { expectedDraftRevision: 3, graph: edits })).rejects.toThrow();
  });

  it('handles retry views/guards, range launch batch receipts, and durable recovery intake', async () => {
    const { prisma, adminTx } = createPrismaStub();
    const dispatched: string[] = [];
    const svc = new RangeInstancesService(
      prisma,
      new RangeTemplatesService(prisma, undefined, adminTx),
      {} as never,
      { serialize: async <T>(h: () => Promise<T>) => h(), getPool: () => [], allocate: () => null } as never,
      { dispatch: (id: string) => dispatched.push(id) } as never,
    );

    await runInCloudWorkspace(
      { cloudWorkspaceId: 'ws-retry', provider: 'alibaba_cloud', accountUid: '1001' },
      async () => {
        const [runI, failC, failD, destI] = await Promise.all(
          (['running', 'create_failed', 'destroy_failed', 'destroyed'] as const).map((status) =>
            prisma.rangeInstance.create({ data: { name: status, status } }),
          ),
        );
        const active = await svc.list({ id: 'admin', role: 'admin' }, 'active', 'all');
        expect(active.map((r) => r.id)).toEqual(expect.arrayContaining([runI.id, failD.id]));
        expect(active.map((r) => r.id)).not.toContain(failC.id);
        const hist = await svc.list({ id: 'admin', role: 'admin' }, 'history', 'all');
        expect(hist.map((r) => r.id)).toEqual(expect.arrayContaining([failC.id, destI.id]));
      },
    );

    const draft = await prisma.rangeInstance.create({
      data: { name: 'd', templateId: 'm', status: 'draft' },
    });
    await expect(svc.triggerCreate(draft.id, 'admin')).rejects.toThrow('到期时间');
    await expect(
      svc.launch(
        { templateId: 'm', name: 'exp', expiresAt: '2020-01-01T00:00:00Z' },
        { id: 'u1', role: 'user' },
      ),
    ).rejects.toThrow('到期时间');

    const snap = await prisma.cloudImageSnapshot.create({
      data: {
        provider: 'alibaba_cloud',
        accountUid: null,
        accountScopeKey: '',
        regionId: 'cn-hangzhou',
        scope: 'custom',
        imageId: 'm-retry',
        sourceImageName: 'R',
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date(),
      },
    });
    const img = await collectPlatformImageAssetQuery(prisma, {
      snapshotId: snap.id,
      displayName: 'R',
      visibility: 'platform',
    });
    const tpl = await adminTx.createRangeTemplate({
      name: 'Retry',
      slug: 'retry-s',
      version: 'v1',
      modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      topologySpec: {
        vpcCidr: '10.90.0.0/16',
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.90.10.0/24', isPublicEntry: true },
        ],
        hosts: [
          {
            key: 'dmz-entry',
            name: 'E',
            zoneKey: 'dmz',
            role: 'entry',
            privateIp: '10.90.10.10',
            exposePublic: true,
          },
        ],
        publicEntry: { hostKey: 'dmz-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      topologyGraph: {
        schemaVersion: '2.0.0',
        nodes: [
          {
            id: 'dmz-entry',
            kind: 'ecs',
            label: 'dmz-entry',
            platformImageAssetId: img.id,
            image: img.displayName,
            imageName: img.displayName,
            imageId: img.imageId,
            imageStrategy: { mode: 'fixed', imageId: img.imageId },
          },
        ],
        edges: [],
      },
    });
    await adminTx.publishRangeTemplateToPlatform(tpl.id, tpl.revision);
    const failedInst = await prisma.rangeInstance.create({
      data: {
        name: '重试',
        templateId: tpl.id,
        status: 'create_failed',
        allocatedCidr: '10.90.0.0/16',
        expiresAt: new Date('2030-07-22T00:00:00Z'),
      },
    });
    const fj = await prisma.provisionJob.create({
      data: {
        rangeInstanceId: failedInst.id,
        jobType: 'create',
        triggeredBy: 'admin',
        status: 'failed',
        retryCount: 0,
      },
    });
    await prisma.rangeInstance.update({ where: { id: failedInst.id }, data: { lastJobId: fj.id } });
    const rj = await svc.triggerRetry(failedInst.id, 'admin');
    expect(rj).toMatchObject({ jobType: 'retry', status: 'pending', retryCount: 1 });
    await prisma.rangeInstance.update({ where: { id: failedInst.id }, data: { status: 'create_failed' } });
    await expect(svc.triggerDestroy(failedInst.id, 'admin')).rejects.toThrow('active operation');
    await prisma.provisionJob.update({
      where: { id: rj.id },
      data: { status: 'failed', finishedAt: new Date() },
    });
    const dj = await svc.triggerDestroy(failedInst.id, 'admin');
    expect(dispatched).toEqual([rj.id, dj.id]);

    // Launch batches from durable receipts
    const batch = '6c305d42-78f1-4f81-bdef-040c31f44586';
    const bScope = { cloudWorkspaceId: 'ws-b', provider: 'alibaba_cloud' as const, accountUid: 'a' };
    const mkInst = (i: number, o: Partial<RangeInstanceRecord> = {}) =>
      ({
        id: `range-${i}`,
        cloudWorkspaceId: bScope.cloudWorkspaceId,
        ownerUserId: 'owner-a',
        instanceMode: 'range',
        name: `批量靶场-${i}`,
        templateId: 't-a',
        status: 'running',
        ...o,
      }) as RangeInstanceRecord;
    const mkRec = (i: number, o: Partial<RangeLaunchReceipt> = {}) => ({
      cloudWorkspaceId: bScope.cloudWorkspaceId,
      actorUserId: 'owner-a',
      rangeInstanceId: `range-${i}`,
      idempotencyKey: `${batch}-${i}`,
      ...o,
    });
    const bm = rangeLaunchBatches([mkInst(1), mkInst(2, { status: 'destroyed' })], [mkRec(2), mkRec(1)]);
    expect(bm.get('range-1')).toMatchObject({ name: '批量靶场', index: 1, quantity: 2 });
    expect(bm.get('range-2')?.id).toBe(bm.get('range-1')?.id);
    expect(rangeLaunchBatches([mkInst(1), mkInst(2)], []).size).toBe(0);
    expect(rangeLaunchBatches([mkInst(1, { instanceMode: 'single' })], [mkRec(1)]).size).toBe(0);
    for (const bad of [
      { actorUserId: 'other' },
      { cloudWorkspaceId: 'other' },
      { idempotencyKey: `${batch}-0` },
      { idempotencyKey: 'arbitrary-1' },
    ]) {
      expect(rangeLaunchBatches([mkInst(1)], [mkRec(1, bad)]).size).toBe(0);
    }

    // Durable recovery intake replay & fencing
    await runInCloudWorkspace(
      { cloudWorkspaceId: 'rec-a', provider: 'alibaba_cloud', accountUid: '100001' },
      async () => {
        const s = createPrismaStub();
        const ctx = {
          user: { id: 'owner-a', username: 'owner-a', role: 'user' as const },
          source: 'web' as const,
          oauthClientId: 'platform-web',
        };
        const meta = { requestId: 'req', idempotencyKey: 'orig-key', confirmationId: null };
        const inst = await s.prisma.rangeInstance.create({
          data: { name: 'failed', instanceMode: 'range', status: 'create_failed', ownerUserId: 'owner-a' },
        });
        const ops = new OperationControlService(s.prisma, s.adminTx);
        const op = ops.prepareRangeRecoveryIntake(ctx, meta, inst.id, 'retry');
        const queue = async (intakeOperation: CreateIdempotentOperationInput) => {
          const j = await s.adminTx.queueRangeInstanceJob({
            rangeInstanceId: inst.id,
            jobType: 'retry',
            triggeredBy: 'owner-a',
            expectedStatus: 'create_failed',
            expectedOwnerUserId: 'owner-a',
            nextStatus: 'pending_create',
            intakeOperation,
          });
          if (!j) throw new ConflictException('changed');
          return j;
        };
        const jobId = await ops.executeRangeRecoveryIntake({
          context: ctx,
          metadata: meta,
          rangeInstanceId: inst.id,
          trigger: 'retry',
          execute: queue,
        });
        await s.prisma.provisionJob.update({ where: { id: jobId }, data: { status: 'failed' } });
        await s.prisma.rangeInstance.update({ where: { id: inst.id }, data: { status: 'create_failed' } });
        const val = jest.fn().mockRejectedValue(new BadRequestException('expired'));
        await expect(
          ops.executeRangeRecoveryIntake({
            context: ctx,
            metadata: meta,
            rangeInstanceId: inst.id,
            trigger: 'retry',
            execute: val,
          }),
        ).resolves.toBe(jobId);
        expect(val).not.toHaveBeenCalled();
        expect(await ops.readRangeRecoveryIntake(op)).toMatchObject({
          status: 'succeeded',
          result: { id: jobId },
        });
        await expect(
          ops.readRangeRecoveryIntake(ops.prepareRangeRecoveryIntake(ctx, meta, 'other-range', 'retry')),
        ).rejects.toBeInstanceOf(ConflictException);
      },
    );
  });

  it('enforces approved range update plan safety, host fact preservation, and web launch idempotency HTTP contracts', async () => {
    const mkPlanFixture = () => {
      const account = {
        provider: 'alibaba_cloud' as const,
        accountUid: 'owned-account',
        cloudAccountContextId: 'owned-context',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        accessKeyId: 'f',
        accessKeySecret: 'f',
      };
      const tags = {
        CloudProvider: 'alibaba_cloud',
        CloudAccountUid: account.accountUid,
        CloudAccountContextId: account.cloudAccountContextId,
        RangeInstanceId: 'range-owned',
        CreatedBy: 'cyber-range-platform',
        PlatformScope: 'user',
        PlatformUserId: 'owner',
      };
      const prior: Record<string, any> = {
        tags,
        region: account.defaultRegion,
        zone_id: account.defaultZoneId,
        resource_name_prefix: 'owned',
        vpc_cidr: '10.0.0.0/16',
        secondary_vpc_cidrs: [],
        network_zones: [{ key: 'main', cidr: '10.0.0.0/24', name: 'main' }],
        hosts: [
          {
            key: 'old',
            name: 'Old',
            zone_key: 'main',
            private_ip: '10.0.0.10',
            instance_type: 'original-type',
            image_id: 'original-image',
            system_disk_size: 50,
            system_disk_type: 'CLOUD_PREMIUM',
            user_data: 'original bytes',
            terminate_at: '2026-12-10T00:00:00Z',
            creation_intent_id: 'old-intent',
          },
        ],
        host_passwords: { old: 'Original123!' },
        host_network_interfaces: [
          {
            host_key: 'old',
            interfaces: [{ nic_id: 'nic-main', device_index: 0, zone_key: 'main', private_ip: '10.0.0.10' }],
          },
        ],
        network_interfaces: [
          {
            key: 'old-0',
            host_key: 'old',
            device_index: 0,
            zone_key: 'main',
            private_ip: '10.0.0.10',
            secondary_ips: [],
          },
        ],
        security_group_rules: [],
        acls: [],
        nat_gateways: [],
        eips: [],
        snat_entries: [],
        dnat_entries: [],
        system_disk_size: 50,
        system_disk_category: 'cloud_essd',
        image_id: 'original-image',
        instance_type: 'original-type',
      };
      const names: Array<[string, string, string | null, string]> = [
        ['alicloud_vpc', 'range', null, 'vpc-owned'],
        ['alicloud_vswitch', 'zones', 'main', 'vsw-owned'],
        ['alicloud_instance', 'hosts', 'old', 'i-owned'],
        ['alicloud_security_group', 'hosts', 'old', 'sg-owned'],
      ];
      const state: WorkspaceState = {
        lineage: 'owned-lineage',
        serial: 1,
        instances: names.map(([type, name, key, id]) => ({
          address: `module.range.${type}.${name}${key === null ? '' : `[${JSON.stringify(key)}]`}`,
          type,
          module: 'module.range',
          tainted: false,
          attributes: {
            id,
            tags,
            ...(type.includes('instance')
              ? {
                  availability_zone: account.defaultZoneId,
                  image_id: 'original-image',
                  instance_type: 'original-type',
                  private_ip: '10.0.0.10',
                  system_disk_size: 50,
                  user_data: 'original bytes',
                }
              : {}),
          },
        })),
      };
      const plan: any = {
        format_version: '1.2',
        terraform_version: '1.13.1',
        errored: false,
        complete: true,
        planned_values: {
          root_module: {
            child_modules: [
              {
                address: 'module.range',
                resources: state.instances.map((r) => ({
                  address: r.address,
                  type: r.type,
                  mode: 'managed',
                })),
              },
            ],
          },
        },
        resource_changes: state.instances.map((r) => ({
          address: r.address,
          type: r.type,
          mode: 'managed',
          change: {
            actions: ['no-op'],
            before: structuredClone(r.attributes),
            after: structuredClone(r.attributes),
            after_unknown: {},
          },
        })),
      };
      const approval: RangeChangeApproval = {
        version: 1,
        addedHostKeys: [],
        deletedHostKeys: [],
        runtimeIdentityDigest: 'a'.repeat(43),
        topologyDigest: 'b'.repeat(43),
        allowDnatRemoval: false,
        allowSnatRemoval: false,
      };
      const knownResourceSummary = {
        mode: 'opentofu' as const,
        executionContext: {
          provider: 'alibaba_cloud' as const,
          cloudAccountUid: account.accountUid,
          cloudAccountContextId: account.cloudAccountContextId,
          regionId: account.defaultRegion,
          zoneId: account.defaultZoneId,
        },
        vpcId: 'vpc-owned',
        subnetIds: { main: 'vsw-owned' },
        hostIds: { old: 'i-owned' },
        securityGroupIds: { old: 'sg-owned' },
        natGatewayIds: {},
        eipAllocationIds: {},
        dnatEntryIds: {},
      };
      return {
        plan,
        state,
        priorVariables: prior,
        nextVariables: structuredClone(prior),
        approval,
        account,
        rangeInstanceId: 'range-owned',
        billingTags: tags,
        knownResourceSummary,
      };
    };
    const vm = (f: ReturnType<typeof mkPlanFixture>) =>
      f.plan.resource_changes.find((r: any) => r.type.endsWith('_instance'));

    expect(() => assertApprovedRangeUpdatePlan(mkPlanFixture())).not.toThrow();
    for (const field of [
      'image_id',
      'instance_type',
      'system_disk_size',
      'private_ip',
      'user_data',
      'password',
      'availability_zone',
    ]) {
      const f = mkPlanFixture();
      vm(f).change.actions = ['update'];
      vm(f).change.after[field] = 'changed';
      expect(() => assertApprovedRangeUpdatePlan(f)).toThrow('existing host configuration');
    }
    for (const actions of [['delete', 'create'], ['create', 'delete'], ['create'], ['delete']]) {
      const f = mkPlanFixture();
      vm(f).change.actions = actions;
      expect(() => assertApprovedRangeUpdatePlan(f)).toThrow();
    }
    const fInv = mkPlanFixture();
    fInv.knownResourceSummary.hostIds.old = 'i-other';
    expect(() => assertApprovedRangeUpdatePlan(fInv)).toThrow('platform inventory');
    const fVsw = mkPlanFixture();
    fVsw.plan.resource_changes.find((r: any) => r.type === 'alicloud_vswitch').change.actions = [
      'delete',
      'create',
    ];
    expect(() => assertApprovedRangeUpdatePlan(fVsw)).toThrow('replacement');

    // Preserves deployed host facts & rejects movement/drift
    const fPres = mkPlanFixture();
    fPres.nextVariables.hosts[0] = {
      ...fPres.nextVariables.hosts[0],
      image_id: 'new',
      instance_type: 'new',
      system_disk_size: 200,
      user_data: 'new',
      creation_intent_id: 'new',
    };
    fPres.nextVariables.host_passwords.old = 'New123!';
    fPres.nextVariables.zone_id = 'new-zone';
    fPres.nextVariables.hosts.push({ ...fPres.nextVariables.hosts[0], key: 'new', private_ip: '10.0.0.20' });
    const preserved = preserveDeployedRangeHostFacts(
      fPres.state,
      fPres.priorVariables,
      fPres.nextVariables,
      fPres.account,
    );
    expect(preserved.hosts[0]).toEqual(fPres.priorVariables.hosts[0]);
    expect(preserved.hosts[1].system_disk_size).toBe(200);
    expect(preserved.zone_id).toBe(fPres.account.defaultZoneId);

    // Only newly added host queries capacity & instance types
    const capSpy = jest
      .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
      .mockResolvedValue({ imageId: 'img-new', minimumSystemDiskSize: 40, requestId: 'c' });
    const fAdd = mkPlanFixture();
    const resolver = jest.fn(async () => 'ecs.new');
    const prov = new OpenTofuRangeProvisioner({
      enableZoneScheduling: false,
      availableInstanceTypeResolver: resolver,
      env: { OPENTOFU_INSTANCE_TYPE: 'auto' },
    });
    fAdd.account.defaultZoneId = 'cn-hangzhou-a';
    const vars = await (prov as any).buildVariables(
      {
        rangeInstanceId: 'range-owned',
        templateModulePath: 'infra/module',
        allocatedCidr: null,
        runtimeConfig: fAdd.account,
        topologySpec: {
          vpcCidr: '10.0.0.0/16',
          networkZones: [{ key: 'main', name: 'M', purpose: 'internal', cidr: '10.0.0.0/24' }],
          hosts: [
            { key: 'old', name: 'Old', zoneKey: 'main', role: 'entry', privateIp: '10.0.0.10' },
            { key: 'new', name: 'New', zoneKey: 'main', role: 'server', privateIp: '10.0.0.20' },
          ],
          publicEntry: { hostKey: 'old', protocols: [] },
        },
        topologyGraph: {
          nodes: [
            { id: 'old', kind: 'ecs', cpu: 2, memory: 4, imageId: 'img-old' },
            { id: 'new', kind: 'ecs', cpu: 2, memory: 4, imageId: 'img-new' },
          ],
        },
        runtimeCredentials: { old: { password: 'Original123!' }, new: { password: 'New123!' } },
      },
      { requireRuntimePasswords: true, priorState: fAdd.state, priorVariables: fAdd.priorVariables },
    );
    expect([capSpy.mock.calls.length, resolver.mock.calls.length, vars.zone_id]).toEqual([
      1,
      1,
      'cn-hangzhou-h',
    ]);

    // Network-only state refused when host inventory exists
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'missing-host-state-'));
    try {
      const ws = path.join(dir, 'range-owned');
      await fs.mkdir(ws);
      await fs.writeFile(
        path.join(ws, 'terraform.tfstate'),
        JSON.stringify({
          version: 4,
          lineage: 'l',
          serial: 2,
          resources: [
            {
              module: 'module.range',
              mode: 'managed',
              type: 'alicloud_vpc',
              name: 'range',
              instances: [{ attributes: { id: 'vpc-owned', tags: fPres.billingTags } }],
            },
          ],
        }),
      );
      await expect(
        (
          new OpenTofuRangeProvisioner({
            projectRootDir: path.resolve(__dirname, '../../..'),
            workspacesRootDir: dir,
            runner: { init: jest.fn(), plan: jest.fn(), apply: jest.fn(), destroy: jest.fn() } as any,
            env: {},
          }) as any
        ).prepareWorkspace(
          {
            rangeInstanceId: 'range-owned',
            templateModulePath: 'infra/opentofu/modules/alicloud-enterprise-range',
            runtimeConfig: fPres.account,
            knownResourceSummary: fPres.knownResourceSummary,
            requirePersistedState: true,
          },
          { preserveWorkspaceState: true, requireRuntimePasswords: true },
        ),
      ).rejects.toThrow('Original host state is missing');
      await expect(assertWorkspaceCanApply(ws, true)).resolves.toMatchObject({ lineage: 'l' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    // Web launch HTTP idempotency for ranges & instances
    for (const kind of ['ranges', 'instances'] as const) {
      const stub = createPrismaStub();
      const ws = {
        cloudWorkspaceId: 'workspace-a',
        provider: 'alibaba_cloud' as const,
        accountUid: 'account-a',
      };
      const launch = jest
        .fn()
        .mockResolvedValue(
          kind === 'ranges'
            ? {
                id: 'range-a',
                lastJobId: 'job-a',
                status: 'pending_create',
                runtimeCredentials: { host: { password: 'secret' } },
              }
            : {
                batch: { id: 'batch-a' },
                instances: [{ id: 'm-a', runtimeCredentials: { host: { password: 'secret' } } }],
              },
        );
      const mod = await Test.createTestingModule({
        controllers: [RangesController, SingleInstancesController],
        providers: [
          { provide: RangeInstancesService, useValue: { launch } },
          { provide: SingleInstancesService, useValue: { launch } },
          { provide: RangeInstanceNodeActionsService, useValue: {} },
          { provide: SingleInstanceNetworkService, useValue: {} },
          {
            provide: OperationControlService,
            useValue: new OperationControlService(stub.prisma, stub.adminTx),
          },
        ],
      })
        .overrideGuard(AdminAuthGuard)
        .useValue({
          canActivate(c: any) {
            const r = c.switchToHttp().getRequest();
            r.adminUser = { id: r.headers['x-test-user'] ?? 'alice', role: 'user' };
            r.authContext = { user: r.adminUser, source: 'web', oauthClientId: 'platform-web' };
            return true;
          },
        })
        .compile();
      const app = mod.createNestApplication();
      app.use((r: any, _res: any, next: () => void) =>
        runInCloudWorkspace(
          { ...ws, cloudWorkspaceId: r.headers['x-test-workspace'] ?? ws.cloudWorkspaceId },
          next,
        ),
      );
      await app.init();
      try {
        const post = (k = 'stable') =>
          request(app.getHttpServer()).post(`/admin/${kind}/launch`).set('x-idempotency-key', k);
        await request(app.getHttpServer()).post(`/admin/${kind}/launch`).send({ name: 'x' }).expect(400);
        const first = await post().send({ name: 'same', quantity: 2 }).expect(201);
        expect((await post().send({ name: 'same', quantity: 2 }).expect(201)).body).toEqual(first.body);
        await post().send({ name: 'same', quantity: 50 }).expect(409);
        await post().set('x-test-user', 'bob').send({ name: 'same', quantity: 2 }).expect(201);
        await post().set('x-test-workspace', 'workspace-b').send({ name: 'same', quantity: 2 }).expect(201);
        expect(launch).toHaveBeenCalledTimes(3);

        // 1) Simultaneous in-flight duplicate HTTP launch -> 409 OPERATION_IN_PROGRESS
        launch.mockClear();
        let finishInFlight!: (value: unknown) => void;
        let startedInFlight!: () => void;
        const executing = new Promise<void>((resolve) => {
          startedInFlight = resolve;
        });
        launch.mockImplementationOnce(() => {
          startedInFlight();
          return new Promise((resolve) => {
            finishInFlight = resolve;
          });
        });
        const firstInFlight = post('in-flight')
          .send({ name: 'same', quantity: 2 })
          .then((response) => response);
        await executing;
        const concurrent = await post('in-flight').send({ name: 'same', quantity: 2 }).expect(409);
        expect(concurrent.body.code).toBe('OPERATION_IN_PROGRESS');
        finishInFlight({ id: 'accepted-a', status: 'pending_create' });
        expect((await firstInFlight).status).toBe(201);
        await post('in-flight').send({ name: 'same', quantity: 2 }).expect(201);
        expect(launch).toHaveBeenCalledTimes(1);

        // 2) Service exception with unknown outcome -> 500, then retry -> 409 with launch called once
        launch.mockClear();
        launch.mockRejectedValueOnce(new Error('response lost after intake'));
        await post('unknown-err').send({ name: 'same', quantity: 2 }).expect(500);
        await post('unknown-err').send({ name: 'same', quantity: 2 }).expect(409);
        expect(launch).toHaveBeenCalledTimes(1);

        // 3) Audit write failure after resource intake -> 500, then retry replays 201 receipt with launch called once
        launch.mockClear();
        const append = stub.prisma.operationAuditEvent.create;
        const auditSpy = jest
          .spyOn(stub.prisma.operationAuditEvent, 'create')
          .mockImplementationOnce(append as any)
          .mockRejectedValueOnce(new Error('audit persistence unavailable after intake'));
        try {
          await post('audit-err').send({ name: 'same', quantity: 2 }).expect(500);
          const replayed = await post('audit-err').send({ name: 'same', quantity: 2 }).expect(201);
          expect(kind === 'ranges' ? replayed.body.id : replayed.body.batch.id).toBe(
            kind === 'ranges' ? 'range-a' : 'batch-a',
          );
          expect(launch).toHaveBeenCalledTimes(1);
        } finally {
          auditSpy.mockRestore();
        }
      } finally {
        await app.close();
      }
    }
  });
});
