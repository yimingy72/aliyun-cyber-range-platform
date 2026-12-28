import 'reflect-metadata';
import { CreateRangeTemplateDto, SaveRangeTemplateTopologyDto } from '../src/admin/dto/range-template.dto';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import * as tencent from '../src/admin/tencent-cloud-client';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { buildEnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
import { OpenTofuRangeProvisioner, resolveAliyunWindowsDnsHostImages } from '../src/provisioning/open-tofu-range-provisioner';
import { AlibabaCloudOpenTofuRenderer } from '../src/provisioning/renderers/alibaba-cloud-opentofu-renderer';
import { buildRootWrapperFiles } from '../src/provisioning/root-wrapper-template';
import * as scheduler from '../src/provisioning/tencent-cloud-zone-instance-scheduler';
import { assertTencentImagesAvailable } from '../src/provisioning/tencent-cloud-zone-instance-scheduler';
import { fixturePlan, fixtureState, persistSuccessfulApply } from './opentofu-state-fixture';
import { completeTemplatePayload } from './support/complete-template-payload';
import { createMemoryAdminRepository } from './support/create-memory-admin-repository';
import { compileTemplateTopology, metadataFromTemplate, type ScenarioGraphDraft, type TemplateAuthoringMetadata, validateHostDnsConfig } from '@aliyun-cyber-range/scenario-runtime/compiled';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

describe('host-dns-model', () => {
const metadata: TemplateAuthoringMetadata = { name: 'DNS test', slug: 'dns-test', version: 'v1', cloudProvider: 'alibaba_cloud', iacType: 'opentofu', modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range' };

const dns = { servers: ['10.0.1.10', '10.0.1.11'], nicIds: ['nic-secondary'], domain: 'ad.test' };

function graph(): ScenarioGraphDraft {
  return { schemaVersion: '2.0.0', nodes: [
    { id: 'router', kind: 'router', label: 'Router', routeRole: 'egress', egressType: 'internet', bindEip: false },
    { id: 'switch', kind: 'switch', label: 'DMZ', zoneKey: 'dmz', cidr: '10.0.1.0/24', purpose: 'dmz', aclRules: [], nat: { snatEnabled: true, dnatMappings: [{ key: 'http', targetHostId: 'host', externalPort: 80, internalPort: 80, protocol: 'tcp' }] } },
    { id: 'switch-secondary', kind: 'switch', label: 'Internal', zoneKey: 'internal', cidr: '10.0.2.0/24', purpose: 'internal', aclRules: [], nat: { snatEnabled: false, dnatMappings: [] } },
    { id: 'host', kind: 'ecs', label: 'Windows', zoneKey: 'dmz', role: 'entry', privateIp: '10.0.1.20', image: 'Windows', imageId: 'test-image', exposePublic: true, initScript: '', dnatMappings: [], networkInterfaces: [], portGroups: [], imageStrategy: { mode: 'fixed', imageId: 'test-image' }, instanceTypeStrategy: { mode: 'auto' }, nics: [
      { id: 'nic-primary', switchId: 'switch', privateIp: '10.0.1.20', secondaryIps: [], securityGroupRules: [] },
      { id: 'nic-secondary', switchId: 'switch-secondary', privateIp: '10.0.2.20', secondaryIps: ['10.0.2.21'], securityGroupRules: [] },
    ], dns },
  ], edges: [
    { id: 'r-s', fromNodeId: 'router', toNodeId: 'switch', relationType: 'manual' },
    { id: 'r-s2', fromNodeId: 'router', toNodeId: 'switch-secondary', relationType: 'manual' },
    { id: 's-h', fromNodeId: 'switch', toNodeId: 'host', relationType: 'manual' },
    { id: 's2-h', fromNodeId: 'switch-secondary', toNodeId: 'host', relationType: 'manual' },
  ] };
}

function plan(payload: any) {
  return buildEnterpriseProvisionPlan({ rangeInstanceId: 'dns-test', templateModulePath: metadata.modulePathOrRef, ...payload, allocatedCidr: null });
}

describe('per-host DNS model boundaries', () => {
  it.each(['alibaba_cloud', 'tencent_cloud'] as const)('preserves selected NIC identity and DNS through %s compilation and provisioning', (cloudProvider) => {
    const payload: any = compileTemplateTopology(graph(), { ...metadata, cloudProvider });
    expect(payload.topologyGraph.nodes.find((node: any) => node.id === 'host').dns).toEqual(dns);
    expect(payload.topologySpec.hosts[0].dns).toEqual(dns);
    expect(payload.scenarioTemplateSpec.hosts[0].dns).toEqual(dns);
    expect(payload.compiledProvisionSpec.hosts[0].dns).toEqual(dns);
    expect(payload.compiledSpec.resources.find((resource: any) => resource.id === 'host').config.dns).toEqual(dns);
    const result = plan(payload);
    expect(result.hostDefinitions[0].dns).toEqual(dns);
    expect(result.hostNetworkInterfaces[0].interfaces[1]).toMatchObject({ nicId: 'nic-secondary', deviceIndex: 1, zoneKey: 'internal', privateIp: '10.0.2.20', secondaryIps: ['10.0.2.21'] });
  });
  it('retains DNS and NIC placement when only a compiled resource snapshot is available', () => {
    const payload: any = compileTemplateTopology(graph(), metadata);
    const result = plan({ compiledSpec: payload.compiledSpec });
    expect(result.hostDefinitions[0].dns).toEqual(dns);
    expect(result.hostNetworkInterfaces[0].interfaces[1]).toMatchObject({ nicId: 'nic-secondary', deviceIndex: 1, zoneKey: 'internal', privateIp: '10.0.2.20', secondaryIps: ['10.0.2.21'] });
  });
  it('leaves legacy graphs without a DNS override unchanged', () => {
    const value = graph(); delete (value.nodes[3] as any).dns;
    const payload: any = compileTemplateTopology(value, metadata);
    expect(payload.scenarioTemplateSpec.hosts[0]).not.toHaveProperty('dns');
    expect(payload.compiledProvisionSpec.hosts[0]).not.toHaveProperty('dns');
    expect(plan(payload).hostDefinitions[0]).not.toHaveProperty('dns');
  });
  it.each([
    null,
    { ...dns, servers: [] },
    { ...dns, servers: ['10.0.0.1;Stop-Computer'] },
    { ...dns, nicIds: ['foreign-nic'] },
    { ...dns, domain: 'ad.test;shutdown' },
    { ...dns, typo: true },
  ])('rejects invalid or executable DNS input before saving: %j', (invalid) => {
    const value = graph(); (value.nodes[3] as any).dns = invalid;
    expect(() => compileTemplateTopology(value, metadata)).toThrow(/dns/);
  });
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
  it('rejects DNS when its selected NIC is absent from the provisioning snapshot', () => {
    const payload: any = compileTemplateTopology(graph(), metadata);
    payload.compiledProvisionSpec.hosts[0].dns = { ...dns, nicIds: ['another-host-nic'] };
    expect(() => plan(payload)).toThrow(/nicIds/);
  });
  it('permits the local domain controller resolver', () => {
    expect(validateHostDnsConfig({ servers: ['127.0.0.1'], nicIds: ['nic-primary'] }, ['nic-primary']).servers).toEqual(['127.0.0.1']);
  });
  it('preserves DNS server order and does not require AD SRV checks without a domain', () => {
    expect(validateHostDnsConfig({ servers: ['10.0.1.11', '10.0.1.10'], nicIds: ['nic-primary'] }, ['nic-primary'])).toEqual({ servers: ['10.0.1.11', '10.0.1.10'], nicIds: ['nic-primary'] });
  });
});
});

describe('host-dns-image-os', () => {
const runtimeConfig = { accessKeyId: 'fixture-ak', accessKeySecret: 'fixture-sk', defaultRegion: 'cn-hangzhou', defaultZoneId: 'cn-hangzhou-h' };

const input = { hosts: [{ key: 'member-a', dns: {} },{ key: 'member-b', dns: {} },{ key: 'linux' }], hostImageIds: { 'member-a': 'm-windows','member-b': 'm-windows', linux: 'm-linux' }, fallbackImageId: 'm-fallback', runtimeConfig };

const windows = { TotalCount: 1, Images: { Image: [{ ImageId: 'm-windows', Status: 'Available', OSType: 'windows', Platform: 'Windows Server 2019' }] } };

afterEach(() => jest.restoreAllMocks());

it('avoids image metadata calls for an unchanged non-DNS topology', async () => {
  const fetch = jest.spyOn(global,'fetch');
  await expect(resolveAliyunWindowsDnsHostImages({ ...input, hosts: [{ key: 'linux' }] })).resolves.toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it('verifies exact Windows image OS once for shared DNS hosts using the frozen account', async () => {
  const fetch = jest.spyOn(global,'fetch').mockResolvedValue({ ok: true, json: async () => windows } as Response);
  await expect(resolveAliyunWindowsDnsHostImages(input)).resolves.toEqual({ 'member-a': true,'member-b': true });
  expect(fetch).toHaveBeenCalledTimes(1);
  const request = new URL(String(fetch.mock.calls[0][0]));
  expect(request.hostname).toBe('ecs.cn-hangzhou.aliyuncs.com');
  expect(request.searchParams.get('Action')).toBe('DescribeImages');
  expect(request.searchParams.get('ImageId')).toBe('m-windows');
  expect(request.searchParams.get('AccessKeyId')).toBe('fixture-ak');
  expect(request.searchParams.has('OSType')).toBe(false);
});

it.each([
  { OSType: 'linux', Platform: 'Ubuntu' },
  { OSType: undefined, Platform: 'Windows Server 2019' },
  { OSType: 'windows', Platform: 'Ubuntu' },
  { OSType: 'windows', Status: 'Unavailable' },
  { OSType: 'windows', ImageId: 'm-other' },
])('rejects mismatched OS or image identity before DNS rendering: %j', fields => {
  jest.spyOn(global,'fetch').mockResolvedValue({ ok: true, json: async () => ({ TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], ...fields }] } }) } as Response);
  return expect(resolveAliyunWindowsDnsHostImages(input)).rejects.toThrow('officially identified Windows');
});

it('temporarily permits incorrect OS metadata only with the explicit Alibaba DNS override', async () => {
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ TotalCount: 1,
    Images: { Image: [{ ...windows.Images.Image[0], OSType: 'linux', Platform: 'Customized Linux' }] } }) } as Response);
  await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: true })).resolves.toEqual({ 'member-a': true, 'member-b': true });
  await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: false })).rejects.toThrow('officially identified Windows');
});

