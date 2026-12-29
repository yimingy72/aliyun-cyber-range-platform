import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { compileTemplateTopology, metadataFromTemplate, type ScenarioGraphDraft, type TemplateAuthoringMetadata, validateHostDnsConfig } from '@aliyun-cyber-range/scenario-runtime/compiled';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CreateRangeTemplateDto, SaveRangeTemplateTopologyDto } from '../src/admin/dto/range-template.dto';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import { buildEnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
import { OpenTofuRangeProvisioner, resolveAliyunWindowsDnsHostImages } from '../src/provisioning/open-tofu-range-provisioner';
import { AlibabaCloudOpenTofuRenderer } from '../src/provisioning/renderers/alibaba-cloud-opentofu-renderer';
import { buildRootWrapperFiles } from '../src/provisioning/root-wrapper-template';
import { fixturePlan, persistSuccessfulApply } from './opentofu-state-fixture';
import { completeTemplatePayload } from './support/complete-template-payload';
import { createPrismaStub } from './support/prisma-stub';

describe('host-dns-model', () => {
  const metadata: TemplateAuthoringMetadata = { name: 'DNS test', slug: 'dns-test', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range' };
  const dns = { servers: ['10.0.1.10', '10.0.1.11'], nicIds: ['nic-secondary'], domain: 'ad.test' };
  const graph = (): ScenarioGraphDraft => ({
    schemaVersion: '2.0.0',
    nodes: [
      { id: 'router', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
      { id: 'switch', kind: 'switch', label: 'DMZ', zoneKey: 'dmz', cidr: '10.0.1.0/24', purpose: 'dmz', aclRules: [], nat: { snatEnabled: true, dnatMappings: [{ key: 'http', targetHostId: 'host', externalPort: 80, internalPort: 80, protocol: 'tcp' }] } },
      { id: 'switch-secondary', kind: 'switch', label: 'Internal', zoneKey: 'internal', cidr: '10.0.2.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } },
      {
        id: 'host', kind: 'ecs', label: 'Windows', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.1.20', image: 'Windows', imageId: 'test-image', exposePublic: true, initScript: '', dnatMappings: [], networkInterfaces: [], portGroups: [],
        imageStrategy: { mode: 'fixed', imageId: 'test-image' }, instanceTypeStrategy: { mode: 'auto' },
        nics: [
          { id: 'nic-primary', switchId: 'switch', privateIp: '10.0.1.20', secondaryIps: [], securityGroupRules: [] },
          { id: 'nic-secondary', switchId: 'switch-secondary', privateIp: '10.0.2.20', secondaryIps: ['10.0.2.21'], securityGroupRules: [] },
        ],
        dns,
      },
    ],
    edges: [
      { id: 'r-s', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' },
      { id: 'r-s2', fromNodeId: 'router', toNodeId: 'switch-secondary', relationType: 'manual' },
      { id: 's-h', fromNodeId: 'switch', toNodeId: 'host', relationType: 'manual' },
      { id: 's2-h', fromNodeId: 'switch-secondary', toNodeId: 'host', relationType: 'manual' },
    ],
  });
  const plan = (payload: any) => buildEnterpriseProvisionPlan({ rangeInstanceId: 'dns-test', templateModulePath: metadata.modulePathOrRef, ...payload, allocatedCidr: null });

  it.each(['alibaba_cloud', 'tencent_cloud'] as const)('preserves selected NIC identity and DNS through %s compilation and provisioning', (cloudProvider) => {
    const payload: any = compileTemplateTopology(graph(), { ...metadata, cloudProvider });
    expect(payload.topologyGraph.nodes.find((n: any) => n.id === 'host').dns).toEqual(dns);
    expect(payload.compiledSpec.resources.find((r: any) => r.id === 'host').config.dns).toEqual(dns);
    const result = plan(payload);
    expect(result.hostDefinitions[0].dns).toEqual(dns);
    expect(result.hostNetworkInterfaces[0].interfaces[1]).toMatchObject({ nicId: 'nic-secondary', deviceIndex: 1, zoneKey: 'internal', privateIp: '10.0.2.20', secondaryIps: ['10.0.2.21'] });
  });

  it('retains DNS from compiled snapshot alone, leaves legacy graphs unchanged, validates server order & local DC, and rejects invalid/missing NICs', () => {
    const payload: any = compileTemplateTopology(graph(), metadata);
    expect(plan({ compiledSpec: payload.compiledSpec }).hostDefinitions[0].dns).toEqual(dns);
    const legacy = graph(); delete (legacy.nodes[3] as any).dns;
    expect(plan(compileTemplateTopology(legacy, metadata)).hostDefinitions[0]).not.toHaveProperty('dns');
    payload.compiledProvisionSpec.hosts[0].dns = { ...dns, nicIds: ['another-host-nic'] };
    expect(() => plan(payload)).toThrow(/nicIds/);
    expect(validateHostDnsConfig({ servers: ['127.0.0.1'], nicIds: ['nic-primary'] }, ['nic-primary']).servers).toEqual(['127.0.0.1']);
    expect(validateHostDnsConfig({ servers: ['10.0.1.11', '10.0.1.10'], nicIds: ['nic-primary'] }, ['nic-primary'])).toEqual({ servers: ['10.0.1.11', '10.0.1.10'], nicIds: ['nic-primary'] });
  });

  it.each([null, { ...dns, servers: [] }, { ...dns, servers: ['10.0.0.1;Stop-Computer'] }, { ...dns, nicIds: ['foreign-nic'] }, { ...dns, domain: 'ad.test;shutdown' }, { ...dns, typo: true }])(
    'rejects invalid or executable DNS input: %j',
    (invalid) => {
      const value = graph(); (value.nodes[3] as any).dns = invalid;
      expect(() => compileTemplateTopology(value, metadata)).toThrow(/dns/);
    },
  );

  it('enforces nested DNS DTO whitelist through ValidationPipe', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const makePayload = () => ({
      name: 'Windows DNS DTO', expectedRevision: 1,
      topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'dmz', cidr: '10.0.10.0/24', isPublicEntry: true }], hosts: [{ key: 'windows', name: 'Windows', hostName: 'member', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.10.20', exposePublic: true, dns }], publicEntry: { hostKey: 'windows', protocols: [{ protocol: 'rdp', port: 3389 }] }, executionPolicies: {} },
      topologyGraph: {}, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {},
    });
    const run = (metatype: typeof CreateRangeTemplateDto | typeof SaveRangeTemplateTopologyDto, value: any) => {
      const body = structuredClone(value); if (metatype === CreateRangeTemplateDto) delete body.expectedRevision; else delete body.name;
      return pipe.transform(body, { type: 'body', metatype });
    };
    expect((await run(CreateRangeTemplateDto, makePayload())).topologySpec.hosts[0]).toMatchObject({ dns });
    expect((await run(SaveRangeTemplateTopologyDto, makePayload())).topologySpec.hosts[0]).toMatchObject({ dns });
    for (const invalid of [{ ...dns, typo: true }, { ...dns, servers: ['10.0.10.10;whoami'] }, { ...dns, domain: 'lab.example;whoami' }]) {
      const bad = makePayload(); (bad.topologySpec.hosts[0] as any).dns = invalid;
      await expect(run(CreateRangeTemplateDto, bad)).rejects.toBeInstanceOf(BadRequestException);
    }
    const extra = makePayload(); (extra.topologySpec.hosts[0] as any).provider = 'tencent_cloud';
    await expect(run(CreateRangeTemplateDto, extra)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('host-dns-image-os', () => {
  const runtimeConfig = { accessKeyId: 'fixture-ak', accessKeySecret: 'fixture-sk', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' };
  const input = { hosts: [{ key: 'member-a', dns: {} }, { key: 'member-b', dns: {} }, { key: 'linux' }], hostImageIds: { 'member-a': 'm-windows', 'member-b': 'm-windows', linux: 'm-linux' }, fallbackImageId: 'm-fallback', runtimeConfig };
  const windows = { TotalCount: 1, Images: { Image: [{ ImageId: 'm-windows', Status: 'Available', OSType: 'windows', Platform: 'Windows Server 2019' }] } };
  afterEach(() => jest.restoreAllMocks());

  it('skips DescribeImages for non-DNS topology and verifies exact Windows OS once for shared DNS hosts', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => windows } as Response);
    await expect(resolveAliyunWindowsDnsHostImages({ ...input, hosts: [{ key: 'linux' }] })).resolves.toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    await expect(resolveAliyunWindowsDnsHostImages(input)).resolves.toEqual({ 'member-a': true, 'member-b': true });
    expect(fetch).toHaveBeenCalledTimes(1);
    const req = new URL(String(fetch.mock.calls[0][0]));
    expect(req.hostname).toBe('ecs.cn-hangzhou.aliyuncs.com');
    expect(req.searchParams.get('ImageId')).toBe('m-windows');
    expect(req.searchParams.has('OSType')).toBe(false);
  });

  it.each([{ OSType: 'linux', Platform: 'Ubuntu' }, { OSType: undefined, Platform: 'Windows Server 2019' }, { OSType: 'windows', Platform: 'Ubuntu' }, { OSType: 'windows', Status: 'Unavailable' }, { OSType: 'windows', ImageId: 'm-other' }])(
    'rejects mismatched OS or image identity: %j',
    (fields) => {
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], ...fields }] } }) } as Response);
      return expect(resolveAliyunWindowsDnsHostImages(input)).rejects.toThrow('officially identified Windows');
    },
  );

  it('honors explicit skipImageOsCheck override while retaining availability & identity checks', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], OSType: 'linux', Platform: 'Customized Linux' }] } }) } as Response);
    await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: true })).resolves.toEqual({ 'member-a': true, 'member-b': true });
    await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: false })).rejects.toThrow('officially identified Windows');
    for (const bad of [{ TotalCount: 0, Images: { Image: [] } }, { TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], Status: 'Unavailable' }] } }, { TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], ImageId: 'm-other' }] } }, { ...windows, TotalCount: 2 }]) {
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => bad } as Response);
      await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: true })).rejects.toThrow('available image');
    }
  });

  it.each([null, {}, { TotalCount: 0, Images: { Image: [] } }, { ...windows, TotalCount: 2 }, { TotalCount: 1, Images: { Image: windows.Images.Image.concat(windows.Images.Image) } }])(
    'rejects incomplete Alibaba DescribeImages metadata: %j',
    (payload) => {
      jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => payload } as Response);
      return expect(resolveAliyunWindowsDnsHostImages(input)).rejects.toThrow(payload === null ? 'returned an invalid response' : 'officially identified Windows');
    },
  );
});

