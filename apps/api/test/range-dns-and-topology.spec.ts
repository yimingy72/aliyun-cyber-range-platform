import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import {
  compileTemplateTopology,
  metadataFromTemplate,
  type ScenarioGraphDraft,
  type TemplateAuthoringMetadata,
  validateHostDnsConfig,
} from '@aliyun-cyber-range/scenario-runtime/compiled';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CreateRangeTemplateDto, SaveRangeTemplateTopologyDto } from '../src/admin/dto/range-template.dto';
import { signAliyunRpcQuery } from '../src/admin/image-catalog-rpc-signer';
import { publicDnsVerification } from '../src/admin/range-dns-types';
import {
  deployedDnsPolicy,
  parseDnsReadback,
  RangeDnsVerificationService,
} from '../src/admin/range-dns-verification.service';
import {
  assertExistingHostBootstrapUnchanged,
  RangeInstancesService,
} from '../src/admin/range-instances.service';
import { RangeNetworkDiagnosticsService } from '../src/admin/range-network-diagnostics.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import { collectPlatformImageAssetQuery } from '../src/database/admin-queries';
import {
  buildEnterpriseProvisionPlan,
  type EnterpriseProvisionPlan,
} from '../src/provisioning/enterprise-provision-plan';
import {
  OpenTofuRangeProvisioner,
  resolveAliyunWindowsDnsHostImages,
} from '../src/provisioning/open-tofu-range-provisioner';
import { AlibabaCloudOpenTofuRenderer } from '../src/provisioning/renderers/alibaba-cloud-opentofu-renderer';
import {
  buildWindowsDnsConfigurationScript,
  buildWindowsDnsUserData,
  buildWindowsDnsVerificationScript,
  WINDOWS_DNS_RESULT_PREFIX,
} from '../src/provisioning/renderers/guest-dns-scripts';
import { buildRootWrapperFiles } from '../src/provisioning/root-wrapper-template';
import { fixturePlan, persistSuccessfulApply } from './opentofu-state-fixture';
import { completeTemplatePayload } from './support/complete-template-payload';
import { createPrismaStub } from './support/prisma-stub';