it.each([
  { TotalCount: 0, Images: { Image: [] } },
  { TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], Status: 'Unavailable' }] } },
  { TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], ImageId: 'm-other' }] } },
  { ...windows, TotalCount: 2 },
])('retains image availability and exact identity checks with the temporary override: %j', payload => {
  jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, json: async () => payload } as Response);
  return expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: true })).rejects.toThrow('available image');
});

it.each([null, {}, { TotalCount: 0, Images: { Image: [] } }, { ...windows, TotalCount: 2 }, { TotalCount: 1, Images: { Image: windows.Images.Image.concat(windows.Images.Image) } }])('rejects incomplete Alibaba DescribeImages metadata: %j', payload => {
  jest.spyOn(global,'fetch').mockResolvedValue({ ok: true, json: async () => payload } as Response);
  return expect(resolveAliyunWindowsDnsHostImages(input)).rejects.toThrow(payload === null ? 'returned an invalid response' : 'officially identified Windows');
});

it.each([
  ['Windows Server 2012 R2 Datacenter',true,true],
  ['Microsoft Windows Server 2022 Datacenter',true,true],
  ['Windows Server 2008 R2 Enterprise',true,false],
  ['Windows Server 2012 Datacenter',true,false],
  ['Ubuntu 22.04 LTS',false,false],
  ['Customized unknown OS',false,false],
] as const)('uses official Tencent OsName %s for DNS OS support rather than display name', async (OsName,isWindows,windowsUserDataSupported) => {
  jest.spyOn(tencent,'requestTencentCloud').mockResolvedValue({ TotalCount: 1, ImageSet: [{ ImageId: 'img-fixture', ImageState: 'NORMAL', ImageType: 'PUBLIC_IMAGE', Architecture: 'x86_64', ImageSize: 50, SnapshotSet: null, OsName, ImageName: 'Windows Server 2022', ImageDescription: 'Windows' }] } as any);
  expect(await assertTencentImagesAvailable({ ...runtimeConfig, provider: 'tencent_cloud', defaultRegion: 'ap-nanjing', defaultZoneId: 'ap-nanjing-1' },['img-fixture'])).toEqual({ 'img-fixture': { minimumSystemDiskSize: 50, architecture: 'x86_64', isWindows, windowsUserDataSupported } });
});

it('does not invent an OS from the user-editable Tencent name or description', async () => {
  jest.spyOn(tencent,'requestTencentCloud').mockResolvedValue({ TotalCount: 1, ImageSet: [{ ImageId: 'img-fixture', ImageState: 'NORMAL', ImageType: 'PUBLIC_IMAGE', Architecture: 'x86_64', ImageSize: 50, SnapshotSet: null, ImageName: 'Windows Server 2022', ImageDescription: 'Windows' }] } as any);
  expect(await assertTencentImagesAvailable({ ...runtimeConfig, provider: 'tencent_cloud' },['img-fixture'])).toEqual({ 'img-fixture': { minimumSystemDiskSize: 50, architecture: 'x86_64' } });
});