describe('multi-nic-provisioner', () => {
  const creds = new Proxy<Record<string, { username: string; password: string }>>({}, { get: () => ({ username: 'root', password: 'RuntimePassword123!' }) });
  async function runMultiNic(mode: 'fixed' | 'prefer-list') {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `open-tofu-multi-nic-${mode}-`));
    const workspacesRootDir = path.join(tempRoot, 'workspaces');
    const providerZipPath = path.join(tempRoot, 'terraform-provider-alicloud_1.282.0_linux_amd64.zip');
    await fs.mkdir(path.join(tempRoot, 'infra', 'module'), { recursive: true });
    await fs.writeFile(providerZipPath, 'fake provider zip', 'utf8');
    const runner = {
      init: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }), validate: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
      plan: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }), apply: jest.fn(persistSuccessfulApply), showPlan: jest.fn().mockResolvedValue(fixturePlan),
      output: jest.fn().mockResolvedValue({ public_entry: { value: { host_role: 'entry', private_ip: '10.90.10.10' } }, resource_summary: { value: { vpc_id: 'vpc-multi-nic' } } }),
      destroy: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
    };
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('Action=DescribeImages')) return new Response(JSON.stringify({ RequestId: 'cap', TotalCount: 1, Images: { Image: [{ ImageId: new URL(url).searchParams.get('ImageId'), Status: 'Available', Size: 40 }] } }), { status: 200 });
      if (url.includes('Action=DescribeInstanceTypes')) return { ok: true, json: async () => ({ TotalCount: 3, InstanceTypes: { InstanceType: [{ InstanceTypeId: 'ecs.e-c1m1.large', CpuArchitecture: 'x86_64', CpuCoreCount: 2, MemorySize: 2, EniQuantity: 2 }, { InstanceTypeId: 'ecs.c6.xlarge', CpuArchitecture: 'x86_64', CpuCoreCount: 4, MemorySize: 8, EniQuantity: 3 }, { InstanceTypeId: 'ecs.hfc6.xlarge', CpuArchitecture: 'x86_64', CpuCoreCount: 4, MemorySize: 8, EniQuantity: 3 }] } }) } as Response;
      if (url.includes('Action=DescribeAvailableResource')) return { ok: true, json: async () => ({ AvailableZones: { AvailableZone: { AvailableResources: { AvailableResource: { Type: 'InstanceType', SupportedResources: { SupportedResource: [{ Value: 'ecs.e-c1m1.large', Status: 'Available' }, { Value: 'ecs.c6.xlarge', Status: 'Available' }, { Value: 'ecs.hfc6.xlarge', Status: 'Available' }] } } } } } }) } as Response;
      if (url.includes('Action=DescribeZones')) return { ok: true, json: async () => ({ Zones: { Zone: [{ ZoneId: 'cn-hangzhou-h' }] } }) } as Response;
      if (url.includes('Action=DescribePrice')) return { ok: true, json: async () => ({ PriceInfo: { Price: { TradePrice: url.includes('ecs.c6.xlarge') ? 0.7898 : 0.9056 } } }) } as Response;
      throw new Error(`Unexpected request: ${url}`);
    }) as typeof global.fetch;
    try {
      const provisioner = new OpenTofuRangeProvisioner({
        runner, projectRootDir: tempRoot, workspacesRootDir, enableZoneScheduling: mode !== 'fixed',
        env: { ALICLOUD_REGION: 'cn-hangzhou', ALICLOUD_ZONE_ID: 'cn-hangzhou-h', ALICLOUD_ACCESS_KEY: 'test-ak', ALICLOUD_SECRET_KEY: 'test-sk', ALICLOUD_PROVIDER_ZIP_PATH: providerZipPath, OPENTOFU_INSTANCE_TYPE: mode === 'fixed' ? 'ecs.e-c1m1.large' : 'auto', OPENTOFU_IMAGE_ID: 'ubuntu_24_04_x64_20G_alibase_20260615.vhd', OPENTOFU_SYSTEM_DISK_CATEGORY: 'cloud_essd' },
      });
      const policy = mode === 'fixed' ? { mode: 'fixed', instanceType: 'ecs.e-c1m1.large' } : { mode: 'prefer-list', preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'] };
      const req = {
        rangeInstanceId: `range-multi-nic-${mode}`, templateModulePath: 'infra/module', allocatedCidr: null, runtimeCredentials: creds, reportStep: async () => undefined,
        topologySpec: { vpcCidr: '10.90.0.0/16', networkZones: [{ key: 'zone-a', name: 'A', purpose: 'entry', cidr: '10.90.10.0/24', isPublicEntry: true }, { key: 'zone-b', name: 'B', purpose: 'pivot', cidr: '10.90.20.0/24', isPublicEntry: false }, { key: 'zone-c', name: 'C', purpose: 'target', cidr: '10.90.30.0/24', isPublicEntry: false }], hosts: [{ key: 'pivot-host', name: 'Pivot', zoneKey: 'zone-a', role: 'entry', privateIp: '10.90.10.10', exposePublic: true }], publicEntry: { hostKey: 'pivot-host', protocols: [{ protocol: 'ssh', port: 22 }] } },
        compiledProvisionSpec: { topology: { vpcCidr: '10.90.0.0/16', entryHostKey: 'pivot-host' }, networkZones: [], hosts: [{ key: 'pivot-host', name: 'Pivot', role: 'entry', zoneKey: 'zone-a', primaryPrivateIp: '10.90.10.10', instanceTypePolicyKey: 'p', networkInterfaces: [{ deviceIndex: 0, zoneKey: 'zone-a', privateIp: '10.90.10.10' }, { deviceIndex: 1, zoneKey: 'zone-b', privateIp: '10.90.20.10' }, { deviceIndex: 2, zoneKey: 'zone-c', privateIp: '10.90.30.10' }] }], natGateways: [], eips: [], snatEntries: [], dnatEntries: [], securityGroupRules: [], aclRules: [], bootstrapScripts: [], runtimeSelections: { imagePolicies: {}, instanceTypePolicies: { p: policy } } },
        compiledSpec: { schemaVersion: '1.0.0', topology: { vpcCidr: '10.90.0.0/16', publicEntryHostKey: 'pivot-host', networkZoneKeys: ['zone-a', 'zone-b', 'zone-c'], hostKeys: ['pivot-host'] }, resources: [{ id: 'pivot-host', type: 'host', provider: 'alibaba_cloud', config: { label: 'Pivot', zoneKey: 'zone-a', role: 'entry', privateIp: '10.90.10.10', exposePublic: true, cpu: 2, memory: 2, instanceType: 'ecs.e-c1m1.large', instanceTypeStrategy: policy } }] },
      } as any;
      if (mode === 'fixed') {
        await expect(provisioner.create(req)).rejects.toThrow('Host pivot-host has no saleable X86 on-demand candidate with 3 network interfaces');
      } else {
        await provisioner.create(req);
        const vars = JSON.parse(await fs.readFile(path.join(workspacesRootDir, `range-multi-nic-${mode}`, 'range.auto.tfvars.json'), 'utf8'));
        expect(vars.hosts).toEqual([expect.objectContaining({ key: 'pivot-host', instance_type: 'ecs.c6.xlarge' })]);
      }
    } finally {
      global.fetch = origFetch;
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }
  it('rejects fixed type lacking ENI capacity and upgrades prefer-list economy fallback to 3-NIC candidate', async () => {
    await runMultiNic('fixed');
    await runMultiNic('prefer-list');
  });
});