describe('host-dns-model & Windows guest DNS scripts', () => {
  const metadata: TemplateAuthoringMetadata = {
    name: 'DNS test',
    slug: 'dns-test',
    version: 'v1',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
  };
  const dns = { servers: ['10.0.1.10', '10.0.1.11'], nicIds: ['nic-secondary'], domain: 'ad.test' };
  const graph = (): ScenarioGraphDraft => ({
    schemaVersion: '2.0.0',
    nodes: [
      {
        id: 'router',
        kind: 'router',
        label: 'Router',
        routeRole: 'egress',
        egressType: 'internet',
        bindEip: false,
      },
      {
        id: 'switch',
        kind: 'switch',
        label: 'DMZ',
        zoneKey: 'dmz',
        cidr: '10.0.1.0/24',
        purpose: 'dmz',
        aclRules: [],
        nat: {
          snatEnabled: true,
          dnatMappings: [
            { key: 'http', targetHostId: 'host', externalPort: 80, internalPort: 80, protocol: 'tcp' },
          ],
        },
      },
      {
        id: 'switch-secondary',
        kind: 'switch',
        label: 'Internal',
        zoneKey: 'internal',
        cidr: '10.0.2.0/24',
        purpose: 'internal',
        aclRules: [],
        nat: { snatEnabled: false, dnatMappings: [] },
      },
      {
        id: 'host',
        kind: 'ecs',
        label: 'Windows',
        zoneKey: 'dmz',
        role: 'entry',
        privateIp: '10.0.1.20',
        image: 'Windows',
        imageId: 'test-image',
        exposePublic: true,
        initScript: '',
        dnatMappings: [],
        networkInterfaces: [],
        portGroups: [],
        imageStrategy: { mode: 'fixed', imageId: 'test-image' },
        instanceTypeStrategy: { mode: 'auto' },
        nics: [
          {
            id: 'nic-primary',
            switchId: 'switch',
            privateIp: '10.0.1.20',
            secondaryIps: [],
            securityGroupRules: [],
          },
          {
            id: 'nic-secondary',
            switchId: 'switch-secondary',
            privateIp: '10.0.2.20',
            secondaryIps: ['10.0.2.21'],
            securityGroupRules: [],
          },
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
  const plan = (payload: any) =>
    buildEnterpriseProvisionPlan({
      rangeInstanceId: 'dns-test',
      templateModulePath: metadata.modulePathOrRef,
      ...payload,
      allocatedCidr: null,
    });

  it('preserves NIC identity & DNS through compilation/provisioning, validates DTO & server order, and rejects invalid/executable DNS', async () => {
    for (const cloudProvider of ['alibaba_cloud', 'tencent_cloud'] as const) {
      const payload: any = compileTemplateTopology(graph(), { ...metadata, cloudProvider });
      expect(payload.topologyGraph.nodes.find((n: any) => n.id === 'host').dns).toEqual(dns);
      const res = plan(payload);
      expect(res.hostDefinitions[0].dns).toEqual(dns);
      expect(res.hostNetworkInterfaces[0].interfaces[1]).toMatchObject({
        nicId: 'nic-secondary',
        deviceIndex: 1,
        zoneKey: 'internal',
        privateIp: '10.0.2.20',
        secondaryIps: ['10.0.2.21'],
      });
    }
    const payload: any = compileTemplateTopology(graph(), metadata);
    expect(plan({ compiledSpec: payload.compiledSpec }).hostDefinitions[0].dns).toEqual(dns);
    const legacy = graph();
    delete (legacy.nodes[3] as any).dns;
    expect(plan(compileTemplateTopology(legacy, metadata)).hostDefinitions[0]).not.toHaveProperty('dns');
    payload.compiledProvisionSpec.hosts[0].dns = { ...dns, nicIds: ['another-host-nic'] };
    expect(() => plan(payload)).toThrow(/nicIds/);
    expect(
      validateHostDnsConfig({ servers: ['127.0.0.1'], nicIds: ['nic-primary'] }, ['nic-primary']).servers,
    ).toEqual(['127.0.0.1']);
    expect(
      validateHostDnsConfig({ servers: ['10.0.1.11', '10.0.1.10'], nicIds: ['nic-primary'] }, [
        'nic-primary',
      ]),
    ).toEqual({ servers: ['10.0.1.11', '10.0.1.10'], nicIds: ['nic-primary'] });
    for (const bad of [
      null,
      { ...dns, servers: [] },
      { ...dns, servers: ['10.0.0.1;Stop-Computer'] },
      { ...dns, nicIds: ['foreign-nic'] },
      { ...dns, domain: 'ad.test;shutdown' },
      { ...dns, typo: true },
    ]) {
      const v = graph();
      (v.nodes[3] as any).dns = bad;
      expect(() => compileTemplateTopology(v, metadata)).toThrow(/dns/);
    }

    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const makeDto = () => ({
      name: 'Windows DNS DTO',
      expectedRevision: 1,
      topologySpec: {
        vpcCidr: '10.0.0.0/16',
        networkZones: [
          { key: 'dmz', name: 'DMZ', purpose: 'dmz', cidr: '10.0.10.0/24', isPublicEntry: true },
        ],
        hosts: [
          {
            key: 'windows',
            name: 'Windows',
            hostName: 'member',
            zoneKey: 'dmz',
            role: 'entry',
            privateIp: '10.0.10.20',
            exposePublic: true,
            dns,
          },
        ],
        publicEntry: { hostKey: 'windows', protocols: [{ protocol: 'rdp', port: 3389 }] },
        executionPolicies: {},
      },
      topologyGraph: {},
      scenarioTemplateSpec: {},
      compiledProvisionSpec: {},
      compiledSpec: {},
    });
    const runPipe = (
      metatype: typeof CreateRangeTemplateDto | typeof SaveRangeTemplateTopologyDto,
      v: any,
    ) => {
      const body = structuredClone(v);
      if (metatype === CreateRangeTemplateDto) delete body.expectedRevision;
      else delete body.name;
      return pipe.transform(body, { type: 'body', metatype });
    };
    expect((await runPipe(CreateRangeTemplateDto, makeDto())).topologySpec.hosts[0]).toMatchObject({ dns });
    expect((await runPipe(SaveRangeTemplateTopologyDto, makeDto())).topologySpec.hosts[0]).toMatchObject({
      dns,
    });
    for (const invalid of [
      { ...dns, typo: true },
      { ...dns, servers: ['10.0.10.10;whoami'] },
      { ...dns, domain: 'lab.example;whoami' },
    ]) {
      const bad = makeDto();
      (bad.topologySpec.hosts[0] as any).dns = invalid;
      await expect(runPipe(CreateRangeTemplateDto, bad)).rejects.toBeInstanceOf(BadRequestException);
    }
    const extra = makeDto();
    (extra.topologySpec.hosts[0] as any).provider = 'tencent_cloud';
    await expect(runPipe(CreateRangeTemplateDto, extra)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('builds safe Windows DNS startup/verification scripts, rejects injection/oversized/mixed scripts, and merges renderer per-host payloads', () => {
    const base = {
      dns: { servers: ['10.0.1.10', '10.0.2.10'], nicIds: ['nic-secondary'], domain: 'lab.example' },
      interfaces: [
        { nicId: 'nic-primary', privateIp: '10.0.1.20' },
        { nicId: 'nic-secondary', privateIp: '10.0.2.20' },
      ],
    };
    const startup = buildWindowsDnsUserData({
      ...base,
      provider: 'alicloud',
      scripts: [
        { type: 'shell', content: '[powershell]\nWrite-Output "USER_INITIALIZATION"' },
        { type: 'powershell', content: '<powershell>\nWrite-Output "SECOND_SCRIPT"\n</powershell>' },
      ],
    });
    expect(startup.startsWith('[powershell]\n')).toBe(true);
    expect(startup.match(/\[powershell\]/g)).toHaveLength(1);
    expect(startup.indexOf('Write-DnsBaseline $dnsResult.observedInterfaces')).toBeLessThan(
      startup.indexOf('Set-DnsClientServerAddress -InterfaceIndex $adapter.index'),
    );
    expect(startup.indexOf("if ($dnsResult.status -ne 'verified') { throw")).toBeLessThan(
      startup.indexOf('USER_INITIALIZATION'),
    );
    expect(startup).toContain('SetDNSServerSearchOrder');
    expect(startup).not.toContain('Set-NetIPAddress');
    expect(Buffer.byteLength(startup)).toBeLessThan(16 * 1024);

    const verify = buildWindowsDnsVerificationScript({ ...base, verificationNonce: '1234-nonce' });
    for (const token of [
      'Get-DnsClientServerAddress -InterfaceIndex $adapter.index',
      '_ldap._tcp.dc._msdcs.',
      "method='ad_srv'",
      "verificationNonce='1234-nonce'",
      WINDOWS_DNS_RESULT_PREFIX,
      '$dnsResult.baseline = Read-DnsBaseline',
    ])
      expect(verify).toContain(token);
    for (const forbidden of [
      'Set-DnsClientServerAddress -InterfaceIndex',
      '.SetDNSServerSearchOrder(',
      'dns-result.json',
    ])
      expect(verify).not.toContain(forbidden);
    expect(buildWindowsDnsVerificationScript({ ...base, dns: { ...base.dns, domain: undefined } })).toContain(
      "method='readback'",
    );

    for (const badDns of [
      { servers: ['10.0.1.10;whoami'], nicIds: ['nic-secondary'] },
      { servers: ['10.0.1.10', '10.0.1.10'], nicIds: ['nic-secondary'] },
      { servers: ['10.0.1.10'], nicIds: ['missing'] },
      { servers: ['10.0.1.10'], nicIds: ['nic-secondary', 'nic-secondary'] },
      { servers: ['10.0.1.10'], nicIds: ['nic-secondary'], domain: "lab.example';whoami" },
    ]) {
      expect(() =>
        buildWindowsDnsUserData({ ...base, dns: badDns, provider: 'alicloud', scripts: [] }),
      ).toThrow();
    }
    for (const content of [
      '#!/bin/bash\necho bad',
      '#cloud-config\nruncmd: []',
      '[bat]\necho bad',
      '[powershell]\nWrite-Output ok\n[powershell]\nWrite-Output duplicate',
      '<powershell>\nWrite-Output bad',
    ]) {
      expect(() =>
        buildWindowsDnsUserData({ ...base, provider: 'alicloud', scripts: [{ type: 'shell', content }] }),
      ).toThrow();
    }
    expect(() =>
      buildWindowsDnsUserData({
        ...base,
        provider: 'alicloud',
        scripts: [{ type: 'powershell', content: '# ' + '中'.repeat(12000) }],
      }),
    ).toThrow('32 KiB');
    for (const badId of [
      "nic'1;whoami",
      'nic\u2018;whoami',
      'nic\u2019;whoami',
      'nic\u201a;whoami',
      'nic\u201b;whoami',
      'nic with space',
      '-leading-dash',
    ]) {
      expect(() =>
        buildWindowsDnsConfigurationScript({
          dns: { servers: ['10.0.1.10'], nicIds: [badId] },
          interfaces: [{ nicId: badId, privateIp: '10.0.1.20' }],
        }),
      ).toThrow();
    }
    expect(
      buildWindowsDnsVerificationScript({
        dns: { servers: ['10.0.1.10'], nicIds: ['nic_01:eth0.1'], domain: 'corp.local' },
        interfaces: [{ nicId: 'nic_01:eth0.1', privateIp: '10.0.1.20' }],
        verificationNonce: 'nonce-1234',
      }),
    ).toContain("nicId='nic_01:eth0.1'");

    const p = {
      resourceNamePrefix: 'fixture',
      entryHostKey: 'h1',
      network: { vpcCidr: '10.0.0.0/16', secondaryVpcCidrs: [], dmzCidr: '', officeCidr: '', serverCidr: '' },
      networkZones: [],
      hostDefinitions: [
        { key: 'h1', name: 'Member', hostName: null, zoneKey: 'z', privateIp: '10.0.1.20', dns: base.dns },
        { key: 'h2', name: 'Other', hostName: null, zoneKey: 'z', privateIp: '10.0.1.21' },
      ],
      hostNetworkInterfaces: [
        {
          hostKey: 'h1',
          interfaces: [{ nicId: 'nic-secondary', deviceIndex: 0, zoneKey: 'z', privateIp: '10.0.2.20' }],
        },
      ],
      bootstrapScripts: [
        {
          key: 'init',
          name: 'Init',
          type: 'shell',
          content: '[powershell]\nWrite-Output ok',
          targetHostKeys: ['h1', 'h2'],
        },
      ],
      natGateways: [],
      eipDefinitions: [],
      securityGroupRules: [],
      aclDefinitions: [],
      snatEntries: [],
      dnatEntries: [],
      runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} },
      hosts: { publicEntry: {}, officePrimary: {}, serverPrimary: {} },
    } as unknown as EnterpriseProvisionPlan;
    const rInput = {
      plan: p,
      rangeInstanceId: 'r',
      zoneId: 'zone',
      instanceType: 'ecs.fixture',
      hostInstanceTypes: {},
      imageId: 'm-fixture',
      hostPasswords: {},
      instancePassword: 'fixture',
      allowedIngressCidr: '0.0.0.0/0',
      tags: {},
    };
    expect(() => new AlibabaCloudOpenTofuRenderer().render(rInput)).toThrow('verified Windows');
    const rendered = new AlibabaCloudOpenTofuRenderer().render({ ...rInput, hostWindows: { h1: true } });
    expect(rendered.bootstrap_scripts[0]).toEqual({
      key: 'init',
      name: 'Init',
      type: 'shell',
      content: '[powershell]\nWrite-Output ok',
      target_host_keys: ['h2'],
    });
    expect(rendered.bootstrap_scripts[1]).toMatchObject({ type: 'powershell', target_host_keys: ['h1'] });
  });
});

describe('host-dns-image-os & multi-nic-provisioner', () => {
  const runtimeConfig = {
    accessKeyId: 'fixture-ak',
    accessKeySecret: 'fixture-sk',
    defaultRegion: 'cn-hangzhou',
    defaultZoneId: 'cn-hangzhou-h',
  };
  const input = {
    hosts: [{ key: 'member-a', dns: {} }, { key: 'member-b', dns: {} }, { key: 'linux' }],
    hostImageIds: { 'member-a': 'm-windows', 'member-b': 'm-windows', linux: 'm-linux' },
    fallbackImageId: 'm-fallback',
    runtimeConfig,
  };
  const windows = {
    TotalCount: 1,
    Images: {
      Image: [
        { ImageId: 'm-windows', Status: 'Available', OSType: 'windows', Platform: 'Windows Server 2019' },
      ],
    },
  };
  afterEach(() => jest.restoreAllMocks());

  it('verifies Alibaba Windows image OS/availability/skipImageOsCheck and rejects mismatched or incomplete DescribeImages payloads', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true, json: async () => windows } as Response);
    await expect(
      resolveAliyunWindowsDnsHostImages({ ...input, hosts: [{ key: 'linux' }] }),
    ).resolves.toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(resolveAliyunWindowsDnsHostImages(input)).resolves.toEqual({
      'member-a': true,
      'member-b': true,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const req = new URL(String(fetchSpy.mock.calls[0][0]));
    expect([req.hostname, req.searchParams.get('ImageId')]).toEqual([
      'ecs.cn-hangzhou.aliyuncs.com',
      'm-windows',
    ]);

    for (const fields of [
      { OSType: 'linux', Platform: 'Ubuntu' },
      { OSType: undefined, Platform: 'Windows Server 2019' },
      { OSType: 'windows', Platform: 'Ubuntu' },
      { OSType: 'windows', Status: 'Unavailable' },
      { OSType: 'windows', ImageId: 'm-other' },
    ]) {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], ...fields }] } }),
      } as Response);
      await expect(resolveAliyunWindowsDnsHostImages(input)).rejects.toThrow('officially identified Windows');
    }
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({
        TotalCount: 1,
        Images: { Image: [{ ...windows.Images.Image[0], OSType: 'linux', Platform: 'Customized Linux' }] },
      }),
    } as Response);
    await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: true })).resolves.toEqual({
      'member-a': true,
      'member-b': true,
    });
    await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: false })).rejects.toThrow(
      'officially identified Windows',
    );
    for (const bad of [
      { TotalCount: 0, Images: { Image: [] } },
      { TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], Status: 'Unavailable' }] } },
      { TotalCount: 1, Images: { Image: [{ ...windows.Images.Image[0], ImageId: 'm-other' }] } },
      { ...windows, TotalCount: 2 },
    ]) {
      fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => bad } as Response);
      await expect(resolveAliyunWindowsDnsHostImages({ ...input, skipImageOsCheck: true })).rejects.toThrow(
        'available image',
      );
    }
    for (const bad of [
      null,
      {},
      { TotalCount: 0, Images: { Image: [] } },
      { ...windows, TotalCount: 2 },
      { TotalCount: 1, Images: { Image: windows.Images.Image.concat(windows.Images.Image) } },
    ]) {
      fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => bad } as Response);
      await expect(resolveAliyunWindowsDnsHostImages(input)).rejects.toThrow(
        bad === null ? 'returned an invalid response' : 'officially identified Windows',
      );
    }
  });

  it('rejects fixed instance type lacking ENI capacity and upgrades prefer-list fallback to 3-NIC candidate', async () => {
    const creds = new Proxy<Record<string, { username: string; password: string }>>(
      {},
      { get: () => ({ username: 'root', password: 'RuntimePassword123!' }) },
    );
    for (const mode of ['fixed', 'prefer-list'] as const) {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `open-tofu-multi-nic-${mode}-`));
      const workspacesRootDir = path.join(tempRoot, 'workspaces');
      const providerZipPath = path.join(tempRoot, 'terraform-provider-alicloud_1.282.0_linux_amd64.zip');
      await fs.mkdir(path.join(tempRoot, 'infra', 'module'), { recursive: true });
      await fs.writeFile(providerZipPath, 'fake provider zip', 'utf8');
      const runner = {
        init: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
        validate: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
        plan: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
        apply: jest.fn(persistSuccessfulApply),
        showPlan: jest.fn().mockResolvedValue(fixturePlan),
        output: jest
          .fn()
          .mockResolvedValue({
            public_entry: { value: { host_role: 'entry', private_ip: '10.90.10.10' } },
            resource_summary: { value: { vpc_id: 'vpc-multi-nic' } },
          }),
        destroy: jest.fn().mockResolvedValue({ stdout: 'ok', stderr: '' }),
      };
      jest.spyOn(global, 'fetch').mockImplementation(async (u: RequestInfo | URL) => {
        const url = String(u);
        if (url.includes('Action=DescribeImages'))
          return Response.json({
            RequestId: 'cap',
            TotalCount: 1,
            Images: {
              Image: [{ ImageId: new URL(url).searchParams.get('ImageId'), Status: 'Available', Size: 40 }],
            },
          });
        if (url.includes('Action=DescribeInstanceTypes'))
          return Response.json({
            TotalCount: 3,
            InstanceTypes: {
              InstanceType: [
                {
                  InstanceTypeId: 'ecs.e-c1m1.large',
                  CpuArchitecture: 'x86_64',
                  CpuCoreCount: 2,
                  MemorySize: 2,
                  EniQuantity: 2,
                },
                {
                  InstanceTypeId: 'ecs.c6.xlarge',
                  CpuArchitecture: 'x86_64',
                  CpuCoreCount: 4,
                  MemorySize: 8,
                  EniQuantity: 3,
                },
                {
                  InstanceTypeId: 'ecs.hfc6.xlarge',
                  CpuArchitecture: 'x86_64',
                  CpuCoreCount: 4,
                  MemorySize: 8,
                  EniQuantity: 3,
                },
              ],
            },
          });
        if (url.includes('Action=DescribeAvailableResource'))
          return Response.json({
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
          });
        if (url.includes('Action=DescribeZones'))
          return Response.json({ Zones: { Zone: [{ ZoneId: 'cn-hangzhou-h' }] } });
        if (url.includes('Action=DescribePrice'))
          return Response.json({
            PriceInfo: { Price: { TradePrice: url.includes('ecs.c6.xlarge') ? 0.7898 : 0.9056 } },
          });
        throw new Error(`Unexpected request: ${url}`);
      });
      try {
        const provisioner = new OpenTofuRangeProvisioner({
          runner,
          projectRootDir: tempRoot,
          workspacesRootDir,
          enableZoneScheduling: mode !== 'fixed',
          env: {
            ALICLOUD_REGION: 'cn-hangzhou',
            ALICLOUD_ZONE_ID: 'cn-hangzhou-h',
            ALICLOUD_ACCESS_KEY: 'test-ak',
            ALICLOUD_SECRET_KEY: 'test-sk',
            ALICLOUD_PROVIDER_ZIP_PATH: providerZipPath,
            OPENTOFU_INSTANCE_TYPE: mode === 'fixed' ? 'ecs.e-c1m1.large' : 'auto',
            OPENTOFU_IMAGE_ID: 'ubuntu_24_04_x64_20G_alibase_20260615.vhd',
            OPENTOFU_SYSTEM_DISK_CATEGORY: 'cloud_essd',
          },
        });
        const policy =
          mode === 'fixed'
            ? { mode: 'fixed', instanceType: 'ecs.e-c1m1.large' }
            : {
                mode: 'prefer-list',
                preferredInstanceTypes: ['ecs.e-c1m1.large', 'ecs.u1-c1m1.large', 'ecs.t6-c1m1.large'],
              };
        const req = {
          rangeInstanceId: `range-multi-nic-${mode}`,
          templateModulePath: 'infra/module',
          allocatedCidr: null,
          runtimeCredentials: creds,
          reportStep: async () => undefined,
          topologySpec: {
            vpcCidr: '10.90.0.0/16',
            networkZones: [
              { key: 'zone-a', name: 'A', purpose: 'entry', cidr: '10.90.10.0/24', isPublicEntry: true },
              { key: 'zone-b', name: 'B', purpose: 'pivot', cidr: '10.90.20.0/24', isPublicEntry: false },
              { key: 'zone-c', name: 'C', purpose: 'target', cidr: '10.90.30.0/24', isPublicEntry: false },
            ],
            hosts: [
              {
                key: 'pivot-host',
                name: 'Pivot',
                zoneKey: 'zone-a',
                role: 'entry',
                privateIp: '10.90.10.10',
                exposePublic: true,
              },
            ],
            publicEntry: { hostKey: 'pivot-host', protocols: [{ protocol: 'ssh', port: 22 }] },
          },
          compiledProvisionSpec: {
            topology: { vpcCidr: '10.90.0.0/16', entryHostKey: 'pivot-host' },
            networkZones: [],
            hosts: [
              {
                key: 'pivot-host',
                name: 'Pivot',
                role: 'entry',
                zoneKey: 'zone-a',
                primaryPrivateIp: '10.90.10.10',
                instanceTypePolicyKey: 'p',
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
            runtimeSelections: { imagePolicies: {}, instanceTypePolicies: { p: policy } },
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
                  label: 'Pivot',
                  zoneKey: 'zone-a',
                  role: 'entry',
                  privateIp: '10.90.10.10',
                  exposePublic: true,
                  cpu: 2,
                  memory: 2,
                  instanceType: 'ecs.e-c1m1.large',
                  instanceTypeStrategy: policy,
                },
              },
            ],
          },
        } as any;
        if (mode === 'fixed') {
          await expect(provisioner.create(req)).rejects.toThrow(
            'Host pivot-host has no saleable X86 on-demand candidate with 3 network interfaces',
          );
        } else {
          await provisioner.create(req);
          const vars = JSON.parse(
            await fs.readFile(
              path.join(workspacesRootDir, `range-multi-nic-${mode}`, 'range.auto.tfvars.json'),
              'utf8',
            ),
          );
          expect(vars.hosts).toEqual([
            expect.objectContaining({ key: 'pivot-host', instance_type: 'ecs.c6.xlarge' }),
          ]);
        }
      } finally {
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    }
  });
});