function tencentDnsCaller() {
  const account = { ...runtimeConfig, provider: 'tencent_cloud' as const, accountUid: '100000000001', cloudAccountContextId: 'ctx-fixture', defaultRegion: 'ap-nanjing', defaultZoneId: 'ap-nanjing-1' };
  const provisioner = new OpenTofuRangeProvisioner({ workspacesRootDir: '/tmp/dns-os-test-workspaces' });
  const plan = { resourceNamePrefix: 'fixture', entryHostKey: 'member', network: { vpcCidr: '10.0.0.0/16', secondaryVpcCidrs: [] }, networkZones: [{ key: 'z', name: 'LAN', cidr: '10.0.2.0/24' }],
    hostDefinitions: [{ key: 'member', name: 'Member', hostName: 'member', zoneKey: 'z', privateIp: '10.0.2.20', dns: { servers: ['10.0.1.10'], nicIds: ['member-nic'] } }], hostNetworkInterfaces: [{ hostKey: 'member', interfaces: [{ nicId: 'member-nic', deviceIndex: 0, zoneKey: 'z', privateIp: '10.0.2.20' }] }], bootstrapScripts: [], natGateways: [], eipDefinitions: [], securityGroupRules: [], aclDefinitions: [], snatEntries: [], dnatEntries: [], runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} } };
  const input = { rangeInstanceId: 'dns-os-member', compiledProvisionSpec: { hosts: [{ key: 'member', imageId: 'img-fixture' }] }, runtimeCredentials: { member: { username: 'Administrator', password: 'FixturePassword123!' } }, billingTags: { PlatformCreateJobId: 'job-fixture' }, expiresAt: '2100-01-01T00:00:00Z' };
  jest.spyOn(scheduler,'selectTencentHostInstanceTypes').mockResolvedValue({ member: { instanceType: 'S5.MEDIUM4', cpu: 2 } });
  return { account, provisioner, plan, input };
}

it.each([{ isWindows: false, windowsUserDataSupported: false },{}, { isWindows: true, windowsUserDataSupported: false }])('Tencent DNS caller refuses Linux, unknown and unsupported Windows even when username is Administrator: %j', async os => {
  const { account,provisioner,plan,input } = tencentDnsCaller();
  jest.spyOn(scheduler,'assertTencentImagesAvailable').mockResolvedValue({ 'img-fixture': { minimumSystemDiskSize: 50, architecture: 'x86_64', ...os } });
  await expect((provisioner as any).buildTencentVariables(input,plan,account,{ requireRuntimePasswords: true })).rejects.toThrow('officially identified Windows Server');
});

it('Tencent DNS caller renders Windows userdata from image metadata even when username is root', async () => {
  const { account,provisioner,plan,input } = tencentDnsCaller(); input.runtimeCredentials.member.username = 'root';
  jest.spyOn(scheduler,'assertTencentImagesAvailable').mockResolvedValue({ 'img-fixture': { minimumSystemDiskSize: 50, architecture: 'x86_64', isWindows: true, windowsUserDataSupported: true } });
  const result = await (provisioner as any).buildTencentVariables(input,plan,account,{ requireRuntimePasswords: true });
  expect(result.hosts[0].user_data).toMatch(/^<powershell>\n/);
});

it('preserves legacy non-DNS Windows hostname validation when image OS metadata is missing', async () => {
  const {account,provisioner,plan,input} = tencentDnsCaller();
  delete (plan.hostDefinitions[0] as any).dns;
  plan.hostDefinitions[0].hostName = 'windows-hostname-too-long';
  jest.spyOn(scheduler,'assertTencentImagesAvailable').mockResolvedValue({'img-fixture':{minimumSystemDiskSize:50,architecture:'x86_64'}});
  await expect((provisioner as any).buildTencentVariables(input,plan,account,{requireRuntimePasswords:true})).rejects.toThrow();
});

it('official Linux metadata remains authoritative for non-DNS login validation', async () => {
  const {account,provisioner,plan,input} = tencentDnsCaller();
  delete (plan.hostDefinitions[0] as any).dns;
  plan.hostDefinitions[0].hostName = 'linux-hostname-over-fifteen';
  jest.spyOn(scheduler,'assertTencentImagesAvailable').mockResolvedValue({'img-fixture':{minimumSystemDiskSize:50,architecture:'x86_64',isWindows:false}});
  await expect((provisioner as any).buildTencentVariables(input,plan,account,{requireRuntimePasswords:true})).resolves.toBeDefined();
});
});

