import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compileTemplateTopology } from '@aliyun-cyber-range/scenario-runtime/compiled';

import type { ProvisionJobTopologySnapshot } from '../src/admin/admin-record.types';
import { PackedImagesService } from '../src/admin/packed-images.service';
import { ProvisionJobsService } from '../src/admin/provision-jobs.service';
import { RangeInstanceNodeActionsService } from '../src/admin/range-instance-node-actions.service';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { collectPlatformImageAssetQuery, getRangeTemplateByIdQuery } from '../src/database/admin-queries';
import {
  AdminTransactionsService,
  rangeInstanceUpdateData,
} from '../src/database/admin-transactions.service';
import { PrismaService } from '../src/database/prisma.service';
import { CidrPoolService } from '../src/provisioning/cidr-pool.service';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { desiredResources } from '../src/provisioning/range-update-plan-safety';
import { rangeTemplatePayload } from './support/range-api-fixture';

jest.setTimeout(30_000);
const rangePrefixes: Record<string, string> = {
  alicloud_instance: 'i',
  alicloud_vpc: 'vpc',
  alicloud_vswitch: 'vsw',
  alicloud_security_group: 'sg',
  alicloud_network_interface: 'eni',
  alicloud_network_interface_attachment: 'eniattach',
  alicloud_security_group_rule: 'sgr',
  alicloud_network_acl: 'nacl',
  alicloud_nat_gateway: 'ngw',
  alicloud_eip_address: 'eip',
  alicloud_eip_association: 'eipassoc',
  alicloud_vpc_ipv4_cidr_block: 'vpcblock',
  alicloud_snat_entry: 'snat',
  alicloud_forward_entry: 'fwd',
};
const taggableTypes = new Set([
  'alicloud_vpc',
  'alicloud_vswitch',
  'alicloud_network_acl',
  'alicloud_security_group',
  'alicloud_instance',
  'alicloud_network_interface',
  'alicloud_nat_gateway',
  'alicloud_eip_address',
]);
const resourceKeyOf = (addr: string) => {
  const m = addr.match(/\[("(?:[^"\\]|\\.)*")\]$/);
  return m ? String(JSON.parse(m[1])) : null;
};
const resourceIdOf = (wsId: string, addr: string, type: string) =>
  `${rangePrefixes[type] ?? 'res'}-${wsId}${(resourceKeyOf(addr) ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
const wsResources = (wsId: string, vars: any) =>
  [...desiredResources(vars, false).entries()].map(([address, def]) => ({
    address,
    type: def.type,
    kind: def.kind,
    id: resourceIdOf(wsId, address, def.type),
  }));
const resAttrs = (vars: any, r: { type: string; id: string }) =>
  taggableTypes.has(r.type)
    ? {
        id: r.id,
        ...(r.type === 'alicloud_instance' ? { availability_zone: vars.zone_id } : {}),
        tags: { ...vars.tags },
      }
    : { id: r.id };
const metadata = {
  name: 'Two-node concurrency fixture',
  slug: 'two-node-concurrency',
  version: 'v1',
  cloudProvider: 'alibaba_cloud' as const,
  iacType: 'opentofu' as const,
  modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
  primaryVpcCidr: '10.0.0.0/16',
  description: 'Range owner isolation fixture',
  defaultRegion: 'cn-hangzhou',
  defaultZoneId: 'cn-hangzhou-h',
};

(process.env.DATABASE_URL ? describe : describe.skip)(
  'PostgreSQL multi-user range lifecycle isolation',
  () => {
    let prisma: PrismaService,
      adminTx: AdminTransactionsService,
      root: string,
      config: any,
      alice: any,
      bob: any,
      asset: any;
    let service: RangeInstancesService,
      templates: RangeTemplatesService,
      provisioner: OpenTofuRangeProvisioner,
      workers: ProvisioningWorkerService[];
    let apply: jest.Mock, cloudCalls: Array<{ action: string; instanceId: string | null }>;

    const writeState = async (dir: string, vars: any) => {
      const grouped = new Map<string, any>();
      for (const r of wsResources(path.basename(dir), vars)) {
        const m = r.address.match(
          /^(module\.[a-z0-9_]+)\.([a-z0-9_]+)\.([A-Za-z0-9_]+)(?:\[("(?:[^"\\]|\\.)*")\])?$/,
        )!;
        const [, mod, type, name, idx] = m,
          k = `${mod}.${type}.${name}`;
        const g = grouped.get(k) ?? { module: mod, type, name, mode: 'managed', instances: [] };
        g.instances.push({
          ...(idx === undefined ? {} : { index_key: JSON.parse(idx) }),
          attributes: resAttrs(vars, r),
        });
        grouped.set(k, g);
      }
      await fs.writeFile(
        path.join(dir, 'terraform.tfstate'),
        JSON.stringify({ version: 4, lineage: 'test-lineage', serial: 1, resources: [...grouped.values()] }),
      );
    };
    const stateAttrs = async (dir: string) => {
      try {
        const s = JSON.parse(await fs.readFile(path.join(dir, 'terraform.tfstate'), 'utf8'));
        return new Map<string, Record<string, any>>(
          (s?.resources ?? []).flatMap((r: any) =>
            r.instances.map((i: any) => [
              `${r.module ? `${r.module}.` : ''}${r.type}.${r.name}${i.index_key === undefined ? '' : `[${JSON.stringify(i.index_key)}]`}`,
              i.attributes,
            ]),
          ),
        );
      } catch {
        return new Map();
      }
    };

    beforeAll(async () => {
      prisma = new PrismaService();
      await prisma.$connect();
      adminTx = new AdminTransactionsService(prisma);
    });
    afterAll(async () => {
      await prisma.$disconnect();
    });

    beforeEach(async () => {
      const suf = randomUUID();
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'range-owner-iso-'));
      alice = await prisma.platformUser.create({
        data: {
          id: `alice-${suf}`,
          username: `alice-${suf}`,
          loginUsername: `alice-${suf}`,
          passwordHash: 'h',
          role: 'user',
        },
      });
      bob = await prisma.platformUser.create({
        data: {
          id: `bob-${suf}`,
          username: `bob-${suf}`,
          loginUsername: `bob-${suf}`,
          passwordHash: 'h',
          role: 'user',
        },
      });
      const imgId = `m-fixture${suf.replaceAll('-', '')}`;
      await adminTx.upsertImageSnapshots({
        provider: 'alibaba_cloud',
        accountUid: 'test-account',
        regionId: 'cn-hangzhou',
        scope: 'public',
        snapshots: [
          {
            imageId: imgId,
            sourceImageName: 'Fixture Linux',
            osType: 'linux',
            status: 'Available',
            isAvailable: true,
            lastSyncedAt: new Date(),
          },
        ],
      });
      const [snap] = await prisma.cloudImageSnapshot.findMany({ where: { imageId: imgId } });
      asset = await collectPlatformImageAssetQuery(prisma, {
        snapshotId: snap!.id,
        displayName: 'Fixture Linux',
        ownerUserId: alice.id,
        visibility: 'platform',
      });
      const execCtx = async () => ({
        provider: 'alibaba_cloud',
        accessKeyId: 'test-ak',
        accessKeySecret: 'test-sk',
        defaultRegion: 'cn-hangzhou',
        defaultZoneId: 'cn-hangzhou-h',
        accountUid: 'test-account',
        accountUidResolved: true,
        cloudAccountContextId: 'fixture-context',
      });
      config = {
        getSnapshot: execCtx,
        getExecutionAccountContext: execCtx,
        getAccountContext: execCtx,
        getAccountContextById: execCtx,
      };
      cloudCalls = [];
      const cloudTags = new Map<string, Record<string, string>>();
      jest.spyOn(globalThis, 'fetch').mockImplementation(async (u) => {
        const q = new URL(String(u)).searchParams,
          act = q.get('Action')!;
        cloudCalls.push({ action: act, instanceId: q.get('InstanceId') });
        if (act === 'DescribeImages')
          return new Response(
            JSON.stringify({
              RequestId: 'r',
              TotalCount: 1,
              Images: { Image: [{ ImageId: q.get('ImageId'), Status: 'Available', Size: 40 }] },
            }),
            { status: 200 },
          );
        if (act === 'DescribeVpcAttribute')
          return new Response(JSON.stringify({ RequestId: 'r', Code: 'InvalidVpcId.NotFound' }), {
            status: 404,
          });
        if (act === 'DescribeInstances') {
          const ids = JSON.parse(q.get('InstanceIds') ?? '[]') as string[];
          return {
            ok: true,
            json: async () => ({
              RequestId: 'r',
              PageSize: 100,
              PageNumber: 1,
              TotalCount: ids.filter((x) => cloudTags.has(x)).length,
              Instances: {
                Instance: ids.flatMap((x) =>
                  cloudTags.has(x)
                    ? [
                        {
                          InstanceId: x,
                          Status: 'Running',
                          Tags: {
                            Tag: Object.entries(cloudTags.get(x)!).map(([TagKey, TagValue]) => ({
                              TagKey,
                              TagValue,
                            })),
                          },
                        },
                      ]
                    : [],
                ),
              },
            }),
          } as Response;
        }
        if (act === 'DescribeDisks') {
          const reqD = q.has('DiskIds') ? (JSON.parse(q.get('DiskIds')!) as string[]) : null;
          const disks = [...cloudTags]
            .flatMap(([instId, t]) =>
              ['system', 'data'].map((type) => ({
                DiskId: `d-${instId.slice(2)}-${type}`,
                InstanceId: instId,
                Type: type,
                DeleteWithInstance: true,
                Tags: { Tag: Object.entries(t).map(([TagKey, TagValue]) => ({ TagKey, TagValue })) },
              })),
            )
            .filter((d) => (reqD ? reqD.includes(d.DiskId) : d.InstanceId === q.get('InstanceId')));
          return {
            ok: true,
            json: async () => ({
              RequestId: 'r',
              PageSize: 100,
              PageNumber: 1,
              TotalCount: disks.length,
              Disks: { Disk: disks },
            }),
          } as Response;
        }
        return {
          ok: true,
          json: async () => ({
            RequestId: 'r',
            PageSize: 100,
            PageNumber: 1,
            TotalCount: 0,
            Disks: { Disk: [] },
            Instances: { Instance: [] },
            Vpcs: { Vpc: [] },
            VSwitches: { VSwitch: [] },
            NatGateways: { NatGateway: [] },
            EipAddresses: { EipAddress: [] },
            NetworkInterfaceSets: { NetworkInterfaceSet: [] },
            SecurityGroups: { SecurityGroup: [] },
            NetworkAcls: { NetworkAcl: [] },
            SnatTableEntries: { SnatTableEntry: [] },
            ForwardTableEntries: { ForwardTableEntry: [] },
            VncUrl: 'mock-vnc',
          }),
        } as Response;
      });
      apply = jest.fn(async ({ workspaceDir }: { workspaceDir: string }) => {
        await writeState(
          workspaceDir,
          JSON.parse(await fs.readFile(path.join(workspaceDir, 'range.auto.tfvars.json'), 'utf8')),
        );
        return { stdout: 'ok', stderr: '' };
      });
      const runner: any = {
        init: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
        validate: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
        plan: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
        apply,
        showPlan: jest.fn(async ({ workspaceDir }: { workspaceDir: string }) => {
          const vars = JSON.parse(
            await fs.readFile(path.join(workspaceDir, 'range.auto.tfvars.json'), 'utf8'),
          );
          const rs = wsResources(path.basename(workspaceDir), vars),
            planned = new Set(rs.map((r) => r.address)),
            actual = await stateAttrs(workspaceDir);
          return {
            format_version: '1.2',
            terraform_version: '1.13.1',
            errored: false,
            complete: true,
            planned_values: {
              root_module: {
                child_modules: [
                  {
                    address: 'module.range',
                    resources: rs.map((r) => ({ address: r.address, type: r.type, mode: 'managed' })),
                  },
                ],
              },
            },
            resource_changes: [
              ...rs.map((r) => {
                const ex = actual.get(r.address),
                  cr = !ex && r.kind === 'host';
                return {
                  address: r.address,
                  type: r.type,
                  mode: 'managed',
                  change: {
                    actions: ex ? ['no-op'] : cr ? ['create'] : ['no-op'],
                    before: ex ? { ...ex } : null,
                    after: {
                      ...resAttrs(vars, r),
                      ...(taggableTypes.has(r.type) ? { tags: { ...vars.tags } } : {}),
                    },
                    after_unknown: cr ? { id: true } : {},
                  },
                };
              }),
              ...[...actual.keys()]
                .filter((a) => !planned.has(a))
                .map((a) => ({
                  address: a,
                  type: String(a.split('.')[2] ?? 'res'),
                  mode: 'managed',
                  change: { actions: ['delete'], before: { ...actual.get(a) }, after: null },
                })),
            ],
          };
        }),
        output: jest.fn(async ({ workspaceDir }: { workspaceDir: string }) => {
          const id = path.basename(workspaceDir),
            vars = JSON.parse(await fs.readFile(path.join(workspaceDir, 'range.auto.tfvars.json'), 'utf8')),
            rs = wsResources(id, vars);
          for (const r of rs.filter((x) => x.type === 'alicloud_instance'))
            cloudTags.set(r.id, { ...vars.tags, AccessKeySecret: 'ignored-secret-tag' });
          const byT = (t: string) =>
            Object.fromEntries(
              rs.filter((x) => x.type === t).map((x) => [resourceKeyOf(x.address) ?? x.address, x.id]),
            );
          return {
            public_entry: {
              value: {
                host_role: 'entry',
                public_ip: `mock-${id}`,
                private_ip: vars.hosts[0].private_ip,
                ssh: null,
              },
            },
            resource_summary: {
              value: {
                vpc_id: rs.find((x) => x.type === 'alicloud_vpc')?.id,
                subnet_ids: byT('alicloud_vswitch'),
                host_ids: byT('alicloud_instance'),
                security_group_ids: byT('alicloud_security_group'),
                network_acl_ids: byT('alicloud_network_acl'),
                secondary_network_interface_ids: byT('alicloud_network_interface'),
                nat_gateway_ids: byT('alicloud_nat_gateway'),
                eip_allocation_ids: byT('alicloud_eip_address'),
                snat_entry_ids: byT('alicloud_snat_entry'),
                dnat_entry_ids: byT('alicloud_forward_entry'),
              },
            },
          };
        }),
        destroy: jest.fn(async ({ workspaceDir }: { workspaceDir: string }) => {
          const id = path.basename(workspaceDir);
          for (const k of cloudTags.keys()) if (k.startsWith(`i-${id}`)) cloudTags.delete(k);
          await fs.writeFile(
            path.join(workspaceDir, 'terraform.tfstate'),
            JSON.stringify({ version: 4, lineage: 'test-lineage', serial: 1, resources: [] }),
          );
          return { stdout: 'ok', stderr: '' };
        }),
      };
      provisioner = new OpenTofuRangeProvisioner({
        runner,
        projectRootDir: path.resolve(__dirname, '../../..'),
        workspacesRootDir: root,
        env: { OPENTOFU_INSTANCE_TYPE: 'ecs.mock.large' },
        availableImageIdResolver: async () => asset.imageId,
      });
      workers = [0, 1].map(() => new ProvisioningWorkerService(prisma, provisioner, config));
      templates = new RangeTemplatesService(prisma, config, adminTx);
      service = new RangeInstancesService(prisma, templates, config, new CidrPoolService(), workers[0]);
    });

    afterEach(async () => {
      jest.restoreAllMocks();
      await fs.rm(root, { recursive: true, force: true });
    });

    function graph() {
      const draft: any = rangeTemplatePayload(asset, metadata.name, metadata.primaryVpcCidr).topologyGraph;
      const entry = draft.nodes.find((n: any) => n.kind === 'ecs'),
        dmz = draft.nodes.find((n: any) => n.kind === 'switch');
      dmz.nat.dnatMappings[0].externalPort = 8080;
      dmz.nat.dnatMappings[0].internalPort = 80;
      const rules = [
        {
          key: 'internal',
          direction: 'ingress',
          policy: 'accept',
          protocol: 'all',
          portRange: '-1/-1',
          sourceCidr: '10.0.0.0/16',
          priority: 10,
        },
      ];
      entry.cpu = 2;
      entry.memory = 4;
      entry.nics[0].securityGroupRulesMode = 'custom';
      entry.nics[0].securityGroupRules = [
        {
          key: 'entry-http',
          direction: 'ingress',
          policy: 'accept',
          protocol: 'tcp',
          portRange: '80/80',
          sourceCidr: '198.51.100.20/32',
          priority: 10,
        },
      ];
      entry.nics.push({
        id: 'entry-office',
        switchId: 'switch-office',
        privateIp: '10.0.20.10',
        secondaryIps: [],
        securityGroupRulesMode: 'custom',
        securityGroupRules: rules.map((r) => ({ ...r, key: 'entry-office-internal' })),
      });
      const backend = structuredClone(entry);
      Object.assign(backend, {
        id: 'office-backend',
        label: 'Backend',
        role: 'backend',
        zoneKey: 'office',
        privateIp: '10.0.20.20',
        exposePublic: false,
        nics: [
          {
            id: 'backend-office',
            switchId: 'switch-office',
            privateIp: '10.0.20.20',
            secondaryIps: [],
            securityGroupRulesMode: 'custom',
            securityGroupRules: rules.map((r) => ({ ...r, key: 'backend-office-internal' })),
          },
        ],
      });
      draft.nodes.push(
        {
          id: 'switch-office',
          kind: 'switch',
          label: 'Office',
          zoneKey: 'office',
          cidr: '10.0.20.0/24',
          purpose: 'private',
          aclRules: [
            {
              key: 'office-in',
              direction: 'inbound',
              policy: 'allow',
              protocol: 'all',
              portRange: '-1/-1',
              sourceCidr: '10.0.0.0/16',
              priority: 10,
            },
            {
              key: 'office-out',
              direction: 'outbound',
              policy: 'allow',
              protocol: 'all',
              portRange: '-1/-1',
              sourceCidr: '0.0.0.0/0',
              priority: 10,
            },
          ],
          nat: { snatEnabled: true, dnatMappings: [] },
        },
        backend,
      );
      draft.edges.push(
        { id: 'router-office', fromNodeId: 'router-main', toNodeId: 'switch-office', relationType: 'manual' },
        { id: 'office-entry', fromNodeId: 'switch-office', toNodeId: entry.id, relationType: 'manual' },
        { id: 'office-backend', fromNodeId: 'switch-office', toNodeId: backend.id, relationType: 'manual' },
      );
      return draft;
    }
    const compile = (d: any, extra = {}) =>
      JSON.parse(JSON.stringify(compileTemplateTopology(d, { ...metadata, ...extra })));
    const draftIn = (c: any, expectedDraftRevision = 0) => ({
      expectedDraftRevision,
      draftTopologyGraph: c.topologyGraph,
      draftTopologySpec: c.topologySpec,
      draftScenarioTemplateSpec: c.scenarioTemplateSpec,
      draftCompiledProvisionSpec: c.compiledProvisionSpec,
    });
    async function sharedTemplate() {
      const t = await adminTx.createRangeTemplate({
        ...compile(graph()),
        ...metadata,
        slug: `range-${randomUUID()}`,
        ownerUserId: alice.id,
      });
      await templates.publishToPlatform(t.id, t.revision, alice);
      return t;
    }
    async function launchBoth() {
      const template = await sharedTemplate(),
        expiresAt = new Date(Date.now() + 3600_000).toISOString();
      const [a, b] = await Promise.all([
        service.launch({ templateId: template.id, name: 'Alice', expiresAt }, alice),
        service.launch({ templateId: template.id, name: 'Bob', expiresAt }, bob),
      ]);
      await Promise.all([workers[0].process(a.lastJobId!), workers[1].process(b.lastJobId!)]);
      return {
        template,
        a: (await prisma.rangeInstance.findUnique({ where: { id: a.id } })) as any,
        b: (await prisma.rangeInstance.findUnique({ where: { id: b.id } })) as any,
      };
    }

    it('isolates concurrent Alice/Bob 2-ECS ranges, outputs, billing tags, controls, ledgers & freezes launch graphs', async () => {
      const { a, b, template } = await launchBoth();
      expect([a.status, b.status]).toEqual(['running', 'running']);
      const aVars = JSON.parse(await fs.readFile(path.join(root, a.id, 'range.auto.tfvars.json'), 'utf8'));
      const bVars = JSON.parse(await fs.readFile(path.join(root, b.id, 'range.auto.tfvars.json'), 'utf8'));
      expect([aVars.hosts.length, aVars.nat_gateways.length, aVars.eips.length, aVars.acls.length]).toEqual([
        2, 1, 2, 2,
      ]);
      expect([aVars.tags.PlatformUserId, bVars.tags.PlatformUserId]).toEqual([alice.id, bob.id]);
      expect(a.runtimeCredentials!['dmz-entry'].password).not.toBe(
        b.runtimeCredentials!['dmz-entry'].password,
      );
      const facts = await service.getById(a.id, alice);
      expect(facts).toMatchObject({
        nodeBillingTags: { 'dmz-entry': { PlatformUserId: alice.id, RangeInstanceId: a.id } },
      });
      expect(JSON.stringify(facts)).not.toContain('ignored-secret-tag');

      // Cross-user isolation on list/get/access/destroy/nodeActions/jobs
      const wsScope = {
        cloudWorkspaceId: a.cloudWorkspaceId!,
        provider: 'alibaba_cloud' as const,
        accountUid: 'test-account',
      };
      expect((await runInCloudWorkspace(wsScope, () => service.list(alice))).map((r) => r.id)).not.toContain(
        b.id,
      );
      for (const op of [
        () => service.getById(a.id, bob),
        () => service.getAccessById(a.id, bob),
        () => service.triggerDestroy(a.id, bob),
        () => service.discardDraft(a.id, bob),
      ])
        await expect(op()).rejects.toMatchObject({ status: 403 });
      const nodeAct = new RangeInstanceNodeActionsService(prisma, config, {} as PackedImagesService);
      await expect(nodeAct.run(a.id, 'dmz-entry', 'stop', {}, bob)).rejects.toMatchObject({ status: 403 });
      await nodeAct.run(a.id, 'dmz-entry', 'stop', {}, alice);
      expect(cloudCalls.at(-1)).toEqual({
        action: 'StopInstance',
        instanceId: a.resourceSummary!.hostIds!['dmz-entry'],
      });
      await expect(new ProvisionJobsService(prisma).getById(a.lastJobId!, bob)).rejects.toMatchObject({
        status: 403,
      });
      expect(
        JSON.stringify(await new ProvisionJobsService(prisma).getById(a.lastJobId!, alice)),
      ).not.toContain('"runtimeCredentials"');

      // Destroy Alice leaves Bob state & ledgers untouched
      const bobState = await fs.readFile(path.join(root, b.id, 'terraform.tfstate'), 'utf8');
      await workers[0].process((await service.triggerDestroy(a.id, alice)).id);
      expect([
        (await prisma.rangeInstance.findUnique({ where: { id: a.id } }))!.status,
        (await prisma.rangeInstance.findUnique({ where: { id: b.id } }))!.status,
      ]).toEqual(['destroyed', 'running']);
      expect(await fs.readFile(path.join(root, b.id, 'terraform.tfstate'), 'utf8')).toBe(bobState);

      // Launch freezes graph/IP before later template edit
      const launched = await service.launch(
        { templateId: template.id, name: 'Frozen', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
        alice,
      );
      const edited = graph();
      const ent = edited.nodes.find((n: any) => n.id === 'dmz-entry');
      ent.privateIp = '10.0.10.40';
      ent.nics[0].privateIp = ent.privateIp;
      await templates.validateAndSave(
        template.id,
        {
          ...compile(edited),
          expectedRevision: (await getRangeTemplateByIdQuery(prisma, template.id))!.revision,
        },
        alice,
      );
      await workers[0].process(launched.lastJobId!);
      expect(
        JSON.parse(
          await fs.readFile(path.join(root, launched.id, 'range.auto.tfvars.json'), 'utf8'),
        ).hosts.find((h: any) => h.key === 'dmz-entry').private_ip,
      ).toBe('10.0.10.10');
    });

    it('preserves applied ranges on legacy/apply-intent failures, arbitrates concurrent ops & protects image/credentials/OS metadata', async () => {
      const { a } = await launchBoth();
      const statePath = path.join(root, a.id, 'terraform.tfstate'),
        stateBefore = await fs.readFile(statePath, 'utf8');

      // Legacy replay mismatch & apply-intent write failure preserve applied range as destroy_failed
      await prisma.rangeInstance.update({
        where: { id: a.id },
        data: rangeInstanceUpdateData({
          status: 'create_failed',
          runtimeTopologyGraph: null,
          runtimeCompiledProvisionSpec: null,
          sourceTemplateVersionId: null,
        }),
      });
      const r1 = await prisma.provisionJob.create({
        data: { rangeInstanceId: a.id, jobType: 'retry', triggeredBy: alice.id, retryCount: 1 },
      });
      await prisma.rangeInstance.update({ where: { id: a.id }, data: { lastJobId: r1.id } });
      await workers[0].process(r1.id);
      expect(await prisma.rangeInstance.findUnique({ where: { id: a.id } })).toMatchObject({
        status: 'destroy_failed',
        errorSummary: expect.stringContaining('preserved; recovery is required'),
      });
      expect(await fs.readFile(statePath, 'utf8')).toBe(stateBefore);

      // Restore running state + test create/retry & destroy/retry arbitration + image visibility/disabled check + new host credentials + OS metadata + stale claims
      const { a: b } = await launchBoth();
      const ed = graph(),
        added = structuredClone(ed.nodes.find((n: any) => n.id === 'office-backend'));
      Object.assign(added, {
        customPassword: 'ChangedFixture123!',
        id: 'new-backend',
        privateIp: '10.0.20.30',
      });
      added.nics[0].id = 'new-backend-nic';
      added.nics[0].privateIp = '10.0.20.30';
      added.nics[0].securityGroupRules[0].key = 'new-backend-internal';
      ed.nodes.push(added);
      ed.edges.push({
        id: 'office-new',
        fromNodeId: 'switch-office',
        toNodeId: added.id,
        relationType: 'manual',
      });
      await prisma.platformImageAsset.update({
        where: { id: asset.id },
        data: { visibility: 'private', ownerUserId: bob.id },
      });
      await expect(service.saveDraft(b.id, draftIn(compile(ed)), alice)).rejects.toMatchObject({
        status: 403,
      });
      await prisma.platformImageAsset.update({
        where: { id: asset.id },
        data: { visibility: 'platform', ownerUserId: alice.id },
      });
      const sv = await service.saveDraft(
        b.id,
        draftIn(compile(ed, { publicEntryProtocols: [{ protocol: 'http', port: 8080 }] })),
        alice,
      );
      const pv = await service.previewDraft(b.id, { expectedDraftRevision: sv.draftRevision! }, alice);
      await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: false } });
      await expect(
        service.applyDraft(
          b.id,
          { expectedDraftRevision: sv.draftRevision!, previewToken: pv.previewToken },
          alice,
        ),
      ).rejects.toMatchObject({ status: 400 });
      await prisma.platformImageAsset.update({ where: { id: asset.id }, data: { enabled: true } });
      const updJob = await service.applyDraft(
        b.id,
        { expectedDraftRevision: sv.draftRevision!, previewToken: pv.previewToken },
        alice,
      );

      // Pending update blocks node actions; process update & verify credentials preserved/redacted and OS metadata reflected
      await expect(
        new RangeInstanceNodeActionsService(prisma, config, {} as PackedImagesService).run(
          b.id,
          'dmz-entry',
          'stop',
          {},
          alice,
        ),
      ).rejects.toMatchObject({ status: 409 });
      await workers[0].process(updJob.id);

      const instAfter: any = await prisma.rangeInstance.findUnique({ where: { id: b.id } });
      expect(instAfter.runtimeCredentials['new-backend'].password).toBe('ChangedFixture123!');
      expect(instAfter.runtimeCredentials['dmz-entry'].password).toBe(
        b.runtimeCredentials['dmz-entry'].password,
      );
      expect(JSON.stringify(await new ProvisionJobsService(prisma).getById(updJob.id, alice))).not.toContain(
        'ChangedFixture123!',
      );
      await prisma.cloudImageSnapshot.update({
        where: { id: asset.sourceSnapshotId },
        data: { osType: 'windows' },
      });
      expect(
        (
          (await new RangeInstanceNodeActionsService(prisma, config, {} as PackedImagesService).run(
            b.id,
            'dmz-entry',
            'open-vnc',
            {},
            alice,
          )) as { webTerminalUrl: string }
        ).webTerminalUrl,
      ).toContain('isWindows=true');

      // Pending update defers expiry; stale claim writes rejected & superseded queued update cancelled before touching workspace
      const sv2 = await service.saveDraft(b.id, draftIn(compile(ed), instAfter.draftRevision!), alice);
      const updJob2 = await service.applyDraft(
        b.id,
        {
          expectedDraftRevision: sv2.draftRevision!,
          previewToken: (
            await service.previewDraft(b.id, { expectedDraftRevision: sv2.draftRevision! }, alice)
          ).previewToken,
        },
        alice,
      );
      await prisma.rangeInstance.update({
        where: { id: b.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await workers[0].processExpiredInstances(new Date());
      expect(
        await prisma.provisionJob.findMany({
          where: { rangeInstanceId: b.id, status: { in: ['pending', 'running'] } },
        }),
      ).toHaveLength(1);
      const oldStart = new Date(Date.now() - 600_000);
      await adminTx.claimRangeProvisionJob(updJob2.id, oldStart);
      await adminTx.heartbeatRangeProvisionJob(updJob2.id, oldStart, oldStart);
      await adminTx.requeueInterruptedProvisionJobs(new Date(Date.now() - 300_000));
      await adminTx.claimRangeProvisionJob(updJob2.id, new Date());
      expect(
        await adminTx.updateRangeInstanceForProvisionJob(updJob2.id, oldStart, { name: 'stale' }),
      ).toBeNull();
      const stale = await prisma.provisionJob.create({
        data: {
          rangeInstanceId: b.id,
          jobType: 'update',
          triggeredBy: alice.id,
          topologySnapshot: (await prisma.provisionJob.findUnique({ where: { id: updJob2.id } }))!
            .topologySnapshot as ProvisionJobTopologySnapshot as any,
        },
      });
      const countBefore = apply.mock.calls.length;
      await workers[1].process(stale.id);
      expect((await prisma.provisionJob.findUnique({ where: { id: stale.id } }))!.status).toBe('cancelled');
      expect(apply.mock.calls).toHaveLength(countBefore);
      await prisma.provisionJob.update({
        where: { id: updJob2.id },
        data: { status: 'succeeded', finishedAt: new Date() },
      });
      await prisma.rangeInstance.update({ where: { id: b.id }, data: { status: 'running' } });

      // Expiry runs after update finishes; create/retry & destroy/retry arbitrate atomically
      await workers[0].processExpiredInstances(new Date());
      expect((await prisma.rangeInstance.findUnique({ where: { id: b.id } }))!.status).toBe(
        'pending_destroy',
      );
      await prisma.provisionJob.updateMany({
        where: { rangeInstanceId: b.id, status: 'pending' },
        data: { status: 'failed' },
      });
      await prisma.rangeInstance.update({ where: { id: b.id }, data: { status: 'destroy_failed' } });
      const destroys = await Promise.allSettled([
        service.triggerDestroy(b.id, alice),
        service.triggerRetry(b.id, alice),
      ]);
      expect(destroys.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    });
  },
);