describe('template-runtime-semantics', () => {
  const metadata: any = { name: 'Audit', slug: 'audit', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range' };
  const graph = (): any => ({
    schemaVersion: '2.0.0',
    nodes: [
      { id: 'r', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
      { id: 's1', kind: 'switch', label: 'DMZ', zoneKey: 'z1', cidr: '10.0.1.0/24', purpose: 'dmz', aclRules: [], nat: { snatEnabled: true, dnatMappings: [{ key: 'http', targetHostId: 'h', protocol: 'tcp', externalPort: 80, internalPort: 80 }] } },
      { id: 's2', kind: 'switch', label: 'Private', zoneKey: 'z2', cidr: '10.0.2.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } },
      { id: 'h', kind: 'ecs', label: 'Entry', instanceName: 'Entry', hostName: 'audit-host', zoneKey: 'z1', role: 'entry', privateIp: '10.0.1.10', image: 'Test Image', imageName: 'Test Image', imageId: 'm-audit', platformImageAssetId: 'asset-audit', cpu: 2, memory: 4, exposePublic: true, initScript: '', portGroups: [], dnatMappings: [], networkInterfaces: [], imageStrategy: { mode: 'fixed', imageId: 'm-audit' }, instanceTypeStrategy: { mode: 'auto' }, nics: [{ id: 'n1', switchId: 's1', privateIp: '10.0.1.10', secondaryIps: ['10.0.1.11'], securityGroupRulesMode: 'custom', securityGroupRules: [{ key: 'sg-http', direction: 'ingress', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', policy: 'accept', priority: 1 }] }, { id: 'n2', switchId: 's2', privateIp: '10.0.2.10', secondaryIps: ['10.0.2.11'], securityGroupRulesMode: 'custom', securityGroupRules: [{ key: 'sg-ssh-private', direction: 'ingress', protocol: 'tcp', portRange: '22/22', sourceCidr: '10.0.2.0/24', policy: 'accept', priority: 1 }] }] },
    ],
    edges: [{ id: 'rs1', fromNodeId: 'r', toNodeId: 's1', relationType: 'manual' }, { id: 'rs2', fromNodeId: 'r', toNodeId: 's2', relationType: 'manual' }, { id: 's1h', fromNodeId: 's1', toNodeId: 'h', relationType: 'manual' }, { id: 's2h', fromNodeId: 's2', toNodeId: 'h', relationType: 'manual' }],
  });
  const plan = (payload: any) => buildEnterpriseProvisionPlan({ rangeInstanceId: 'audit', templateModulePath: metadata.modulePathOrRef, topologySpec: payload.topologySpec, compiledProvisionSpec: payload.compiledProvisionSpec, compiledSpec: payload.compiledSpec, allocatedCidr: null });
  const render = (payload: any) => new AlibabaCloudOpenTofuRenderer().render({ plan: plan(payload), rangeInstanceId: 'audit', zoneId: 'audit-zone', instanceType: 'ecs.fake', hostInstanceTypes: { h: 'ecs.fake' }, imageId: 'm-audit', hostPasswords: {}, instancePassword: 'test-only', allowedIngressCidr: '0.0.0.0/0', tags: {} });

  async function seedAuditStub() {
    const { prisma, adminTx } = createPrismaStub();
    const snap = await prisma.cloudImageSnapshot.create({ data: { provider: 'alibaba_cloud', accountScopeKey: '', regionId: 'cn-hangzhou', scope: 'public', imageId: 'm-audit', sourceImageName: 'Test', status: 'Available', isAvailable: true, lastSyncedAt: new Date() } });
    await prisma.platformImageAsset.create({ data: { id: 'asset-audit', sourceSnapshotId: snap.id, provider: 'alibaba_cloud', accountScopeKey: '', sourceScope: 'public', regionId: 'cn-hangzhou', imageId: 'm-audit', displayName: 'Test', enabled: true, visibility: 'platform' } });
    return { prisma, adminTx, service: new RangeTemplatesService(prisma, undefined, adminTx) };
  }

  it('rejects images from Beijing and Hangzhou in the same workspace and names both nodes and regions', async () => {
    const ws = { cloudWorkspaceId: 'fixture-workspace', provider: 'alibaba_cloud' as const, accountUid: '111' };
    const { prisma, adminTx } = createPrismaStub();
    await runInCloudWorkspace(ws, async () => {
      for (const [id, imageId, regionId] of [['asset-beijing', 'm-beijing', 'cn-beijing'], ['asset-hangzhou', 'm-hangzhou', 'cn-hangzhou']]) {
        const snap = await prisma.cloudImageSnapshot.create({ data: { provider: 'alibaba_cloud', accountUid: '111', accountScopeKey: '111', regionId, scope: 'public', imageId, sourceImageName: id, status: 'Available', isAvailable: true, lastSyncedAt: new Date() } });
        await prisma.platformImageAsset.create({ data: { id, sourceSnapshotId: snap.id, provider: 'alibaba_cloud', accountUid: '111', accountScopeKey: '111', sourceScope: 'public', regionId, imageId, displayName: id, enabled: true, visibility: 'platform' } });
      }
      const service = new RangeTemplatesService(prisma, undefined, adminTx);
      const nodes = [
        { id: 'host-0', kind: 'ecs', label: '北京入口', platformImageAssetId: 'asset-beijing', imageId: 'm-beijing', imageStrategy: { mode: 'fixed', imageId: 'm-beijing' } },
        { id: 'host-1', kind: 'ecs', label: '杭州应用', platformImageAssetId: 'asset-hangzhou', imageId: 'm-hangzhou', imageStrategy: { mode: 'fixed', imageId: 'm-hangzhou' } },
      ];
      await expect(service.assertTopologyGraphEcsImageSelections({ nodes }, { id: 'owner', role: 'user' })).rejects.toThrow(/北京入口.*cn-beijing.*杭州应用.*cn-hangzhou/);
    });
  });

  it('enforces Alibaba/Tencent DNAT/SNAT, metadata, NIC auxiliary IPs, deviceIndex rules, hostnames, legacy compatibility, and ACL validation', () => {
    const dup = graph(); dup.nodes[1].nat.dnatMappings.push({ key: 'same-backend', targetHostId: 'h', protocol: 'tcp', externalPort: 38080, internalPort: 80 });
    expect(() => compileTemplateTopology(dup, metadata)).toThrow('阿里云 DNAT 后端协议、IP 和端口重复');
    expect(() => compileTemplateTopology(dup, { ...metadata, cloudProvider: 'tencent_cloud' })).not.toThrow();

    const otherNic = graph(); otherNic.nodes[2].nat.dnatMappings = [{ key: 'other-nic', targetHostId: 'h', protocol: 'tcp', externalPort: 38080, internalPort: 80 }];
    expect(() => compileTemplateTopology(otherNic, metadata)).not.toThrow();
    const compiledDup: any = compileTemplateTopology(graph(), metadata);
    compiledDup.compiledProvisionSpec.dnatEntries.push({ ...compiledDup.compiledProvisionSpec.dnatEntries[0], key: 'second', externalPort: 38080 });
    expect(() => render(compiledDup)).toThrow('backend protocol, IP and internal port must be unique');

    const tc: any = compileTemplateTopology(graph(), { ...metadata, cloudProvider: 'tencent_cloud', modulePathOrRef: 'infra/opentofu/modules/tencentcloud-enterprise-range' });
    expect(tc.compiledSpec.resources.every((r: any) => r.provider === 'tencent_cloud')).toBe(true);
    expect(metadataFromTemplate({ ...metadata, cloudProvider: 'tencent_cloud' }).cloudProvider).toBe('tencent_cloud');
    expect(() => metadataFromTemplate({ ...metadata, cloudProvider: 'unsupported' })).toThrow('Unsupported');
    const noSnat = graph(); noSnat.nodes[1].nat.snatEnabled = false;
    expect(() => compileTemplateTopology(noSnat, { ...metadata, cloudProvider: 'tencent_cloud' })).toThrow('必须显式开启 SNAT');

    const gUdp = graph(); gUdp.nodes[1].nat.dnatMappings.push({ key: 'http-udp', targetHostId: 'h', protocol: 'udp', externalPort: 80, internalPort: 80 });
    const vars = render(compileTemplateTopology(gUdp, metadata));
    expect(vars.host_network_interfaces[0].interfaces[0].secondary_private_ips).toEqual(['10.0.1.11']);
    expect(vars.host_network_interfaces[0].interfaces[1].secondary_private_ips).toEqual(['10.0.2.11']);
    expect(vars.security_group_rules.map((r: any) => r.target_device_index)).toEqual([0, 1]);
    expect(vars.dnat_entries.map((r: any) => r.key)).toEqual(['dnat-h-tcp-80', 'dnat-h-udp-80']);
    expect(vars.hosts[0].host_name).toBe('audit-host');
    expect(buildRootWrapperFiles(metadata.modulePathOrRef)['variables.tf'].split('variable "hosts"')[1].split('variable "host_network_interfaces"')[0]).toContain('host_name');

    const legacy: any = compileTemplateTopology(graph(), metadata);
    for (const r of legacy.compiledProvisionSpec.securityGroupRules) delete r.targetDeviceIndex;
    for (const n of legacy.compiledProvisionSpec.hosts[0].networkInterfaces) delete n.nicId;
    const legacyVars = render(legacy);
    expect(legacyVars.security_group_rules.every((r: any) => r.target_device_index === undefined)).toBe(true);
    expect(legacyVars.host_network_interfaces[0].interfaces.every((n: any) => n.nic_id === undefined)).toBe(true);

    for (const field of ['sourceCidr', 'priority', 'policy', 'direction', 'protocol']) {
      const g = graph(); const bad: any = { key: 'bad', direction: 'inbound', protocol: 'tcp', portRange: '80/80', sourceCidr: '0.0.0.0/0', policy: 'allow', priority: 1 };
      bad[field] = field === 'priority' ? 999999 : 'invalid'; g.nodes[1].aclRules = [bad];
      expect(() => compileTemplateTopology(g, metadata)).toThrow(/规则/);
    }
  });

  it('API rejects tampered graphs/firewalls and creates isolated multi-ECS templates concurrently', async () => {
    const { service, adminTx } = await seedAuditStub();
    const spy = jest.spyOn(adminTx, 'createRangeTemplate');
    const noRouter: any = compileTemplateTopology(graph(), metadata);
    noRouter.topologyGraph.nodes = noRouter.topologyGraph.nodes.filter((n: any) => n.kind !== 'router'); noRouter.topologyGraph.edges = [];
    await expect(service.create({ name: 'Tampered', ...noRouter }, { id: 'owner', role: 'user' })).rejects.toThrow('Router');
    const fw: any = compileTemplateTopology(graph(), metadata);
    fw.compiledProvisionSpec.securityGroupRules[0].protocol = 'all'; fw.compiledProvisionSpec.securityGroupRules[0].portRange = '-1/-1';
    await expect(service.create({ name: metadata.name, ...fw }, { id: 'owner', role: 'user' })).rejects.toThrow('compiledProvisionSpec does not match');
    expect(spy).not.toHaveBeenCalled();

    const g = graph(); const second = structuredClone(g.nodes[3]);
    Object.assign(second, { id: 'internal', label: 'Internal', hostName: 'internal-host', zoneKey: 'z2', privateIp: '10.0.2.20', exposePublic: false, nics: [{ id: 'internal-nic', switchId: 's2', privateIp: '10.0.2.20', secondaryIps: [], securityGroupRules: [] }] });
    g.nodes.push(second); g.edges.push({ id: 's2-internal', fromNodeId: 's2', toNodeId: 'internal', relationType: 'manual' });
    const results = await Promise.all(['alice', 'bob'].map(id => service.create({ name: metadata.name, ...compileTemplateTopology(g, metadata), creatorUserId: 'spoof', createdBy: 'spoof', ownerUserId: 'spoof' } as any, { id, role: 'user' })));
    expect(results.map(r => r.ownerUserId)).toEqual(['alice', 'bob']);
    expect(results[0].topologySpec!.hosts).toHaveLength(2);
    expect(spy.mock.calls.map(([i]: any[]) => i.creatorUserId)).toEqual(['alice', 'bob']);
  });
});

describe('range-template-detail', () => {
  async function seedPrivateImage(prisma: any, ownerUserId: string) {
    const snap = await prisma.cloudImageSnapshot.create({ data: { provider: 'alibaba_cloud', accountUid: null, regionId: 'cn-hangzhou', scope: 'custom', imageId: 'm-owner-image', sourceImageName: 'Owner Image', status: 'Available', isAvailable: true, lastSyncedAt: new Date() } });
    return collectPlatformImageAssetQuery(prisma, { snapshotId: snap.id, displayName: '我的渗透靶机', ownerUserId, visibility: 'private' });
  }
  const makeComplete = (asset: any) => completeTemplatePayload({ vpcCidr: '10.0.0.0/16', networkZones: [{ key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.0.0.0/24', isPublicEntry: true }], hosts: [{ key: 'ecs-1', name: 'ECS 1', zoneKey: 'core', role: 'entry', privateIp: '10.0.0.10', exposePublic: true }], publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] } }, asset);

  it('rejects direct Alibaba image refs on create/publish, rejects divergent compiledSpec, and returns owner detail without internal fields', async () => {
    const { prisma, adminTx } = createPrismaStub();
    await prisma.platformUser.create({ data: { id: 'user-1', username: 'test', loginUsername: 'test', passwordHash: 'hash', role: 'user' } });
    const service = new RangeTemplatesService(prisma, undefined, adminTx);
    const legacy = await adminTx.createRangeTemplate({
      name: '旧版', slug: 'legacy', version: 'v1', createdBy: 'user-1', ownerUserId: 'user-1', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      topologySpec: { vpcCidr: '10.0.0.0/16', networkZones: [{ key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.0.0.0/24' }], hosts: [{ key: 'ecs-1', name: 'ECS 1', zoneKey: 'core', role: 'host', privateIp: '10.0.0.10' }], publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] } },
      topologyGraph: { schemaVersion: '2.0.0', nodes: [{ id: 'ecs-1', kind: 'ecs', label: 'ECS 1', imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd', imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd' } }], edges: [] },
    });
    await expect(service.publishToPlatform(legacy.id, legacy.revision, { id: 'user-1', role: 'user' })).rejects.toThrow('ECS 1 请选择镜像');
    await expect(service.create({ name: 'Direct', topologySpec: legacy.topologySpec as any, topologyGraph: legacy.topologyGraph as any, scenarioTemplateSpec: {}, compiledProvisionSpec: {}, compiledSpec: {} }, { id: 'user-1', role: 'user' })).rejects.toThrow('ECS 1 请选择镜像');

    const asset = await seedPrivateImage(prisma, 'user-1');
    const topology = makeComplete(asset);
    await expect(service.create({
      name: 'Divergent', ...topology,
      compiledSpec: { ...topology.compiledSpec, resources: topology.compiledSpec.resources.map((r: any) => r.id === 'ecs-1' ? { ...r, config: { ...r.config, imageId: 'm-unapproved-image', imageStrategy: { mode: 'fixed', imageId: 'm-unapproved-image' } } } : r) },
    }, { id: 'user-1', role: 'user' })).rejects.toThrow('ecs-1 的编译镜像配置与所选镜像不一致');

    const created = await service.create({ name: '企业攻防靶场', ...topology }, { id: 'user-1', role: 'user' });
    const fetched = await service.getById(created.id, { id: 'user-1', role: 'user' });
    expect(fetched).toMatchObject({ id: created.id, createdBy: 'test', revision: 1, status: 'private' });
    expect(fetched).not.toHaveProperty('version');
    expect(fetched).not.toHaveProperty('currentDraftVersion');
    expect(fetched).not.toHaveProperty('currentPublishedVersion');
  });
});