describe('multi-nic-provisioner', () => {
const testRuntimeCredentials = new Proxy<Record<string, { username: string; password: string }>>(
  {},
  {
    get: () => ({ username: 'root', password: 'RuntimePassword123!' }),
  },
);

describe('OpenTofuRangeProvisioner multi-NIC scheduling', () => {
  it('rejects a fixed environment type that cannot satisfy the requested network-interface count', async () => {
    const tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'open-tofu-multi-nic-capacity-override-'));
    const moduleDir = path.join(tempRootDir, 'infra', 'module');
    const workspacesRootDir = path.join(tempRootDir, 'workspaces');
    const providerZipPath = path.join(tempRootDir, 'terraform-provider-alicloud_1.282.0_linux_amd64.zip');
    await fs.mkdir(moduleDir, { recursive: true });
    await fs.writeFile(providerZipPath, 'fake provider zip', 'utf8');

    const runner = {
      init: jest.fn().mockResolvedValue({ stdout: 'init ok', stderr: '' }),
      validate: jest.fn().mockResolvedValue({ stdout: 'validate ok', stderr: '' }),
      plan: jest.fn().mockResolvedValue({ stdout: 'plan ok', stderr: '' }),
      apply: jest.fn(persistSuccessfulApply),
      showPlan: jest.fn().mockResolvedValue(fixturePlan),
      output: jest.fn().mockResolvedValue({
        public_entry: { value: { host_role: 'entry', private_ip: '10.90.10.10' } },
        resource_summary: { value: { vpc_id: 'vpc-multi-nic' } },
      }),
      destroy: jest.fn().mockResolvedValue({ stdout: 'destroy ok', stderr: '' }),
    };
    const originalFetch = global.fetch;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.includes('Action=DescribeImages')) {
        return new Response(JSON.stringify({ RequestId: 'capacity-receipt', TotalCount: 1, Images: { Image: [{ ImageId: new URL(url).searchParams.get('ImageId'), Status: 'Available', Size: 40 }] } }), { status: 200 });
      }

      if (url.includes('Action=DescribeInstanceTypes')) {
        return {
          ok: true,
          json: async () => ({
            TotalCount: 2,
            InstanceTypes: {
              InstanceType: [
                { InstanceTypeId: 'ecs.e-c1m1.large', CpuArchitecture: 'x86_64', CpuCoreCount: 2, MemorySize: 2, EniQuantity: 2 },
                { InstanceTypeId: 'ecs.c6.xlarge', CpuArchitecture: 'x86_64', CpuCoreCount: 4, MemorySize: 8, EniQuantity: 3 },
              ],
            },
          }),
        } as Response;
      }

      if (url.includes('Action=DescribeAvailableResource')) {
        return {
          ok: true,
          json: async () => ({
            AvailableZones: {
              AvailableZone: {
                AvailableResources: {
                  AvailableResource: {
                    Type: 'InstanceType',
                    SupportedResources: {
                      SupportedResource: [
                        { Value: 'ecs.e-c1m1.large', Status: 'Available' },
                        { Value: 'ecs.c6.xlarge', Status: 'Available' },
                      ],
                    },
                  },
                },
              },
            },
          }),
        } as Response;
      }

      if (url.includes('Action=DescribeZones')) {
        return {
          ok: true,
          json: async () => ({ Zones: { Zone: [{ ZoneId: 'cn-hangzhou-h' }] } }),
        } as Response;
      }

      if (url.includes('Action=DescribePrice') && url.includes('InstanceType=ecs.c6.xlarge')) {
        return { ok: true, json: async () => ({ PriceInfo: { Price: { TradePrice: 0.7898 } } }) } as Response;
      }

      throw new Error(`Unexpected request: ${url}`);
    });
    global.fetch = fetchMock as typeof global.fetch;

    try {
      const provisioner = new OpenTofuRangeProvisioner({
        runner,
        projectRootDir: tempRootDir,
        workspacesRootDir,
        enableZoneScheduling: false,
        env: {
          ALICLOUD_REGION: 'cn-hangzhou',
          ALICLOUD_ZONE_ID: 'cn-hangzhou-h',
          ALICLOUD_ACCESS_KEY: 'test-ak',
          ALICLOUD_SECRET_KEY: 'test-sk',
          ALICLOUD_PROVIDER_ZIP_PATH: providerZipPath,
          OPENTOFU_INSTANCE_TYPE: 'ecs.e-c1m1.large',
          OPENTOFU_IMAGE_ID: 'ubuntu_24_04_x64_20G_alibase_20260615.vhd',
          OPENTOFU_SYSTEM_DISK_CATEGORY: 'cloud_essd',
        },
      });

      await expect(provisioner.create({
        rangeInstanceId: 'range-multi-nic-capacity-override',
        templateModulePath: 'infra/module',
        allocatedCidr: null,
        runtimeCredentials: testRuntimeCredentials,
        reportStep: async () => undefined,
        topologySpec: {
          vpcCidr: '10.90.0.0/16',
          networkZones: [
            { key: 'zone-a', name: 'Zone A', purpose: 'entry', cidr: '10.90.10.0/24', isPublicEntry: true },
            { key: 'zone-b', name: 'Zone B', purpose: 'pivot', cidr: '10.90.20.0/24', isPublicEntry: false },
            { key: 'zone-c', name: 'Zone C', purpose: 'target', cidr: '10.90.30.0/24', isPublicEntry: false },
          ],
          hosts: [
            { key: 'pivot-host', name: 'Pivot Host', zoneKey: 'zone-a', role: 'entry', privateIp: '10.90.10.10', exposePublic: true },
          ],
          publicEntry: { hostKey: 'pivot-host', protocols: [{ protocol: 'ssh', port: 22 }] },
        },
        compiledProvisionSpec: {
          topology: { vpcCidr: '10.90.0.0/16', entryHostKey: 'pivot-host' },
          networkZones: [],
          hosts: [
            {
              key: 'pivot-host',
              name: 'Pivot Host',
              role: 'entry',
              zoneKey: 'zone-a',
              primaryPrivateIp: '10.90.10.10',
              instanceTypePolicyKey: 'pivot-host-instance-type-policy',
              networkInterfaces: [
                { deviceIndex: 0, zoneKey: 'zone-a', privateIp: '10.90.10.10' },
                { deviceIndex: 1, zoneKey: 'zone-b', privateIp: '10.90.20.10' },
                { deviceIndex: 2, zoneKey: 'zone-c', privateIp: '10.90.30.10' },
              ],
            },
          ],
          natGateways: [],
          eips: [],
          snatEntries: [],
          dnatEntries: [],
          securityGroupRules: [],
          aclRules: [],
          bootstrapScripts: [],
          runtimeSelections: {
            imagePolicies: {},
            instanceTypePolicies: {
              'pivot-host-instance-type-policy': { mode: 'fixed', instanceType: 'ecs.e-c1m1.large' },
            },
          },
        },
        compiledSpec: {
          schemaVersion: '1.0.0',
          topology: {
            vpcCidr: '10.90.0.0/16',
            publicEntryHostKey: 'pivot-host',
            networkZoneKeys: ['zone-a', 'zone-b', 'zone-c'],
            hostKeys: ['pivot-host'],
          },
          resources: [
            {
              id: 'pivot-host',
              type: 'host',
              provider: 'alibaba_cloud',
              config: {
                label: 'Pivot Host',
                zoneKey: 'zone-a',
                role: 'entry',
                privateIp: '10.90.10.10',
                exposePublic: true,
                cpu: 2,
                memory: 2,
                instanceType: 'ecs.e-c1m1.large',
                instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.e-c1m1.large' },
              },
            },
          ],
        },
      })).rejects.toThrow('Host pivot-host has no saleable X86 on-demand candidate with 3 network interfaces');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('upgrades an economy fallback template when the host needs more than two network interfaces', async () => {
    const tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'open-tofu-multi-nic-provisioner-'));
    const moduleDir = path.join(tempRootDir, 'infra', 'module');
    const workspacesRootDir = path.join(tempRootDir, 'workspaces');
    const providerZipPath = path.join(tempRootDir, 'terraform-provider-alicloud_1.282.0_linux_amd64.zip');
    await fs.mkdir(moduleDir, { recursive: true });
    await fs.writeFile(providerZipPath, 'fake provider zip', 'utf8');

    const runner = {
      init: jest.fn().mockResolvedValue({ stdout: 'init ok', stderr: '' }),
      validate: jest.fn().mockResolvedValue({ stdout: 'validate ok', stderr: '' }),
      plan: jest.fn().mockResolvedValue({ stdout: 'plan ok', stderr: '' }),
      apply: jest.fn(persistSuccessfulApply),
      showPlan: jest.fn().mockResolvedValue(fixturePlan),
      output: jest.fn().mockResolvedValue({
        public_entry: { value: { host_role: 'entry', private_ip: '10.90.10.10' } },
        resource_summary: { value: { vpc_id: 'vpc-multi-nic' } },
      }),
      destroy: jest.fn().mockResolvedValue({ stdout: 'destroy ok', stderr: '' }),
    };
    const originalFetch = global.fetch;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);

      if (url.includes('Action=DescribeImages')) {
        return new Response(JSON.stringify({ RequestId: 'capacity-receipt', TotalCount: 1, Images: { Image: [{ ImageId: new URL(url).searchParams.get('ImageId'), Status: 'Available', Size: 40 }] } }), { status: 200 });
      }

      if (url.includes('Action=DescribeInstanceTypes')) {
        return {
          ok: true,
          json: async () => ({
            TotalCount: 3,
            InstanceTypes: {
              InstanceType: [
                { InstanceTypeId: 'ecs.e-c1m1.large', CpuArchitecture: 'x86_64', CpuCoreCount: 2, MemorySize: 2, EniQuantity: 2 },
                { InstanceTypeId: 'ecs.c6.xlarge', CpuArchitecture: 'x86_64', CpuCoreCount: 4, MemorySize: 8, EniQuantity: 3 },
                { InstanceTypeId: 'ecs.hfc6.xlarge', CpuArchitecture: 'x86_64', CpuCoreCount: 4, MemorySize: 8, EniQuantity: 3 },
              ],
            },
          }),
        } as Response;
      }

      if (url.includes('Action=DescribeAvailableResource')) {
        return {
          ok: true,
          json: async () => ({
            AvailableZones: {
              AvailableZone: {
                AvailableResources: {
                  AvailableResource: {
                    Type: 'InstanceType',
                    SupportedResources: {
                      SupportedResource: [
                        { Value: 'ecs.e-c1m1.large', Status: 'Available' },
                        { Value: 'ecs.c6.xlarge', Status: 'Available' },
                        { Value: 'ecs.hfc6.xlarge', Status: 'Available' },
                      ],
                    },
                  },
                },
              },
            },
          }),
        } as Response;
      }

      if (url.includes('Action=DescribePrice') && url.includes('InstanceType=ecs.c6.xlarge')) {
        return { ok: true, json: async () => ({ PriceInfo: { Price: { TradePrice: 0.7898 } } }) } as Response;
      }

      if (url.includes('Action=DescribePrice') && url.includes('InstanceType=ecs.hfc6.xlarge')) {
        return { ok: true, json: async () => ({ PriceInfo: { Price: { TradePrice: 0.90563333 } } }) } as Response;
      }

      throw new Error(`Unexpected request: ${url}`);
    });
    global.fetch = fetchMock as typeof global.fetch;

    try {
      const provisioner = new OpenTofuRangeProvisioner({
        runner,
        projectRootDir: tempRootDir,
        workspacesRootDir,
        env: {
          ALICLOUD_REGION: 'cn-hangzhou',
          ALICLOUD_ZONE_ID: 'cn-hangzhou-h',
          ALICLOUD_ACCESS_KEY: 'test-ak',
          ALICLOUD_SECRET_KEY: 'test-sk',
          ALICLOUD_PROVIDER_ZIP_PATH: providerZipPath,
          OPENTOFU_INSTANCE_TYPE: 'auto',
          OPENTOFU_IMAGE_ID: 'ubuntu_24_04_x64_20G_alibase_20260615.vhd',
          OPENTOFU_SYSTEM_DISK_CATEGORY: 'cloud_essd',
        },
      });

      await provisioner.create({
        rangeInstanceId: 'range-multi-nic',
        templateModulePath: 'infra/module',
        allocatedCidr: null,
        runtimeCredentials: testRuntimeCredentials,
        reportStep: async () => undefined,
        topologySpec: {
          vpcCidr: '10.90.0.0/16',
          networkZones: [
            { key: 'zone-a', name: 'Zone A', purpose: 'entry', cidr: '10.90.10.0/24', isPublicEntry: true },
            { key: 'zone-b', name: 'Zone B', purpose: 'pivot', cidr: '10.90.20.0/24', isPublicEntry: false },
            { key: 'zone-c', name: 'Zone C', purpose: 'target', cidr: '10.90.30.0/24', isPublicEntry: false },
          ],
          hosts: [
            { key: 'pivot-host', name: 'Pivot Host', zoneKey: 'zone-a', role: 'entry', privateIp: '10.90.10.10', exposePublic: true },
          ],
          publicEntry: { hostKey: 'pivot-host', protocols: [{ protocol: 'ssh', port: 22 }] },
        },
        compiledProvisionSpec: {
          topology: { vpcCidr: '10.90.0.0/16', entryHostKey: 'pivot-host' },
          networkZones: [],
          hosts: [
            {
              key: 'pivot-host',
              name: 'Pivot Host',
              role: 'entry',
              zoneKey: 'zone-a',
              primaryPrivateIp: '10.90.10.10',
              instanceTypePolicyKey: 'pivot-host-instance-type-policy',
              networkInterfaces: [
                { deviceIndex: 0, zoneKey: 'zone-a', privateIp: '10.90.10.10' },
                { deviceIndex: 1, zoneKey: 'zone-b', privateIp: '10.90.20.10' },
                { deviceIndex: 2, zoneKey: 'zone-c', privateIp: '10.90.30.10' },
              ],
            },
          ],
          natGateways: [],
          eips: [],
          snatEntries: [],
          dnatEntries: [],
          securityGroupRules: [],
          aclRules: [],
          bootstrapScripts: [],
          runtimeSelections: {
            imagePolicies: {},
            instanceTypePolicies: {
              'pivot-host-instance-type-policy': {
                mode: 'prefer-list',
                preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'],
              },
            },
          },
        },
        compiledSpec: {
          schemaVersion: '1.0.0',
          topology: {
            vpcCidr: '10.90.0.0/16',
            publicEntryHostKey: 'pivot-host',
            networkZoneKeys: ['zone-a', 'zone-b', 'zone-c'],
            hostKeys: ['pivot-host'],
          },
          resources: [
            {
              id: 'pivot-host',
              type: 'host',
              provider: 'alibaba_cloud',
              config: {
                label: 'Pivot Host',
                zoneKey: 'zone-a',
                role: 'entry',
                privateIp: '10.90.10.10',
                exposePublic: true,
                cpu: 2,
                memory: 2,
                instanceType: 'ecs.e-c1m1.large',
                instanceTypeStrategy: {
                  mode: 'prefer-list',
                  preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'],
                },
              },
            },
          ],
        },
      });

      const variables = JSON.parse(
        await fs.readFile(path.join(workspacesRootDir, 'range-multi-nic', 'range.auto.tfvars.json'), 'utf8'),
      );
      expect(variables.hosts).toEqual([
        expect.objectContaining({ key: 'pivot-host', instance_type: 'ecs.c6.xlarge' }),
      ]);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
});