describe('template-runtime-semantics & range-template-detail', () => {
  const metadata: any = {
    name: 'Audit',
    slug: 'audit',
    version: 'v1',
    cloudProvider: 'alibaba_cloud',
    iacType: 'opentofu',
    modulePathOrRef: 'infra/opentofu/modules/alicloud-enterprise-range',
  };
  const graph = (): any => ({
    schemaVersion: '2.0.0',
    nodes: [
      {
        id: 'r',
        kind: 'router',
        label: 'Router',
        routeRole: 'egress',
        egressType: 'internet',
        bindEip: false,
      },
      {
        id: 's1',
        kind: 'switch',
        label: 'DMZ',
        zoneKey: 'z1',
        cidr: '10.0.1.0/24',
        purpose: 'dmz',
        aclRules: [],
        nat: {
          snatEnabled: true,
          dnatMappings: [
            { key: 'http', targetHostId: 'h', protocol: 'tcp', externalPort: 80, internalPort: 80 },
          ],
        },
      },
      {
        id: 's2',
        kind: 'switch',
        label: 'Private',
        zoneKey: 'z2',
        cidr: '10.0.2.0/24',
        purpose: 'internal',
        aclRules: [],
        nat: { snatEnabled: false, dnatMappings: [] },
      },
      {
        id: 'h',
        kind: 'ecs',
        label: 'Entry',
        instanceName: 'Entry',
        hostName: 'audit-host',
        zoneKey: 'z1',
        role: 'entry',
        privateIp: '10.0.1.10',
        image: 'Test Image',
        imageName: 'Test Image',
        imageId: 'm-audit',
        platformImageAssetId: 'asset-audit',
        cpu: 2,
        memory: 4,
        exposePublic: true,
        initScript: '',
        portGroups: [],
        dnatMappings: [],
        networkInterfaces: [],
        imageStrategy: { mode: 'fixed', imageId: 'm-audit' },
        instanceTypeStrategy: { mode: 'auto' },
        nics: [
          {
            id: 'n1',
            switchId: 's1',
            privateIp: '10.0.1.10',
            secondaryIps: ['10.0.1.11'],
            securityGroupRulesMode: 'custom',
            securityGroupRules: [
              {
                key: 'sg-http',
                direction: 'ingress',
                protocol: 'tcp',
                portRange: '80/80',
                sourceCidr: '0.0.0.0/0',
                policy: 'accept',
                priority: 1,
              },
            ],
          },
          {
            id: 'n2',
            switchId: 's2',
            privateIp: '10.0.2.10',
            secondaryIps: ['10.0.2.11'],
            securityGroupRulesMode: 'custom',
            securityGroupRules: [
              {
                key: 'sg-ssh-private',
                direction: 'ingress',
                protocol: 'tcp',
                portRange: '22/22',
                sourceCidr: '10.0.2.0/24',
                policy: 'accept',
                priority: 1,
              },
            ],
          },
        ],
      },
    ],
    edges: [
      { id: 'rs1', fromNodeId: 'r', toNodeId: 's1', relationType: 'manual' },
      { id: 'rs2', fromNodeId: 'r', toNodeId: 's2', relationType: 'manual' },
      { id: 's1h', fromNodeId: 's1', toNodeId: 'h', relationType: 'manual' },
      { id: 's2h', fromNodeId: 's2', toNodeId: 'h', relationType: 'manual' },
    ],
  });
  const render = (payload: any) =>
    new AlibabaCloudOpenTofuRenderer().render({
      plan: buildEnterpriseProvisionPlan({
        rangeInstanceId: 'audit',
        templateModulePath: metadata.modulePathOrRef,
        topologySpec: payload.topologySpec,
        compiledProvisionSpec: payload.compiledProvisionSpec,
        compiledSpec: payload.compiledSpec,
        allocatedCidr: null,
      }),
      rangeInstanceId: 'audit',
      zoneId: 'audit-zone',
      instanceType: 'ecs.fake',
      hostInstanceTypes: { h: 'ecs.fake' },
      imageId: 'm-audit',
      hostPasswords: {},
      instancePassword: 'test-only',
      allowedIngressCidr: '0.0.0.0/0',
      tags: {},
    });

  it('enforces cross-region image check, Alibaba/Tencent DNAT/SNAT, NIC auxiliary IPs, legacy compatibility, ACL validation, and tamper/concurrent isolation', async () => {
    const dup = graph();
    dup.nodes[1].nat.dnatMappings.push({
      key: 'same-backend',
      targetHostId: 'h',
      protocol: 'tcp',
      externalPort: 38080,
      internalPort: 80,
    });
    expect(() => compileTemplateTopology(dup, metadata)).toThrow('阿里云 DNAT 后端协议、IP 和端口重复');
    expect(() => compileTemplateTopology(dup, { ...metadata, cloudProvider: 'tencent_cloud' })).not.toThrow();

    const otherNic = graph();
    otherNic.nodes[2].nat.dnatMappings = [
      { key: 'other-nic', targetHostId: 'h', protocol: 'tcp', externalPort: 38080, internalPort: 80 },
    ];
    expect(() => compileTemplateTopology(otherNic, metadata)).not.toThrow();
    const compiledDup: any = compileTemplateTopology(graph(), metadata);
    compiledDup.compiledProvisionSpec.dnatEntries.push({
      ...compiledDup.compiledProvisionSpec.dnatEntries[0],
      key: 'second',
      externalPort: 38080,
    });
    expect(() => render(compiledDup)).toThrow('backend protocol, IP and internal port must be unique');

    const tc: any = compileTemplateTopology(graph(), {
      ...metadata,
      cloudProvider: 'tencent_cloud',
      modulePathOrRef: 'infra/opentofu/modules/tencentcloud-enterprise-range',
    });
    expect(tc.compiledSpec.resources.every((r: any) => r.provider === 'tencent_cloud')).toBe(true);
    expect(metadataFromTemplate({ ...metadata, cloudProvider: 'tencent_cloud' }).cloudProvider).toBe(
      'tencent_cloud',
    );
    expect(() => metadataFromTemplate({ ...metadata, cloudProvider: 'unsupported' })).toThrow('Unsupported');
    const noSnat = graph();
    noSnat.nodes[1].nat.snatEnabled = false;
    expect(() => compileTemplateTopology(noSnat, { ...metadata, cloudProvider: 'tencent_cloud' })).toThrow(
      '必须显式开启 SNAT',
    );

    const gUdp = graph();
    gUdp.nodes[1].nat.dnatMappings.push({
      key: 'http-udp',
      targetHostId: 'h',
      protocol: 'udp',
      externalPort: 80,
      internalPort: 80,
    });
    const vars = render(compileTemplateTopology(gUdp, metadata));
    expect(vars.host_network_interfaces[0].interfaces.map((i: any) => i.secondary_private_ips)).toEqual([
      ['10.0.1.11'],
      ['10.0.2.11'],
    ]);
    expect(vars.security_group_rules.map((r: any) => r.target_device_index)).toEqual([0, 1]);
    expect(vars.dnat_entries.map((r: any) => r.key)).toEqual(['dnat-h-tcp-80', 'dnat-h-udp-80']);
    expect(vars.hosts[0].host_name).toBe('audit-host');
    expect(
      buildRootWrapperFiles(metadata.modulePathOrRef)
        ['variables.tf'].split('variable "hosts"')[1]
        .split('variable "host_network_interfaces"')[0],
    ).toContain('host_name');

    const legacy: any = compileTemplateTopology(graph(), metadata);
    for (const r of legacy.compiledProvisionSpec.securityGroupRules) delete r.targetDeviceIndex;
    for (const n of legacy.compiledProvisionSpec.hosts[0].networkInterfaces) delete n.nicId;
    const legacyVars = render(legacy);
    expect(legacyVars.security_group_rules.every((r: any) => r.target_device_index === undefined)).toBe(true);
    expect(legacyVars.host_network_interfaces[0].interfaces.every((n: any) => n.nic_id === undefined)).toBe(
      true,
    );

    for (const field of ['sourceCidr', 'priority', 'policy', 'direction', 'protocol']) {
      const g = graph();
      const bad: any = {
        key: 'bad',
        direction: 'inbound',
        protocol: 'tcp',
        portRange: '80/80',
        sourceCidr: '0.0.0.0/0',
        policy: 'allow',
        priority: 1,
      };
      bad[field] = field === 'priority' ? 999999 : 'invalid';
      g.nodes[1].aclRules = [bad];
      expect(() => compileTemplateTopology(g, metadata)).toThrow(/规则/);
    }

    const { prisma, adminTx } = createPrismaStub();
    await prisma.platformUser.create({
      data: { id: 'user-1', username: 'test', loginUsername: 'test', passwordHash: 'hash', role: 'user' },
    });
    const service = new RangeTemplatesService(prisma, undefined, adminTx);
    await runInCloudWorkspace(
      { cloudWorkspaceId: 'fixture-ws', provider: 'alibaba_cloud', accountUid: '111' },
      async () => {
        for (const [id, imageId, regionId] of [
          ['asset-beijing', 'm-beijing', 'cn-beijing'],
          ['asset-hangzhou', 'm-hangzhou', 'cn-hangzhou'],
        ]) {
          const snap = await prisma.cloudImageSnapshot.create({
            data: {
              provider: 'alibaba_cloud',
              accountUid: '111',
              accountScopeKey: '111',
              regionId,
              scope: 'public',
              imageId,
              sourceImageName: id,
              status: 'Available',
              isAvailable: true,
              lastSyncedAt: new Date(),
            },
          });
          await prisma.platformImageAsset.create({
            data: {
              id,
              sourceSnapshotId: snap.id,
              provider: 'alibaba_cloud',
              accountUid: '111',
              accountScopeKey: '111',
              sourceScope: 'public',
              regionId,
              imageId,
              displayName: id,
              enabled: true,
              visibility: 'platform',
            },
          });
        }
        await expect(
          service.assertTopologyGraphEcsImageSelections(
            {
              nodes: [
                {
                  id: 'host-0',
                  kind: 'ecs',
                  label: '北京入口',
                  platformImageAssetId: 'asset-beijing',
                  imageId: 'm-beijing',
                  imageStrategy: { mode: 'fixed', imageId: 'm-beijing' },
                },
                {
                  id: 'host-1',
                  kind: 'ecs',
                  label: '杭州应用',
                  platformImageAssetId: 'asset-hangzhou',
                  imageId: 'm-hangzhou',
                  imageStrategy: { mode: 'fixed', imageId: 'm-hangzhou' },
                },
              ],
            },
            { id: 'owner', role: 'user' },
          ),
        ).rejects.toThrow(/北京入口.*cn-beijing.*杭州应用.*cn-hangzhou/);
      },
    );

    const snapAudit = await prisma.cloudImageSnapshot.create({
      data: {
        provider: 'alibaba_cloud',
        accountScopeKey: '',
        regionId: 'cn-hangzhou',
        scope: 'public',
        imageId: 'm-audit',
        sourceImageName: 'Test',
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date(),
      },
    });
    await prisma.platformImageAsset.create({
      data: {
        id: 'asset-audit',
        sourceSnapshotId: snapAudit.id,
        provider: 'alibaba_cloud',
        accountScopeKey: '',
        sourceScope: 'public',
        regionId: 'cn-hangzhou',
        imageId: 'm-audit',
        displayName: 'Test',
        enabled: true,
        visibility: 'platform',
      },
    });
    const spy = jest.spyOn(adminTx, 'createRangeTemplate');
    const noRouter: any = compileTemplateTopology(graph(), metadata);
    noRouter.topologyGraph.nodes = noRouter.topologyGraph.nodes.filter((n: any) => n.kind !== 'router');
    noRouter.topologyGraph.edges = [];
    await expect(
      service.create({ name: 'Tampered', ...noRouter }, { id: 'owner', role: 'user' }),
    ).rejects.toThrow('Router');
    const fw: any = compileTemplateTopology(graph(), metadata);
    fw.compiledProvisionSpec.securityGroupRules[0].protocol = 'all';
    fw.compiledProvisionSpec.securityGroupRules[0].portRange = '-1/-1';
    await expect(
      service.create({ name: metadata.name, ...fw }, { id: 'owner', role: 'user' }),
    ).rejects.toThrow('compiledProvisionSpec does not match');
    expect(spy).not.toHaveBeenCalled();

    const g2 = graph();
    const second = structuredClone(g2.nodes[3]);
    Object.assign(second, {
      id: 'internal',
      label: 'Internal',
      hostName: 'internal-host',
      zoneKey: 'z2',
      privateIp: '10.0.2.20',
      exposePublic: false,
      nics: [
        {
          id: 'internal-nic',
          switchId: 's2',
          privateIp: '10.0.2.20',
          secondaryIps: [],
          securityGroupRules: [],
        },
      ],
    });
    g2.nodes.push(second);
    g2.edges.push({ id: 's2-internal', fromNodeId: 's2', toNodeId: 'internal', relationType: 'manual' });
    const results = await Promise.all(
      ['alice', 'bob'].map((id) =>
        service.create(
          {
            name: metadata.name,
            ...compileTemplateTopology(g2, metadata),
            creatorUserId: 'spoof',
            createdBy: 'spoof',
            ownerUserId: 'spoof',
          } as any,
          { id, role: 'user' },
        ),
      ),
    );
    expect(results.map((r) => r.ownerUserId)).toEqual(['alice', 'bob']);
    expect(spy.mock.calls.map(([i]: any[]) => i.creatorUserId)).toEqual(['alice', 'bob']);

    const legacyTpl = await adminTx.createRangeTemplate({
      name: '旧版',
      slug: 'legacy',
      version: 'v1',
      createdBy: 'user-1',
      ownerUserId: 'user-1',
      modulePathOrRef: metadata.modulePathOrRef,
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
    await expect(
      service.publishToPlatform(legacyTpl.id, legacyTpl.revision, { id: 'user-1', role: 'user' }),
    ).rejects.toThrow('ECS 1 请选择镜像');
    await expect(
      service.create(
        {
          name: 'Direct',
          topologySpec: legacyTpl.topologySpec as any,
          topologyGraph: legacyTpl.topologyGraph as any,
          scenarioTemplateSpec: {},
          compiledProvisionSpec: {},
          compiledSpec: {},
        },
        { id: 'user-1', role: 'user' },
      ),
    ).rejects.toThrow('ECS 1 请选择镜像');

    const ownerSnap = await prisma.cloudImageSnapshot.create({
      data: {
        provider: 'alibaba_cloud',
        accountUid: null,
        accountScopeKey: '',
        regionId: 'cn-hangzhou',
        scope: 'custom',
        imageId: 'm-owner-image',
        sourceImageName: 'Owner Image',
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date(),
      },
    });
    const asset = await collectPlatformImageAssetQuery(prisma, {
      snapshotId: ownerSnap.id,
      displayName: '我的渗透靶机',
      ownerUserId: 'user-1',
      visibility: 'private',
    });
    const topology = completeTemplatePayload(
      {
        vpcCidr: '10.0.0.0/16',
        networkZones: [
          { key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.0.0.0/24', isPublicEntry: true },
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
        publicEntry: { hostKey: 'ecs-1', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      asset,
    );
    await expect(
      service.create(
        {
          name: 'Divergent',
          ...topology,
          compiledSpec: {
            ...topology.compiledSpec,
            resources: topology.compiledSpec.resources.map((r: any) =>
              r.id === 'ecs-1'
                ? {
                    ...r,
                    config: {
                      ...r.config,
                      imageId: 'm-unapproved-image',
                      imageStrategy: { mode: 'fixed', imageId: 'm-unapproved-image' },
                    },
                  }
                : r,
            ),
          },
        },
        { id: 'user-1', role: 'user' },
      ),
    ).rejects.toThrow('ecs-1 的编译镜像配置与所选镜像不一致');
    const created = await service.create(
      { name: '企业攻防靶场', ...topology },
      { id: 'user-1', role: 'user' },
    );
    const fetched = await service.getById(created.id, { id: 'user-1', role: 'user' });
    expect(fetched).toMatchObject({ id: created.id, createdBy: 'test', revision: 1, status: 'private' });
    expect(fetched).not.toHaveProperty('version');
  });
});

describe('range-network-diagnostics & guest DNS verification', () => {
  const accountUid = '1234567890123456';
  const user = { id: 'alice', role: 'user' as const };
  const range = {
    id: 'range-owned',
    ownerUserId: user.id,
    instanceMode: 'range',
    cloudProvider: 'alibaba_cloud',
    runtimeScenarioTemplateSpec: { topology: { defaultRegion: 'cn-hangzhou' } },
    resourceSummary: {
      mode: 'opentofu',
      vpcId: 'vpc-owned',
      hostIds: { entry: 'i-entry', internal: 'i-internal' },
      subnetIds: { entry: 'vsw-entry', internal: 'vsw-internal' },
      secondaryNetworkInterfaceIds: { secondary: 'eni-secondary' },
      securityGroupIds: { entry: 'sg-entry', internal: 'sg-internal' },
      networkAclIds: { entry: 'nacl-owned' },
      natGatewayIds: { shared: 'ngw-owned' },
      dnatEntryIds: { ssh: 'ftb-owned:fwd-owned', http: 'ftb-owned:fwd-http', udp: 'ftb-owned:fwd-udp' },
      snatEntryIds: { internal: 'stb-owned:snat-owned' },
      eipAllocationIds: { dnat: 'eip-dnat', snat: 'eip-snat' },
    },
  };
  const list = (field: string, item: string, rows: unknown[]) => ({
    RequestId: 'safe-request-id',
    PageNumber: 1,
    PageSize: 50,
    TotalCount: rows.length,
    [field]: { [item]: rows },
  });

  function diagFixture() {
    const ledgers = ['i-entry', 'i-internal'].map((id) => ({
      cloudResourceId: id,
      cloudAccountUid: accountUid,
      regionId: 'cn-hangzhou',
      ownerUserId: user.id,
      rangeInstanceId: range.id,
    }));
    const context = {
      accountUid,
      regionId: 'cn-hangzhou',
      accessKeyId: 'synthetic-bound-key',
      accessKeySecret: 'synthetic-bound-secret',
    };
    const db = {
      billingLedgerResource: { findMany: jest.fn(async () => ledgers) },
      cloudAccountContext: { findUnique: jest.fn(async () => context) },
    };
    const sg = (id: string) => ({ SecurityGroupIds: { SecurityGroupId: [id] } });
    const pip = (v: string) => ({
      PrivateIpSets: { PrivateIpSet: [{ PrivateIpAddress: v, Primary: true }] },
      PrivateIpAddress: v,
    });
    const eniRows = [
      {
        NetworkInterfaceId: 'eni-entry',
        Type: 'Primary',
        InstanceId: 'i-entry',
        VpcId: 'vpc-owned',
        VSwitchId: 'vsw-entry',
        OwnerId: accountUid,
        Attachment: { DeviceIndex: 0 },
        MacAddress: '00:16:3e:00:00:01',
        ...pip('10.0.40.10'),
        ...sg('sg-entry'),
      },
      {
        NetworkInterfaceId: 'eni-secondary',
        Type: 'Secondary',
        InstanceId: 'i-entry',
        VpcId: 'vpc-owned',
        VSwitchId: 'vsw-internal',
        OwnerId: accountUid,
        Attachment: { DeviceIndex: 1 },
        MacAddress: '00:16:3e:00:00:02',
        ...pip('172.16.40.10'),
        ...sg('sg-secondary'),
      },
      {
        NetworkInterfaceId: 'eni-internal',
        Type: 'Primary',
        InstanceId: 'i-internal',
        VpcId: 'vpc-owned',
        VSwitchId: 'vsw-internal',
        OwnerId: accountUid,
        Attachment: { DeviceIndex: 0 },
        MacAddress: '00:16:3e:00:00:03',
        ...pip('172.16.40.20'),
        ...sg('sg-internal'),
      },
    ];
    const instanceRows = [
      {
        InstanceId: 'i-entry',
        RegionId: 'cn-hangzhou',
        Status: 'Running',
        InstanceType: 'ecs.u1-c1m2.large',
        VpcAttributes: {
          VpcId: 'vpc-owned',
          VSwitchId: 'vsw-entry',
          PrivateIpAddress: { IpAddress: ['10.0.40.10'] },
        },
        NetworkInterfaces: {
          NetworkInterface: [{ NetworkInterfaceId: 'eni-entry' }, { NetworkInterfaceId: 'eni-secondary' }],
        },
        ...sg('sg-entry'),
      },
      {
        InstanceId: 'i-internal',
        RegionId: 'cn-hangzhou',
        Status: 'Running',
        InstanceType: 'ecs.u1-c1m2.large',
        VpcAttributes: {
          VpcId: 'vpc-owned',
          VSwitchId: 'vsw-internal',
          PrivateIpAddress: { IpAddress: ['172.16.40.20'] },
        },
        NetworkInterfaces: { NetworkInterface: [{ NetworkInterfaceId: 'eni-internal' }] },
        ...sg('sg-internal'),
      },
    ];
    const payload = (query: URLSearchParams): any => {
      const action = query.get('Action');
      if (action === 'GetCallerIdentity') return { RequestId: 'request', AccountId: accountUid };
      if (action === 'DescribeInstances') return list('Instances', 'Instance', instanceRows);
      if (action === 'DescribeNetworkInterfaces')
        return {
          RequestId: 'request',
          NextToken: '',
          NetworkInterfaceSets: { NetworkInterfaceSet: eniRows },
        };
      if (action === 'DescribeVSwitchAttributes')
        return {
          RequestId: 'request',
          VSwitchId: query.get('VSwitchId'),
          VpcId: 'vpc-owned',
          RouteTable: { RouteTableId: 'vtb-owned', RouteTableType: 'System' },
        };
      if (action === 'DescribeRouteEntryList')
        return {
          RequestId: 'request',
          NextToken: '',
          RouteEntrys: {
            RouteEntry: [
              {
                RouteTableId: 'vtb-owned',
                DestinationCidrBlock: '0.0.0.0/0',
                Status: 'Available',
                NextHops: { NextHop: [{ NextHopId: 'ngw-owned', NextHopType: 'NatGateway' }] },
              },
            ],
          },
        };
      if (action === 'DescribeSecurityGroupAttribute')
        return {
          RequestId: 'request',
          SecurityGroupId: query.get('SecurityGroupId'),
          VpcId: 'vpc-owned',
          RegionId: 'cn-hangzhou',
          InnerAccessPolicy: 'Drop',
          NextToken: '',
          Permissions: {
            Permission: [
              {
                Direction: 'ingress',
                IpProtocol: 'tcp',
                PortRange: '22/22',
                SourceCidrIp: '0.0.0.0/0',
                Policy: 'Accept',
                Priority: '10',
              },
            ],
          },
        };
      if (action === 'DescribeNetworkAclAttributes')
        return {
          RequestId: 'request',
          NetworkAclAttribute: {
            NetworkAclId: 'nacl-owned',
            VpcId: 'vpc-owned',
            OwnerId: accountUid,
            RegionId: 'cn-hangzhou',
            Status: 'Available',
            Resources: { Resource: [{ ResourceId: 'vsw-entry', ResourceType: 'VSwitch', Status: 'BINDED' }] },
            IngressAclEntries: {
              IngressAclEntry: [
                {
                  NetworkAclEntryName: 'allow-ssh',
                  EntryType: 'custom',
                  Policy: 'accept',
                  Protocol: 'tcp',
                  Port: '22/22',
                  SourceCidrIp: '0.0.0.0/0',
                },
                {
                  NetworkAclEntryName: 'default-drop',
                  EntryType: 'system',
                  Policy: 'drop',
                  Protocol: 'all',
                  Port: '-1/-1',
                  SourceCidrIp: '0.0.0.0/0',
                },
              ],
            },
            EgressAclEntries: {
              EgressAclEntry: [
                {
                  NetworkAclEntryName: 'return',
                  EntryType: 'custom',
                  Policy: 'accept',
                  Protocol: 'all',
                  Port: '-1/-1',
                  DestinationCidrIp: '0.0.0.0/0',
                },
              ],
            },
          },
        };
      if (action === 'DescribeNatGateways')
        return list('NatGateways', 'NatGateway', [
          {
            NatGatewayId: 'ngw-owned',
            VpcId: 'vpc-owned',
            RegionId: 'cn-hangzhou',
            Status: 'Available',
            NatType: 'Enhanced',
            NatGatewayPrivateInfo: { VswitchId: 'vsw-entry', PrivateIpAddress: '10.0.40.253' },
            IpLists: {
              IpList: [
                { AllocationId: 'eip-dnat', IpAddress: '192.0.2.1', UsingStatus: 'UsedByForwardTable' },
                { AllocationId: 'eip-snat', IpAddress: '192.0.2.2', UsingStatus: 'UsedBySnatTable' },
              ],
            },
            ForwardTableIds: { ForwardTableId: ['ftb-owned'] },
            SnatTableIds: { SnatTableId: ['stb-owned'] },
          },
        ]);
      if (action === 'DescribeForwardTableEntries')
        return list('ForwardTableEntries', 'ForwardTableEntry', [
          {
            ForwardEntryId: 'fwd-owned',
            ForwardTableId: 'ftb-owned',
            ExternalIp: '192.0.2.1',
            ExternalPort: '2222',
            InternalIp: '10.0.40.10',
            InternalPort: '22',
            IpProtocol: 'TCP',
            Status: 'Available',
          },
          ...['TCP', 'UDP'].map((protocol) => ({
            ForwardEntryId: protocol === 'TCP' ? 'fwd-http' : 'fwd-udp',
            ForwardTableId: 'ftb-owned',
            ExternalIp: '192.0.2.1',
            ExternalPort: '8080',
            InternalIp: '10.0.40.10',
            InternalPort: '80',
            IpProtocol: protocol,
            Status: 'Available',
          })),
        ]);
      if (action === 'DescribeSnatTableEntries')
        return list('SnatTableEntries', 'SnatTableEntry', [
          {
            SnatEntryId: 'snat-owned',
            SnatTableId: 'stb-owned',
            SourceVSwitchId: 'vsw-internal',
            SourceCIDR: '172.16.40.0/24',
            SnatIp: '192.0.2.2',
            Status: 'Available',
          },
        ]);
      throw new Error('Unexpected cloud action');
    };
    const changes = new Map<string, (value: any, query: URLSearchParams) => any>();
    const requests: URL[] = [];
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const parsed = new URL(String(url));
      requests.push(parsed);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const original = structuredClone(payload(parsed.searchParams));
      const value =
        changes.get(parsed.searchParams.get('Action')!)?.(original, parsed.searchParams) ?? original;
      return Response.json({
        ...value,
        Password: context.accessKeySecret,
        AccessKeySecret: context.accessKeySecret,
        RawState: 'must-not-return',
      });
    });
    fetchMock.mockClear();
    return {
      db,
      context,
      ledgers,
      requests,
      changes,
      fetchMock,
      service: new RangeNetworkDiagnosticsService(db as never),
    };
  }

  afterEach(() => jest.restoreAllMocks());

  it('resolves encrypted Alibaba credentials, returns checked range facts, and enforces NAT/identity/pagination/redaction/opt-in boundaries', async () => {
    // Decrypted secret signing + mismatch rejection + missing resolver
    const sEnc = diagFixture();
    Object.assign(sEnc.context, {
      id: 'bound-context',
      accessKeySecret: 'cloud-credential:v1:synthetic-envelope',
    });
    const resolved = {
      provider: 'alibaba_cloud',
      accountUid,
      defaultRegion: 'cn-hangzhou',
      cloudAccountContextId: 'bound-context',
      accessKeyId: sEnc.context.accessKeyId,
      accessKeySecret: 'synthetic-decrypted-secret',
    };
    const cfg = { getExecutionAccountContext: jest.fn(async () => resolved) };
    const rEnc = await new RangeNetworkDiagnosticsService(sEnc.db as never, cfg as never).get(
      range as never,
      user,
    );
    expect(cfg.getExecutionAccountContext).toHaveBeenCalledWith({ cloudAccountContextId: 'bound-context' });
    for (const req of sEnc.requests) {
      const p = Object.fromEntries(req.searchParams);
      delete p.Signature;
      expect(req.searchParams.get('Signature')).toBe(
        new URLSearchParams(signAliyunRpcQuery(p, resolved.accessKeySecret)).get('Signature'),
      );
    }
    expect(JSON.stringify(rEnc)).not.toMatch(/synthetic-envelope|synthetic-decrypted-secret/);

    for (const m of ['provider', 'account', 'region', 'context'] as const) {
      const s = diagFixture();
      Object.assign(s.context, {
        id: 'bound-context',
        accessKeySecret: 'cloud-credential:v1:synthetic-envelope',
      });
      const bad = {
        ...resolved,
        ...(m === 'provider'
          ? { provider: 'tencent_cloud' }
          : m === 'account'
            ? { accountUid: 'foreign' }
            : m === 'region'
              ? { defaultRegion: 'cn-beijing' }
              : { cloudAccountContextId: 'foreign' }),
      };
      await expect(
        new RangeNetworkDiagnosticsService(
          s.db as never,
          { getExecutionAccountContext: async () => bad } as never,
        ).get(range as never, user),
      ).rejects.toThrow('resolved frozen account identity mismatch');
      expect(s.fetchMock).not.toHaveBeenCalled();
    }
    const sNoRes = diagFixture();
    sNoRes.context.accessKeySecret = 'cloud-credential:v1:synthetic-envelope';
    await expect(sNoRes.service.get(range as never, user)).rejects.toThrow(
      'encrypted account credential resolver unavailable',
    );

    // Full readback + legacy child IDs + admin read + owner denial + ledger consistency + caller identity
    const sOk = diagFixture();
    const res = await sOk.service.get(range as never, user);
    expect(res).toMatchObject({
      status: 'succeeded',
      regionId: 'cn-hangzhou',
      vpcId: 'vpc-owned',
      cloudAccountUid: accountUid,
    });
    expect(res.networkInterfaces.find((n) => n.type === 'Secondary')).toMatchObject({
      deviceIndex: 1,
      vswitchId: 'vsw-internal',
      securityGroupIds: ['sg-secondary'],
    });
    expect(res.forwardEntries.map((e) => [e.forwardEntryId, e.protocol, e.externalPort])).toEqual([
      ['fwd-owned', 'TCP', '2222'],
      ['fwd-http', 'TCP', '8080'],
      ['fwd-udp', 'UDP', '8080'],
    ]);
    expect(res.networkAcls[0].inboundRules.map((r) => [r.name, r.evaluationOrder])).toEqual([
      ['allow-ssh', 1],
      ['default-drop', 2],
    ]);
    expect(JSON.stringify(res)).not.toMatch(
      /synthetic-bound|must-not-return|Password|AccessKeySecret|RawState/,
    );
    for (const r of sOk.requests)
      expect(r.searchParams.get('Action')).toMatch(/^(Describe|GetCallerIdentity)/);

    const legacy = structuredClone(range);
    legacy.resourceSummary.dnatEntryIds = { ssh: 'fwd-owned', http: 'fwd-http', udp: 'fwd-udp' };
    legacy.resourceSummary.snatEntryIds.internal = 'snat-owned';
    await expect(diagFixture().service.get(legacy as never, user)).resolves.toMatchObject({
      status: 'succeeded',
    });
    await expect(
      diagFixture().service.get(range as never, { id: 'admin', role: 'admin' }),
    ).resolves.toMatchObject({ vpcId: 'vpc-owned' });
    const sBob = diagFixture();
    await expect(sBob.service.get(range as never, { id: 'bob', role: 'user' })).rejects.toThrow(
      'access denied',
    );
    expect(sBob.db.billingLedgerResource.findMany).not.toHaveBeenCalled();

    for (const field of ['cloudAccountUid', 'regionId', 'ownerUserId', 'cloudResourceId'] as const) {
      const s = diagFixture();
      s.ledgers[0][field] = 'mismatch';
      await expect(s.service.get(range as never, user)).rejects.toThrow('Network diagnostics failed');
      expect(s.fetchMock).not.toHaveBeenCalled();
    }

    // Persisted NAT parent/child validation & duplicate/cross-namespace guards
    for (const [f, k, id, msg] of [
      ['dnatEntryIds', 'ssh', 'ftb-foreign:fwd-owned', 'persisted parent table outside range NAT'],
      ['snatEntryIds', 'internal', 'stb-foreign:snat-owned', 'persisted parent table outside range NAT'],
      ['dnatEntryIds', 'ssh', ':fwd-owned', 'invalid persisted NAT entry identity'],
      ['dnatEntryIds', 'ssh', 'ftb-owned:', 'invalid persisted NAT entry identity'],
      ['dnatEntryIds', 'ssh', 'ftb-owned:fwd-owned:extra', 'invalid persisted NAT entry identity'],
      ['dnatEntryIds', 'ssh', 'stb-owned:fwd-owned', 'invalid persisted NAT entry identity'],
      ['dnatEntryIds', 'ssh', 'ftb-owned:snat-owned', 'invalid persisted NAT entry identity'],
      ['snatEntryIds', 'internal', ':snat-owned', 'invalid persisted NAT entry identity'],
      ['snatEntryIds', 'internal', 'stb-owned:', 'invalid persisted NAT entry identity'],
      ['snatEntryIds', 'internal', 'ftb-owned:snat-owned', 'invalid persisted NAT entry identity'],
      ['dnatEntryIds', 'http', 'ftb-other:fwd-owned', 'duplicate identity'],
      ['dnatEntryIds', 'http', 'fwd-owned', 'duplicate identity'],
    ] as const) {
      const s = diagFixture();
      const bad = structuredClone(range);
      (bad.resourceSummary[f] as Record<string, string>)[k] = id;
      await expect(s.service.get(bad as never, user)).rejects.toThrow(msg);
    }

    // Provider table/row mismatches, omitted parent table, scalar CIDR & business error redaction
    for (const [field, item, id, msg] of [
      ['ForwardTableIds', 'ForwardTableId', 'ftb-owned', 'duplicate identity'],
      ['SnatTableIds', 'SnatTableId', 'stb-owned', 'duplicate identity'],
      ['ForwardTableIds', 'ForwardTableId', 'stb-wrong', 'invalid NAT parent table identity'],
      ['SnatTableIds', 'SnatTableId', 'ftb-wrong', 'invalid NAT parent table identity'],
    ] as const) {
      const s = diagFixture();
      s.changes.set('DescribeNatGateways', (v) => {
        v.NatGateways.NatGateway[0][field][item].push(id);
        return v;
      });
      await expect(s.service.get(range as never, user)).rejects.toThrow(msg);
    }
    const sOmit = diagFixture();
    sOmit.changes.set('DescribeNatGateways', (v) => {
      v.NatGateways.NatGateway[0].ForwardTableIds.ForwardTableId.push('ftb-other');
      return v;
    });
    sOmit.changes.set('DescribeForwardTableEntries', (v, q) => {
      if (q.get('ForwardTableId') === 'ftb-owned')
        return { ...v, TotalCount: 0, ForwardTableEntries: { ForwardTableEntry: [] } };
      for (const r of v.ForwardTableEntries.ForwardTableEntry) delete r.ForwardTableId;
      return v;
    });
    await expect(sOmit.service.get(range as never, user)).rejects.toThrow('resource identity mismatch');

    const identityMutators: Array<[string, (v: any) => any]> = [
      ['GetCallerIdentity', (v) => ({ ...v, AccountId: 'different-account' })],
      [
        'DescribeInstances',
        (v) => {
          v.Instances.Instance[0].VpcAttributes.VpcId = 'foreign-vpc';
          return v;
        },
      ],
      [
        'DescribeInstances',
        (v) => {
          v.Instances.Instance[0].InstanceId = 'i-foreign';
          return v;
        },
      ],
      [
        'DescribeNetworkInterfaces',
        (v) => {
          v.NetworkInterfaceSets.NetworkInterfaceSet[0].InstanceId = 'i-foreign';
          return v;
        },
      ],
      [
        'DescribeNetworkInterfaces',
        (v) => {
          v.NetworkInterfaceSets.NetworkInterfaceSet[0].OwnerId = 'foreign-account';
          return v;
        },
      ],
      ['DescribeSecurityGroupAttribute', (v) => ({ ...v, VpcId: 'foreign-vpc' })],
      [
        'DescribeNetworkAclAttributes',
        (v) => {
          v.NetworkAclAttribute.Resources.Resource[0].ResourceId = 'vsw-foreign';
          return v;
        },
      ],
      [
        'DescribeNatGateways',
        (v) => {
          v.NatGateways.NatGateway[0].VpcId = 'foreign-vpc';
          return v;
        },
      ],
      [
        'DescribeForwardTableEntries',
        (v) => {
          v.ForwardTableEntries.ForwardTableEntry[0].ForwardTableId = 'ftb-foreign';
          return v;
        },
      ],
      [
        'DescribeForwardTableEntries',
        (v) => {
          v.ForwardTableEntries.ForwardTableEntry[0].ForwardEntryId = 'fwd-foreign';
          return v;
        },
      ],
      [
        'DescribeSnatTableEntries',
        (v) => {
          v.SnatTableEntries.SnatTableEntry[0].SnatTableId = 'stb-foreign';
          return v;
        },
      ],
      [
        'DescribeRouteEntryList',
        (v) => {
          v.RouteEntrys.RouteEntry[0].RouteTableId = 'vtb-foreign';
          return v;
        },
      ],
    ];
    for (const [act, mut] of identityMutators) {
      const s = diagFixture();
      s.changes.set(act, mut);
      await expect(s.service.get(range as never, user)).rejects.toThrow();
    }

    // Pagination & error redaction
    const sCidr = diagFixture();
    sCidr.changes.set('DescribeSecurityGroupAttribute', (v) => {
      v.Permissions.Permission[0].SourceCidrIp = { Password: sCidr.context.accessKeySecret };
      return v;
    });
    const eCidr = await sCidr.service.get(range as never, user).catch((e) => e);
    expect(String(eCidr)).toContain('missing or invalid identity field');
    expect(String(eCidr)).not.toContain(sCidr.context.accessKeySecret);

    const sTrunc = diagFixture();
    sTrunc.changes.set('DescribeInstances', (v) => ({ ...v, TotalCount: 3 }));
    await expect(sTrunc.service.get(range as never, user)).rejects.toThrow('incomplete pagination');

    const sRoute = diagFixture();
    sRoute.changes.set('DescribeRouteEntryList', (v, q) => ({
      ...v,
      NextToken: q.has('NextToken') ? '' : 'next-page',
      RouteEntrys: {
        RouteEntry: [
          {
            ...v.RouteEntrys.RouteEntry[0],
            DestinationCidrBlock: q.has('NextToken') ? '10.0.0.0/16' : '0.0.0.0/0',
          },
        ],
      },
    }));
    expect((await sRoute.service.get(range as never, user)).routeTables[0].routeEntries).toHaveLength(2);

    for (const tok of [17, {}, ['bad']]) {
      const s = diagFixture();
      s.changes.set('DescribeRouteEntryList', (v) => ({ ...v, NextToken: tok }));
      await expect(s.service.get(range as never, user)).rejects.toThrow('missing or invalid identity field');
    }
    const sEmpty = diagFixture();
    sEmpty.changes.set('DescribeRouteEntryList', (v) => ({
      ...v,
      NextToken: 'next-page',
      RouteEntrys: { RouteEntry: [] },
    }));
    await expect(sEmpty.service.get(range as never, user)).rejects.toThrow(
      'invalid repeated pagination token',
    );
    const sBound = diagFixture();
    let page = 0;
    sBound.changes.set('DescribeRouteEntryList', (v) => ({ ...v, NextToken: `page-${++page}` }));
    await expect(sBound.service.get(range as never, user)).rejects.toThrow('pagination bound exceeded');
    expect(page).toBe(20);
    const sRep = diagFixture();
    sRep.changes.set('DescribeRouteEntryList', (v) => ({ ...v, NextToken: 'repeated-token' }));
    await expect(sRep.service.get(range as never, user)).rejects.toThrow('repeated pagination');
    const sBiz = diagFixture();
    sBiz.changes.set('GetCallerIdentity', () => ({
      RequestId: 'r',
      Code: 'Denied',
      Message: sBiz.context.accessKeySecret,
    }));
    const eBiz = await sBiz.service.get(range as never, user).catch((e) => e);
    expect(String(eBiz)).toContain('cloud business failure');
    expect(String(eBiz)).not.toContain(sBiz.context.accessKeySecret);

    // Opt-in on RangeInstancesService.getById
    const { prisma } = createPrismaStub();
    const inst = await prisma.rangeInstance.create({ data: { ownerUserId: user.id, name: 'owned-range' } });
    const diagnostics = {
      get: jest
        .fn()
        .mockResolvedValue({ status: 'succeeded', instances: [{ nodeId: 'entry', status: 'Running' }] }),
    };
    const rSvc = new RangeInstancesService(
      prisma,
      new RangeTemplatesService(prisma),
      {} as never,
      {} as never,
      {} as never,
      diagnostics as never,
    );
    await rSvc.getById(inst.id, user);
    expect(diagnostics.get).not.toHaveBeenCalled();
    await rSvc.getById(inst.id, user, { includeNetworkDiagnostics: true });
    expect(diagnostics.get).toHaveBeenCalledTimes(1);
    await expect(
      rSvc.getById(inst.id, { id: 'bob', role: 'user' }, { includeNetworkDiagnostics: true }),
    ).rejects.toThrow();
    expect(diagnostics.get).toHaveBeenCalledTimes(1);
  });

  it('verifies guest DNS readback, startup baseline preservation, and controlled reapply independently of cloud lifecycle', async () => {
    const dns = { servers: ['10.1.0.10'], nicIds: ['nic-2'], domain: 'ad.example' };
    const host = {
      id: 'win',
      kind: 'ecs',
      dns,
      initScript: '',
      nics: [
        { id: 'nic-1', privateIp: '10.1.0.20', switchId: 'sw' },
        { id: 'nic-2', privateIp: '10.2.0.20', switchId: 'sw2' },
      ],
    };
    const expected = [{ nicId: 'nic-2', privateIp: '10.2.0.20', servers: dns.servers }];
    const observed = [
      { nicId: 'nic-1', privateIp: '10.1.0.20', interfaceIndex: 6, actualServers: ['100.100.2.136'] },
      { nicId: 'nic-2', privateIp: '10.2.0.20', interfaceIndex: 7, actualServers: dns.servers },
    ];
    const report = (nonce: string, patch: any = {}) =>
      'CYBER_RANGE_DNS_RESULT:' +
      JSON.stringify({
        schemaVersion: 1,
        verificationNonce: nonce,
        status: 'verified',
        method: 'ad_srv',
        interfaces: [
          {
            ...expected[0],
            expectedServers: dns.servers,
            actualServers: dns.servers,
            interfaceIndex: 7,
            matched: true,
          },
        ],
        observedInterfaces: [
          {
            nicId: expected[0].nicId,
            privateIp: expected[0].privateIp,
            interfaceIndex: 7,
            actualServers: dns.servers,
          },
        ],
        probes: [{ server: dns.servers[0], status: 'verified', recordCount: 1 }],
        ...patch,
      });
    const mkDns = (apply = false) => {
      const r: any = {
        id: 'r',
        instanceMode: 'range',
        status: 'running',
        ownerUserId: 'u',
        runtimeTopologyGraph: { nodes: [structuredClone(host)] },
        resourceSummary: {
          mode: 'opentofu',
          hostIds: { win: 'i-owned' },
          executionContext: { cloudAccountContextId: 'ctx' },
        },
      };
      const prisma: any = {
        rangeInstance: { findUnique: jest.fn(async () => r) },
        provisionJob: {
          findMany: jest.fn(async () => []),
          findUnique: jest.fn(async () => ({ status: 'running', rangeInstanceId: 'r' })),
        },
      };
      const adminTx: any = {
        updateRangeInstanceDnsState: jest.fn(async (_id, key, native, claim, entry) => {
          if (
            r.status !== 'running' ||
            r.resourceSummary.hostIds[key] !== native ||
            (r.resourceSummary.dnsVerification?.[key]?.claimId ?? null) !== claim
          )
            return false;
          r.resourceSummary.dnsVerification = { ...r.resourceSummary.dnsVerification, [key]: entry };
          return true;
        }),
      };
      let submitted = 0;
      const out = (nonce: string, cfg = false, patch: any = {}) =>
        report(nonce, {
          method: cfg ? 'readback' : 'ad_srv',
          observedInterfaces: observed,
          baseline: {
            schemaVersion: 1,
            policyHash: deployedDnsPolicy(r, 'win').policyHash,
            interfaces: observed,
          },
          ...patch,
        });
      const client: any = {
        assertOwned: jest.fn(async () => {}),
        submit: jest.fn(async () => ({
          invocationId: apply ? (++submitted === 1 ? 'inv-config' : 'inv-reader') : 'inv-1',
          requestId: `req-${apply ? submitted : 1}`,
        })),
        read: jest.fn(async (_a: unknown, inv: string) => ({
          status: 'success',
          exitCode: 0,
          output: apply
            ? out(r.resourceSummary.dnsVerification.win.claimId, inv === 'inv-config')
            : report(r.resourceSummary.dnsVerification.win.claimId, { observedInterfaces: observed }),
        })),
      };
      const config: any = { getAccountContextById: jest.fn(async () => ({ provider: 'alibaba_cloud' })) };
      return {
        range: r,
        prisma,
        client,
        config,
        out,
        service: new RangeDnsVerificationService(prisma, config, client, undefined, adminTx),
      };
    };

    const pol = deployedDnsPolicy(mkDns().range, 'win');
    expect([pol.expected, pol.interfaces.length]).toEqual([expected, 2]);
    expect(parseDnsReadback(report('n'), 'n', expected, dns.domain)).toMatchObject({
      status: 'verified',
      resolutionStatus: 'verified',
    });
    expect(() => parseDnsReadback(report('old'), 'new', expected, dns.domain)).toThrow('MISMATCH');
    const dupTarget = [...expected, { ...expected[0], nicId: 'nic-3', privateIp: '10.3.0.20' }];
    expect(() =>
      parseDnsReadback(
        report('n', {
          interfaces: dupTarget.map((nic) => ({
            ...nic,
            expectedServers: dns.servers,
            actualServers: dns.servers,
            interfaceIndex: 7,
          })),
        }),
        'n',
        dupTarget,
        dns.domain,
      ),
    ).toThrow('MISMATCH');
    expect(
      parseDnsReadback(
        report('n', {
          interfaces: [
            {
              ...expected[0],
              expectedServers: dns.servers,
              actualServers: ['8.8.8.8'],
              interfaceIndex: 7,
              matched: true,
            },
          ],
          observedInterfaces: [{ ...observed[1], actualServers: ['8.8.8.8'] }],
        }),
        'n',
        expected,
        dns.domain,
      ),
    ).toMatchObject({ status: 'failed', errorCode: 'DNS_READBACK_MISMATCH' });
    expect(
      parseDnsReadback(
        report('n', { probes: [{ server: dns.servers[0], status: 'verified', recordCount: 0 }] }),
        'n',
        expected,
        dns.domain,
      ),
    ).toMatchObject({ status: 'failed', resolutionStatus: 'failed' });
    expect(parseDnsReadback(report('n', { method: 'readback', probes: [] }), 'n', expected)).toMatchObject({
      status: 'verified',
      resolutionStatus: 'not_requested',
    });
    for (const p of [
      { interfaces: [] },
      {
        interfaces: [
          {
            ...expected[0],
            privateIp: '10.2.0.99',
            expectedServers: dns.servers,
            actualServers: dns.servers,
          },
        ],
      },
    ])
      expect(() => parseDnsReadback(report('n', p), 'n', expected, dns.domain)).toThrow();

    // Baseline preservation checks
    const parseFull = (patch: any = {}) =>
      parseDnsReadback(
        report('n', {
          observedInterfaces: observed,
          baseline: { schemaVersion: 1, policyHash: pol.policyHash, interfaces: observed },
          ...patch,
        }),
        'n',
        pol.expected,
        pol.dns.domain,
        pol.interfaces,
        pol.policyHash,
      );
    expect(parseFull()).toMatchObject({ status: 'verified', preservationStatus: 'verified' });
    expect(
      parseFull({ observedInterfaces: [{ ...observed[0], actualServers: ['8.8.8.8'] }, observed[1]] }),
    ).toMatchObject({ status: 'verified', preservationStatus: 'changed' });
    for (const baseline of [
      undefined,
      { schemaVersion: 1, policyHash: 'other', interfaces: observed },
      { schemaVersion: 1, policyHash: pol.policyHash, interfaces: observed.slice(1) },
      {
        schemaVersion: 1,
        policyHash: pol.policyHash,
        interfaces: [{ ...observed[0], actualServers: ['not-an-ip'] }, observed[1]],
      },
      {
        schemaVersion: 1,
        policyHash: pol.policyHash,
        interfaces: [{ ...observed[0], interfaceIndex: 7 }, observed[1]],
      },
    ]) {
      expect(parseFull({ baseline })).toMatchObject({
        status: 'verified',
        preservationStatus: 'unverified',
        untouchedInterfaces: [],
      });
    }
    for (const obs of [
      undefined,
      observed.slice(1),
      [observed[0], observed[0]],
      [{ ...observed[0], interfaceIndex: 7 }, observed[1]],
      [{ ...observed[0], privateIp: '10.1.0.99' }, observed[1]],
      [{ ...observed[0], actualServers: ['invalid'] }, observed[1]],
      [observed[0], { ...observed[1], actualServers: ['8.8.8.8'] }],
    ]) {
      expect(() => parseFull({ observedInterfaces: obs })).toThrow('MISMATCH');
    }

    // Service verify lifecycle, owner/concurrency/destruction/active-job guards & bootstrap immutability
    const t1 = mkDns();
    const v1 = await t1.service.verify('r', 'win', { id: 'u', role: 'user' });
    expect([v1.status, t1.range.resourceSummary.dnsVerification.win.invocationId, t1.range.status]).toEqual([
      'verified',
      'inv-1',
      'running',
    ]);
    expect(v1.dnsVerification).not.toHaveProperty('claimId');

    const tFail = mkDns();
    tFail.client.read.mockResolvedValue({ status: 'success', exitCode: 0, output: report('bad') });
    expect((await tFail.service.verify('r', 'win', { id: 'u', role: 'user' })).status).toBe('unverified');
    const tAmb = mkDns();
    tAmb.client.submit.mockRejectedValue(new Error('AK secret password'));
    expect((await tAmb.service.verify('r', 'win', { id: 'u', role: 'user' })).dnsVerification.errorCode).toBe(
      'DNS_AGENT_UNAVAILABLE',
    );
    await expect(mkDns().service.verify('r', 'win', { id: 'other', role: 'user' })).rejects.toThrow('denied');
    const tConc = mkDns();
    tConc.range.resourceSummary.dnsVerification = {
      win: { status: 'checking', claimId: 'old', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    };
    await expect(tConc.service.verify('r', 'win', { id: 'u', role: 'user' })).rejects.toThrow('正在');
    const tDes = mkDns();
    tDes.client.read.mockImplementation(async () => {
      tDes.range.status = 'destroying';
      return {
        status: 'success',
        exitCode: 0,
        output: report(tDes.range.resourceSummary.dnsVerification.win.claimId),
      };
    });
    await expect(tDes.service.verify('r', 'win', { id: 'u', role: 'user' })).rejects.toThrow('变化');
    const tDraft = mkDns();
    tDraft.range.draftTopologyGraph = {
      nodes: [{ ...host, dns: { servers: ['8.8.8.8'], nicIds: ['nic-1'] } }],
    };
    await tDraft.service.verify('r', 'win', { id: 'u', role: 'user' });
    expect([
      tDraft.config.getAccountContextById.mock.calls[0][0],
      tDraft.range.resourceSummary.dnsVerification.win.expected,
    ]).toEqual(['ctx', expected]);
    const tAll = mkDns();
    tAll.range.lastJobId = 'job';
    tAll.prisma.provisionJob.findUnique.mockResolvedValue({ status: 'succeeded', rangeInstanceId: 'r' });
    const vSpy = jest.spyOn(tAll.service, 'verify');
    await tAll.service.verifyAll('r', 'job');
    tAll.range.lastJobId = 'new';
    await tAll.service.verifyAll('r', 'job');
    expect(vSpy).toHaveBeenCalledTimes(1);
    expect(
      publicDnsVerification({
        host: {
          status: 'checking',
          expiresAt: '2000-01-01T00:00:00Z',
          expected,
          actual: [],
          method: 'readback',
          resolutionStatus: 'not_requested',
          claimId: 'private',
        },
      } as any)!.host,
    ).toMatchObject({ status: 'unverified', errorCode: 'DNS_COMMAND_INTERRUPTED' });
    const tAct = mkDns();
    tAct.prisma.provisionJob.findMany.mockResolvedValue([
      { id: 'destroy', rangeInstanceId: 'r', status: 'pending' },
    ]);
    await expect(tAct.service.verify('r', 'win', { id: 'u', role: 'user' })).rejects.toThrow('编排操作');
    expect(() =>
      assertExistingHostBootstrapUnchanged(t1.range, {
        nodes: [{ ...host, dns: { ...dns, servers: ['10.1.0.11'] } }],
      }),
    ).toThrow('不能');
    expect(() =>
      assertExistingHostBootstrapUnchanged(t1.range, { nodes: [{ ...host, initScript: 'new' }] }),
    ).toThrow('不能');
    expect(() =>
      assertExistingHostBootstrapUnchanged(t1.range, { nodes: [{ ...host, label: 'safe' }] }),
    ).not.toThrow();

    // Controlled reapply (apply-dns)
    const ta = mkDns(true);
    ta.range.draftTopologyGraph = { nodes: [{ ...host, dns: { servers: ['8.8.8.8'], nicIds: ['nic-1'] } }] };
    const ar = await ta.service.verify('r', 'win', { id: 'u', role: 'user' }, undefined, true);
    expect(ar).toMatchObject({
      action: 'apply-dns',
      status: 'verified',
      dnsVerification: { preservationStatus: 'verified', resolutionStatus: 'verified' },
    });
    expect([ta.client.submit.mock.calls.length, ta.client.read.mock.calls.map((c: any[]) => c[1])]).toEqual([
      2,
      ['inv-config', 'inv-reader'],
    ]);
    expect(JSON.stringify(ar)).not.toMatch(/inv-config|claimId|policyHash/);
    await ta.service.verify('r', 'win', { id: 'u', role: 'user' });
    expect(ta.range.resourceSummary.dnsVerification.win.configurationInvocationId).toBe('inv-config');

    const taFail = mkDns(true);
    taFail.client.read.mockImplementation(async () => ({
      status: 'failed',
      exitCode: 1,
      output: taFail.out(taFail.range.resourceSummary.dnsVerification.win.claimId, true, {
        status: 'failed',
      }),
    }));
    expect(await taFail.service.verify('r', 'win', { id: 'u', role: 'user' }, undefined, true)).toMatchObject(
      { action: 'apply-dns', status: 'failed' },
    );
    expect(taFail.client.submit).toHaveBeenCalledTimes(1);

    for (const kind of ['changed', 'missing'] as const) {
      const tk = mkDns(true);
      tk.client.read.mockImplementation(async () => ({
        status: 'success',
        exitCode: 0,
        output: tk.out(
          tk.range.resourceSummary.dnsVerification.win.claimId,
          true,
          kind === 'changed'
            ? { observedInterfaces: [{ ...observed[0], actualServers: ['8.8.8.8'] }, observed[1]] }
            : { baseline: undefined },
        ),
      }));
      expect(await tk.service.verify('r', 'win', { id: 'u', role: 'user' }, undefined, true)).toMatchObject({
        status: 'failed',
        dnsVerification: { errorCode: 'DNS_CONFIGURATION_PRESERVATION_FAILED' },
      });
      expect(tk.client.submit).toHaveBeenCalledTimes(1);
    }

    const taAd = mkDns(true);
    taAd.client.read.mockImplementation(async (_a: unknown, inv: string) => ({
      status: 'success',
      exitCode: 0,
      output: taAd.out(
        taAd.range.resourceSummary.dnsVerification.win.claimId,
        inv === 'inv-config',
        inv === 'inv-reader'
          ? { probes: [{ server: dns.servers[0], status: 'failed', recordCount: 0 }], status: 'failed' }
          : {},
      ),
    }));
    expect(await taAd.service.verify('r', 'win', { id: 'u', role: 'user' }, undefined, true)).toMatchObject({
      status: 'failed',
      dnsVerification: { errorCode: 'DNS_AD_SRV_FAILED' },
    });

    const taDrift = mkDns(true);
    taDrift.client.read.mockImplementation(async (_a: unknown, inv: string) => ({
      status: 'success',
      exitCode: 0,
      output: taDrift.out(
        taDrift.range.resourceSummary.dnsVerification.win.claimId,
        inv === 'inv-config',
        inv === 'inv-reader'
          ? { observedInterfaces: [{ ...observed[0], actualServers: ['8.8.8.8'] }, observed[1]] }
          : {},
      ),
    }));
    expect(
      await taDrift.service.verify('r', 'win', { id: 'u', role: 'user' }, undefined, true),
    ).toMatchObject({
      status: 'failed',
      dnsVerification: { errorCode: 'DNS_CONFIGURATION_PRESERVATION_FAILED', preservationStatus: 'changed' },
    });

    const taAmb = mkDns(true);
    taAmb.client.submit.mockRejectedValue(new Error('unknown receipt private secret'));
    expect(await taAmb.service.verify('r', 'win', { id: 'u', role: 'user' }, undefined, true)).toMatchObject({
      status: 'unverified',
      dnsVerification: { errorCode: 'DNS_AGENT_UNAVAILABLE' },
    });

    const taDes = mkDns(true);
    taDes.client.read.mockImplementation(async () => {
      taDes.range.status = 'destroying';
      return {
        status: 'success',
        exitCode: 0,
        output: taDes.out(taDes.range.resourceSummary.dnsVerification.win.claimId, true),
      };
    });
    await expect(
      taDes.service.verify('r', 'win', { id: 'u', role: 'user' }, undefined, true),
    ).rejects.toThrow('变化');
    expect(taDes.client.submit).toHaveBeenCalledTimes(1);
  });
});