describe('template-runtime-semantics', () => {
const metadata = {name:'Audit',slug:'audit',version:'v1',cloudProvider:'alibaba_cloud',iacType:'opentofu',modulePathOrRef:'infra/opentofu/modules/alicloud-enterprise-range'} as any;

function graph(): any {
  return {schemaVersion:'2.0.0', nodes:[
    {id:'r',kind:'router',label:'Router',routeRole:'egress',egressType:'internet',bindEip:false},
    {id:'s1',kind:'switch',label:'DMZ',zoneKey:'z1',cidr:'10.0.1.0/24',purpose:'dmz',aclRules:[],nat:{snatEnabled:true,dnatMappings:[{key:'http',targetHostId:'h',protocol:'tcp',externalPort:80,internalPort:80}]}},
    {id:'s2',kind:'switch',label:'Private',zoneKey:'z2',cidr:'10.0.2.0/24',purpose:'internal',aclRules:[],nat:{snatEnabled:false,dnatMappings:[]}},
    {id:'h',kind:'ecs',label:'Entry',instanceName:'Entry',hostName:'audit-host',zoneKey:'z1',role:'entry',privateIp:'10.0.1.10',image:'Test Image',imageName:'Test Image',imageId:'m-audit',platformImageAssetId:'asset-audit',cpu:2,memory:4,exposePublic:true,initScript:'',portGroups:[],dnatMappings:[],networkInterfaces:[],imageStrategy:{mode:'fixed',imageId:'m-audit'},instanceTypeStrategy:{mode:'auto'},nics:[
      {id:'n1',switchId:'s1',privateIp:'10.0.1.10',secondaryIps:['10.0.1.11'],securityGroupRulesMode:'custom',securityGroupRules:[{key:'sg-http',direction:'ingress',protocol:'tcp',portRange:'80/80',sourceCidr:'0.0.0.0/0',policy:'accept',priority:1}]},
      {id:'n2',switchId:'s2',privateIp:'10.0.2.10',secondaryIps:['10.0.2.11'],securityGroupRulesMode:'custom',securityGroupRules:[{key:'sg-ssh-private',direction:'ingress',protocol:'tcp',portRange:'22/22',sourceCidr:'10.0.2.0/24',policy:'accept',priority:1}]}
    ]}
  ],edges:[{id:'rs1',fromNodeId:'r',toNodeId:'s1',relationType:'manual'},{id:'rs2',fromNodeId:'r',toNodeId:'s2',relationType:'manual'},{id:'s1h',fromNodeId:'s1',toNodeId:'h',relationType:'manual'},{id:'s2h',fromNodeId:'s2',toNodeId:'h',relationType:'manual'}]};
}

function plan(payload: any): any {return buildEnterpriseProvisionPlan({rangeInstanceId:'audit',templateModulePath:metadata.modulePathOrRef,topologySpec:payload.topologySpec,compiledProvisionSpec:payload.compiledProvisionSpec,compiledSpec:payload.compiledSpec,allocatedCidr:null});}

function render(payload:any): any {return new AlibabaCloudOpenTofuRenderer().render({plan:plan(payload),rangeInstanceId:'audit',zoneId:'audit-zone',instanceType:'ecs.fake',hostInstanceTypes:{h:'ecs.fake'},imageId:'m-audit',hostPasswords:{},instancePassword:'test-only',allowedIngressCidr:'0.0.0.0/0',tags:{}});}

function repository(): any {return {getPlatformImageAssetById:async()=>({id:'asset-audit',imageId:'m-audit',enabled:true,visibility:'platform'}),createRangeTemplate:async(input:any)=>({id:'template-audit',revision:1,...input}),listCreatorUsernames:async()=>[]};}

describe('template runtime semantics',()=>{
  it('rejects images from Beijing and Hangzhou in the same workspace and names both nodes and regions', async () => {
    const workspace = { cloudWorkspaceId: 'fixture-workspace', provider: 'alibaba_cloud' as const, accountUid: '111' };
    const images = [
      { id: 'asset-beijing', imageId: 'm-beijing', regionId: 'cn-beijing' },
      { id: 'asset-hangzhou', imageId: 'm-hangzhou', regionId: 'cn-hangzhou' },
    ].map(image => ({ ...workspace, ...image, enabled: true, visibility: 'platform' }));
    const getPlatformImageAssetById = jest.fn(async (id: string) => images.find(image => image.id === id) ?? null);
    const service = new RangeTemplatesService({ ...repository(), getPlatformImageAssetById });
    const nodes = images.map((image, index) => ({
      id: `host-${index}`, kind: 'ecs', label: index === 0 ? '北京入口' : '杭州应用',
      platformImageAssetId: image.id, imageId: image.imageId,
      imageStrategy: { mode: 'fixed', imageId: image.imageId },
    }));

    await expect(runInCloudWorkspace(workspace, () => service.assertTopologyGraphEcsImageSelections(
      { nodes }, { id: 'owner', role: 'user' },
    ))).rejects.toThrow(/北京入口.*cn-beijing.*杭州应用.*cn-hangzhou/);
    expect(getPlatformImageAssetById.mock.calls.map(([id]) => id)).toEqual(['asset-beijing', 'asset-hangzhou']);
  });
  it('rejects duplicate Alibaba backend ports before creating cloud resources',()=>{
    const value=graph(); value.nodes[1].nat.dnatMappings.push({key:'same-backend',targetHostId:'h',protocol:'tcp',externalPort:38080,internalPort:80});
    expect(()=>compileTemplateTopology(value,metadata)).toThrow('阿里云 DNAT 后端协议、IP 和端口重复');
    expect(()=>compileTemplateTopology(value,{...metadata,cloudProvider:'tencent_cloud'})).not.toThrow();
  });
  it('keeps distinct Alibaba protocols and mapped NIC backend addresses valid',()=>{
    const value=graph(); value.nodes[2].nat.dnatMappings=[{key:'other-nic',targetHostId:'h',protocol:'tcp',externalPort:38080,internalPort:80}];
    expect(()=>compileTemplateTopology(value,metadata)).not.toThrow();
    const payload:any=compileTemplateTopology(graph(),metadata); const duplicate={...payload.compiledProvisionSpec.dnatEntries[0],key:'second',externalPort:38080};
    payload.compiledProvisionSpec.dnatEntries.push(duplicate);
    expect(()=>render(payload)).toThrow('backend protocol, IP and internal port must be unique');
  });
  it('keeps Tencent identity on every host and derived network resource',()=>{
    const payload:any=compileTemplateTopology(graph(),{...metadata,cloudProvider:'tencent_cloud',modulePathOrRef:'infra/opentofu/modules/tencentcloud-enterprise-range'});
    expect(payload.scenarioTemplateSpec.metadata.cloudProvider).toBe('tencent_cloud');
    expect(payload.compiledProvisionSpec.identity.cloudProvider).toBe('tencent_cloud');
    expect(payload.compiledSpec.resources.every((resource:any)=>resource.provider==='tencent_cloud')).toBe(true);
    expect(payload.compiledSpec.resources.some((resource:any)=>resource.type==='nat_gateway')).toBe(true);
    expect(payload.compiledProvisionSpec.dnatEntries).toHaveLength(1);
    expect(payload.scenarioTemplateSpec.runtimePreferences.instanceTypePolicies[0].preferredInstanceTypes).toBeUndefined();
    expect(payload.scenarioTemplateSpec.runtimePreferences.instanceTypePolicies[0].mode).toBe('auto');
  });
  it('restores Tencent metadata without silently compiling it as Alibaba',()=>{
    expect(metadataFromTemplate({...metadata,cloudProvider:'tencent_cloud'}).cloudProvider).toBe('tencent_cloud');
    expect(()=>metadataFromTemplate({...metadata,cloudProvider:'unsupported'})).toThrow('Unsupported');
  });
  it('rejects Tencent DNAT-only entry instead of silently enabling its default SNAT',()=>{
    const value=graph(); value.nodes[1].nat.snatEnabled=false;
    expect(()=>compileTemplateTopology(value,{...metadata,cloudProvider:'tencent_cloud'})).toThrow('必须显式开启 SNAT');
    expect(()=>compileTemplateTopology(value,metadata)).not.toThrow();
  });
  it('preserves primary and secondary NIC auxiliary IPs through rendering',()=>{
    const payload:any=compileTemplateTopology(graph(),metadata); const vars=render(payload);
    expect(payload.topologyGraph.nodes.find((n:any)=>n.id==='h').nics[0].secondaryIps).toEqual(['10.0.1.11']);
    expect(vars.host_network_interfaces[0].interfaces[0].secondary_private_ips).toEqual(['10.0.1.11']);
    expect(vars.host_network_interfaces[0].interfaces[1].secondary_private_ips).toEqual(['10.0.2.11']);
    expect(vars.host_network_interfaces[0].interfaces.map((nic:any)=>nic.nic_id)).toEqual(['n1','n2']);
  });
  it('targets each NIC rule to its own device index',()=>{
    const vars=render(compileTemplateTopology(graph(),metadata));
    expect(vars.security_group_rules).toHaveLength(2);
    expect(vars.security_group_rules.every((r:any)=>r.target_host_key==='h')).toBe(true);
    expect(vars.security_group_rules.map((r:any)=>r.target_device_index)).toEqual([0,1]);
  });
  it('assigns distinct stable DNAT keys to TCP and UDP at the same port',()=>{
    const g=graph();g.nodes[1].nat.dnatMappings.push({key:'http-udp',targetHostId:'h',protocol:'udp',externalPort:80,internalPort:80});
    const vars=render(compileTemplateTopology(g,metadata));
    expect(vars.dnat_entries.map((r:any)=>r.protocol)).toEqual(['tcp','udp']);
    expect(vars.dnat_entries.map((r:any)=>r.key)).toEqual(['dnat-h-tcp-80','dnat-h-udp-80']);
  });
  it('API rejects invalid graphs and executable firewall tampering before persistence',async()=>{
    const payload:any=compileTemplateTopology(graph(),metadata);
    payload.topologyGraph.nodes=payload.topologyGraph.nodes.filter((n:any)=>n.kind!=='router');payload.topologyGraph.edges=[];
    payload.compiledProvisionSpec.securityGroupRules[0].portRange='-1/-1';
    payload.compiledProvisionSpec.securityGroupRules[0].protocol='all';
    const repo=repository();repo.createRangeTemplate=jest.fn();
    const service=new RangeTemplatesService(repo);
    await expect(service.create({name:'Tampered',...payload},{id:'owner',role:'user'})).rejects.toThrow('Router');
    const firewall:any=compileTemplateTopology(graph(),metadata);
    firewall.compiledProvisionSpec.securityGroupRules[0].protocol='all';
    firewall.compiledProvisionSpec.securityGroupRules[0].portRange='-1/-1';
    await expect(service.create({name:metadata.name,...firewall},{id:'owner',role:'user'})).rejects.toThrow('compiledProvisionSpec does not match');
    expect(repo.createRangeTemplate).not.toHaveBeenCalled();
  });
  it('carries custom hostnames into renderer and root wrapper types',()=>{
    const payload:any=compileTemplateTopology(graph(),metadata);const vars=render(payload);
    expect(payload.topologyGraph.nodes.find((n:any)=>n.id==='h').hostName).toBe('audit-host');
    expect(vars.hosts[0].host_name).toBe('audit-host');
    const wrapper=buildRootWrapperFiles(metadata.modulePathOrRef);
    const hostDefinition=wrapper['variables.tf'].split('variable "hosts"')[1].split('variable "host_network_interfaces"')[0];
    expect(hostDefinition).toContain('host_name');
  });
  it.each(['sourceCidr','priority','policy','direction','protocol'])('rejects invalid ACL %s during detection',(field)=>{
    const g=graph();g.nodes[1].aclRules=[{key:'bad',direction:'inbound',protocol:'tcp',portRange:'80/80',sourceCidr:'invalid-cidr',policy:'typo',priority:999999}];
    const bad:any={key:'bad',direction:'inbound',protocol:'tcp',portRange:'80/80',sourceCidr:'0.0.0.0/0',policy:'allow',priority:1};
    bad[field]=field==='priority'?999999:'invalid';
    g.nodes[1].aclRules=[bad];
    expect(()=>compileTemplateTopology(g,metadata)).toThrow(/规则/);
  });
  it('creates isolated multi-ECS templates concurrently for separate users',async()=>{
    const g=graph();const second=structuredClone(g.nodes[3]);
    Object.assign(second,{id:'internal',label:'Internal',hostName:'internal-host',zoneKey:'z2',privateIp:'10.0.2.20',exposePublic:false,nics:[{id:'internal-nic',switchId:'s2',privateIp:'10.0.2.20',secondaryIps:[],securityGroupRules:[]}]});
    g.nodes.push(second);g.edges.push({id:'s2-internal',fromNodeId:'s2',toNodeId:'internal',relationType:'manual'});
    const repo=repository();repo.createRangeTemplate=jest.fn(async(input:any)=>({id:input.ownerUserId,revision:1,...input}));
    const service=new RangeTemplatesService(repo);
    const results=await Promise.all(['alice','bob'].map(id=>service.create({name:metadata.name,...compileTemplateTopology(g,metadata), creatorUserId:'spoofed-creator', createdBy:'spoofed-creator', ownerUserId:'spoofed-owner'} as any,{id,role:'user'})));
    expect(results.map(result=>result.ownerUserId)).toEqual(['alice','bob']);
    expect(results[0].topologySpec!.hosts).toHaveLength(2);
    expect(repo.createRangeTemplate).toHaveBeenCalledTimes(2);
    expect(repo.createRangeTemplate.mock.calls.map(([input]: any[]) => input.creatorUserId)).toEqual(['alice','bob']);
  });
  it('preserves legacy host rules and NICs without new scoping fields',()=>{
    const payload:any=compileTemplateTopology(graph(),metadata);
    for(const rule of payload.compiledProvisionSpec.securityGroupRules)delete rule.targetDeviceIndex;
    for(const nic of payload.compiledProvisionSpec.hosts[0].networkInterfaces)delete nic.nicId;
    const vars=render(payload);
    expect(vars.security_group_rules.every((rule:any)=>rule.target_device_index===undefined)).toBe(true);
    expect(vars.host_network_interfaces[0].interfaces.every((nic:any)=>nic.nic_id===undefined)).toBe(true);
  });
});
});

describe('range-template-detail', () => {
async function createPrivateImageAsset(
  repository: ReturnType<typeof createMemoryAdminRepository>,
  ownerUserId: string,
) {
  await repository.upsertImageSnapshots({
    provider: 'alibaba_cloud',
    accountUid: null,
    regionId: 'cn-hangzhou',
    scope: 'custom',
    snapshots: [
      {
        imageId: 'm-owner-image',
        sourceImageName: 'Owner Image',
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date('2026-07-21T00:00:00.000Z'),
      },
    ],
  });
  const [snapshot] = await repository.listImageSnapshots({
    provider: 'alibaba_cloud',
    accountUid: null,
    regionId: 'cn-hangzhou',
    scope: 'custom',
    imageId: 'm-owner-image',
  });

  return repository.collectPlatformImageAsset({
    snapshotId: snapshot!.id,
    displayName: '我的渗透靶机',
    ownerUserId,
    visibility: 'private',
  });
}

function createCompleteTopology(imageAsset: { id: string; imageId: string; displayName: string }) {
  const topologySpec = {
    vpcCidr: '10.0.0.0/16',
    networkZones: [
      {
        key: 'core',
        name: 'Core',
        purpose: 'business-zone',
        cidr: '10.0.0.0/24',
        isPublicEntry: true,
      },
    ],
    hosts: [
      {
        key: 'ecs-1',
        name: 'ECS 1',
        zoneKey: 'core',
        role: 'entry',
        privateIp: '10.0.0.10',
        exposePublic: true,
      },
    ],
    publicEntry: {
      hostKey: 'ecs-1',
      protocols: [{ protocol: 'ssh', port: 22 }],
    },
  };
  return completeTemplatePayload(topologySpec, imageAsset);
}

describe('RangeTemplatesService getById', () => {
  it('rejects publishing a legacy ECS topology that directly references an Alibaba Cloud image', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({
      id: 'user-1',
      username: 'test',
      passwordHash: 'hash',
      role: 'user',
    });
    const template = await repository.createRangeTemplate({
      name: '旧版企业攻防靶场',
      slug: 'legacy-enterprise-range',
      version: 'v1.0.0',
      createdBy: 'user-1',
      ownerUserId: 'user-1',
      modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
      topologySpec: {
        vpcCidr: '10.0.0.0/16',
        networkZones: [{ key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.0.0.0/24' }],
        hosts: [{ key: 'ecs-1', name: 'ECS 1', zoneKey: 'core', role: 'host', privateIp: '10.0.0.10' }],
        publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      topologyGraph: {
        schemaVersion: '2.0.0',
        nodes: [
          {
            id: 'ecs-1',
            kind: 'ecs',
            label: 'ECS 1',
            imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd',
            imageStrategy: { mode: 'fixed', imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd' },
          },
        ],
        edges: [],
      },
    });
    const service = new RangeTemplatesService(repository);

    await expect(
      service.publishToPlatform(template.id, template.revision, { id: 'user-1', role: 'user' }),
    ).rejects.toThrow('ECS 1 请选择镜像');
  });

  it('rejects an ECS that references a public image directly instead of a permitted image asset', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({
      id: 'user-1',
      username: 'test',
      passwordHash: 'hash',
      role: 'user',
    });

    const service = new RangeTemplatesService(repository);

    await expect(
      service.create(
        {
          name: '企业攻防靶场',
          topologySpec: {
            vpcCidr: '10.0.0.0/16',
            networkZones: [
              {
                key: 'core',
                name: 'Core',
                purpose: 'business-zone',
                cidr: '10.0.0.0/24',
              },
            ],
            hosts: [
              {
                key: 'ecs-1',
                name: 'ECS 1',
                zoneKey: 'core',
                role: 'host',
                privateIp: '10.0.0.10',
              },
            ],
            publicEntry: {
              hostKey: 'ecs-1',
              protocols: [{ protocol: 'ssh', port: 22 }],
            },
          },
          topologyGraph: {
            schemaVersion: '2.0.0',
            nodes: [
              {
                id: 'ecs-1',
                kind: 'ecs',
                label: 'ECS 1',
                image: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd',
                imageId: 'ubuntu_22_04_x64_20G_alibase_20260615.vhd',
              },
            ],
            edges: [],
          },
          scenarioTemplateSpec: {},
          compiledProvisionSpec: {},
          compiledSpec: {},
        },
        { id: 'user-1', role: 'user' },
      ),
    ).rejects.toThrow('ECS 1 请选择镜像');
  });

  it('rejects compiled ECS data that diverges from the selected image asset', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({
      id: 'user-1',
      username: 'test',
      passwordHash: 'hash',
      role: 'user',
    });
    const imageAsset = await createPrivateImageAsset(repository, 'user-1');
    const service = new RangeTemplatesService(repository);
    const topology = createCompleteTopology(imageAsset);

    await expect(
      service.create(
        {
          name: '企业攻防靶场',
          ...topology,
          compiledSpec: {
            ...topology.compiledSpec,
            resources: topology.compiledSpec.resources.map((resource) =>
              resource.id === 'ecs-1'
                ? {
                    ...resource,
                    config: {
                      ...resource.config,
                      imageId: 'm-unapproved-image',
                      imageStrategy: { mode: 'fixed', imageId: 'm-unapproved-image' },
                    },
                  }
                : resource,
            ),
          },
        },
        { id: 'user-1', role: 'user' },
      ),
    ).rejects.toThrow('ecs-1 的编译镜像配置与所选镜像不一致');
  });

  it('returns the owner-visible topology without internal draft or version fields', async () => {
    const repository = createMemoryAdminRepository();
    await repository.createPlatformUser({
      id: 'user-1',
      username: 'test',
      passwordHash: 'hash',
      role: 'user',
    });
    const imageAsset = await createPrivateImageAsset(repository, 'user-1');

    const service = new RangeTemplatesService(repository);
    const created = await service.create(
      {
        name: '企业攻防靶场',
        ...createCompleteTopology(imageAsset),
      },
      { id: 'user-1', role: 'user' },
    );

    const fetched = await service.getById(created.id, { id: 'user-1', role: 'user' });

    expect(fetched).toEqual(
      expect.objectContaining({
        id: created.id,
        createdBy: 'test',
        revision: 1,
        status: 'private',
        topologyGraph: expect.objectContaining({
          nodes: expect.arrayContaining([expect.objectContaining({ id: 'ecs-1' })]),
        }),
      }),
    );
    expect(fetched).not.toHaveProperty('version');
    expect(fetched).not.toHaveProperty('currentDraftVersion');
    expect(fetched).not.toHaveProperty('currentPublishedVersion');
  });
});
});
