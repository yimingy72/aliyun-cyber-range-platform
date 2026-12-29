import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import { buildProvisionJobEvidence } from '../src/admin/provision-job-evidence';
import { ProvisionJobsController } from '../src/admin/provision-jobs.controller';
import { ProvisionJobsService } from '../src/admin/provision-jobs.service';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import {
  collectPlatformImageAssetQuery,
  upsertSingleInstanceNetworkProfileQuery,
} from '../src/database/admin-queries';
import { AdminTransactionsService } from '../src/database/admin-transactions.service';
import {
  assertIpv4AddressInCidr,
  DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS,
  resolveAlibabaCloudVpcCidrs,
  resolveOpenStackVpcCidrs,
} from '../src/provisioning/alibaba-cloud-vpc-cidrs';
import * as zoneScheduler from '../src/provisioning/aliyun-zone-instance-scheduler';
import { CidrPoolService } from '../src/provisioning/cidr-pool.service';
import { DryRunRangeProvisioner } from '../src/provisioning/dry-run-range-provisioner';
import { buildEnterpriseProvisionPlan } from '../src/provisioning/enterprise-provision-plan';
import { resolvePreferredInstanceTypes } from '../src/provisioning/instance-type-catalog';
import {
  createRangeProvisionerFromEnv,
  OpenTofuRangeProvisioner,
} from '../src/provisioning/open-tofu-range-provisioner';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import type { RangeProvisionStepEvent } from '../src/provisioning/provisioning.types';
import { AlibabaCloudOpenTofuRenderer } from '../src/provisioning/renderers/alibaba-cloud-opentofu-renderer';
import { fixturePlan, persistSuccessfulApply } from './opentofu-state-fixture';
import {
  createGate,
  ecsTags,
  makeAliyunAccount,
  makeOpenTofuRunnerStub,
  makeSimpleTopologySpec,
  makeSystemConfigStub,
} from './support/aliyun-harness';
import { useFastSingleInstanceVerification } from './support/fast-single-instance-verification';
import {
  markQueuedInstancesAsLegacyNative,
  pumpLegacySingleInstanceWorker,
} from './support/legacy-single-instance-worker';
import { createPrismaStub } from './support/prisma-stub';

useFastSingleInstanceVerification();

describe('enterprise-provision-plan, VPC CIDRs & OpenTofuRangeProvisioner', () => {
  const MOD = 'infra/opentofu/modules/alicloud-enterprise-range';
  const planOf = (
    input: Omit<
      Parameters<typeof buildEnterpriseProvisionPlan>[0],
      'templateModulePath' | 'allocatedCidr'
    > & { allocatedCidr?: string | null },
  ) => buildEnterpriseProvisionPlan({ templateModulePath: MOD, allocatedCidr: null, ...input });
  const threeZoneTopology = (prefix: string) => ({
    vpcCidr: `${prefix}.0.0/16`,
    networkZones: [
      { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: `${prefix}.10.0/24`, isPublicEntry: true },
      { key: 'office', name: 'Office', purpose: 'user-workstations', cidr: `${prefix}.20.0/24` },
      { key: 'server', name: 'Server', purpose: 'application-servers', cidr: `${prefix}.30.0/24` },
    ],
    hosts: [
      {
        key: 'dmz-entry',
        name: 'DMZ Entry',
        zoneKey: 'dmz',
        role: 'entry',
        privateIp: `${prefix}.10.10`,
        exposePublic: true,
      },
      {
        key: 'office-client',
        name: 'Office Client',
        zoneKey: 'office',
        role: 'workstation',
        privateIp: `${prefix}.20.10`,
      },
      { key: 'server-app', name: 'Server App', zoneKey: 'server', role: 'app', privateIp: `${prefix}.30.10` },
    ],
    publicEntry: { hostKey: 'dmz-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
  });

  beforeEach(() =>
    jest
      .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
      .mockImplementation(async (_a, imageId) => ({ imageId, minimumSystemDiskSize: 20, requestId: 'req' })),
  );
  afterEach(() => jest.restoreAllMocks());

  it('validates Alibaba/OpenStack VPC CIDRs, builds plans from topologySpec/compiledProvisionSpec/compiledSpec & renders tfvars', () => {
    expect(
      resolveAlibabaCloudVpcCidrs({
        vpcCidr: '10.0.0.0/16',
        networkZoneCidrs: ['10.0.20.0/24', '172.16.10.0/24', '192.168.50.0/24'],
      }),
    ).toEqual(DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS);
    for (const bad of ['172.20.88.0/24', '10.10.20.0/24'])
      expect(() => resolveAlibabaCloudVpcCidrs({ vpcCidr: '10.0.0.0/16', networkZoneCidrs: [bad] })).toThrow(
        '不属于固定 VPC 网段',
      );
    expect(() =>
      resolveAlibabaCloudVpcCidrs({
        vpcCidr: '10.0.0.0/16',
        networkZoneCidrs: ['10.0.10.0/24', '10.0.10.0/25'],
      }),
    ).toThrow('重叠');
    expect(() =>
      resolveAlibabaCloudVpcCidrs({ vpcCidr: '172.16.0.0/16', networkZoneCidrs: ['172.16.10.0/24'] }),
    ).toThrow('默认附加 VPC CIDR');
    expect(() => assertIpv4AddressInCidr('10.0.30.10', '10.0.20.0/24', 'Host data-1 private IP')).toThrow(
      '不属于交换机网段',
    );
    expect(
      resolveOpenStackVpcCidrs({
        vpcCidr: '10.40.0.0/16',
        networkZoneCidrs: ['10.40.1.0/24', '10.88.1.0/24', '172.22.5.0/24', '192.168.50.0/24'],
      }),
    ).toEqual(['10.88.1.0/24', '172.22.5.0/24', '192.168.50.0/24']);
    expect(() =>
      resolveOpenStackVpcCidrs({
        vpcCidr: '10.40.0.0/16',
        networkZoneCidrs: ['10.40.1.0/24', '10.40.1.0/25'],
      }),
    ).toThrow('重叠');
    expect(() =>
      resolveOpenStackVpcCidrs({ vpcCidr: '10.40.0.0/16', networkZoneCidrs: ['8.8.8.0/24'] }),
    ).toThrow('RFC1918');

    const legacy = planOf({
      rangeInstanceId: 'range-legacy',
      topologySpec: {
        vpcCidr: '10.99.0.0/16',
        networkZones: [{ key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.99.1.0/24' }],
        hosts: [
          {
            key: 'ecs-entry',
            name: 'Entry',
            zoneKey: 'core',
            role: 'entry',
            privateIp: '10.99.1.10',
            exposePublic: true,
          },
          { key: 'ecs-app', name: 'App', zoneKey: 'core', role: 'app', privateIp: '10.99.1.11' },
        ],
        publicEntry: { hostKey: 'ecs-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
      },
      compiledProvisionSpec: { securityGroupRules: [] },
    });
    expect(legacy.securityGroupRules.map((r) => [r.targetHostKey, r.protocol, r.portRange])).toEqual([
      ['ecs-entry', 'all', '-1/-1'],
      ['ecs-app', 'all', '-1/-1'],
    ]);
    expect(
      planOf({
        rangeInstanceId: 'range-empty',
        topologySpec: {
          vpcCidr: '10.98.0.0/16',
          networkZones: [{ key: 'core', name: 'Core', purpose: 'business-zone', cidr: '10.98.1.0/24' }],
          hosts: [
            {
              key: 'ecs-custom',
              name: 'Custom',
              zoneKey: 'core',
              role: 'entry',
              privateIp: '10.98.1.10',
              exposePublic: true,
            },
          ],
          publicEntry: { hostKey: 'ecs-custom', protocols: [{ protocol: 'ssh', port: 22 }] },
        },
        compiledProvisionSpec: { securityGroupRulesConfigured: true, securityGroupRules: [] },
      }).securityGroupRules,
    ).toEqual([]);

    const plan = planOf({ rangeInstanceId: 'range-instance-1', topologySpec: threeZoneTopology('10.88') });
    expect(plan).toMatchObject({
      resourceNamePrefix: 'range-range-ins',
      modulePath: MOD,
      entryHostKey: 'dmz-entry',
      network: {
        vpcCidr: '10.88.0.0/16',
        secondaryVpcCidrs: ['172.16.0.0/16', '192.168.0.0/16'],
        dmzCidr: '10.88.10.0/24',
      },
    });
    expect(() =>
      planOf({
        rangeInstanceId: 'range-instance-1',
        allocatedCidr: '10.99.0.0/16',
        topologySpec: threeZoneTopology('10.88'),
      }),
    ).toThrow('does not match template topology VPC CIDR');

    const cps = planOf({
      rangeInstanceId: 'range-cps',
      compiledProvisionSpec: {
        schemaVersion: '1.0.0',
        identity: {
          templateSlug: 'e',
          templateVersion: 'v1',
          cloudProvider: 'alibaba_cloud',
          iacType: 'opentofu',
        },
        topology: { vpcCidr: '10.91.0.0/16', entryHostKey: 'dmz-entry' },
        networkZones: [
          {
            key: 'dmz',
            name: 'DMZ',
            cidr: '10.91.10.0/24',
            purpose: 'public-entry',
            isPublicEntry: true,
            routeRole: 'entry',
          },
          {
            key: 'office',
            name: 'Office',
            cidr: '10.91.20.0/24',
            purpose: 'user-workstations',
            isPublicEntry: false,
            routeRole: 'internal',
          },
          {
            key: 'server',
            name: 'Server',
            cidr: '10.91.30.0/24',
            purpose: 'application-servers',
            isPublicEntry: false,
            routeRole: 'internal',
          },
        ],
        hosts: [
          {
            key: 'dmz-entry',
            name: 'DMZ',
            role: 'entry',
            zoneKey: 'dmz',
            primaryPrivateIp: '10.91.10.10',
            exposePublic: true,
            networkInterfaces: [{ deviceIndex: 0, zoneKey: 'dmz', privateIp: '10.91.10.10' }],
          },
          {
            key: 'office-client',
            name: 'Office',
            role: 'workstation',
            zoneKey: 'office',
            primaryPrivateIp: '10.91.20.10',
            exposePublic: false,
            networkInterfaces: [{ deviceIndex: 0, zoneKey: 'office', privateIp: '10.91.20.10' }],
          },
          {
            key: 'server-app',
            name: 'Server',
            role: 'app',
            zoneKey: 'server',
            primaryPrivateIp: '10.91.30.10',
            exposePublic: false,
            networkInterfaces: [{ deviceIndex: 0, zoneKey: 'server', privateIp: '10.91.30.10' }],
          },
        ],
        natGateways: [{ key: 'nat-office', name: 'Office NAT', zoneKey: 'office' }],
        eips: [
          {
            key: 'eip-entry',
            name: 'Entry EIP',
            bindTargetType: 'host',
            bindTargetKey: 'dmz-entry',
            bandwidthMbps: 30,
          },
        ],
        snatEntries: [
          { key: 'snat-office', zoneKey: 'office', natGatewayKey: 'nat-office', eipKey: 'eip-entry' },
        ],
        dnatEntries: [
          {
            key: 'dnat-server-http',
            hostKey: 'server-app',
            natGatewayKey: 'nat-office',
            eipKey: 'eip-entry',
            protocol: 'tcp',
            externalPort: 8080,
            internalPort: 80,
          },
        ],
        securityGroupRules: [],
        aclRules: [
          {
            key: 'acl-dmz-http',
            zoneKey: 'dmz',
            direction: 'inbound',
            policy: 'allow',
            protocol: 'tcp',
            portRange: '80/80',
            sourceCidr: '0.0.0.0/0',
            priority: 10,
          },
        ],
        bootstrapScripts: [],
        runtimeSelections: { imagePolicies: {}, instanceTypePolicies: {} },
      },
    });
    expect([
      cps.snatEntries[0].sourceZoneKey,
      cps.dnatEntries[0].backendHostKey,
      cps.aclDefinitions[0].policy,
    ]).toEqual(['office', 'server-app', 'accept']);

    const full = planOf({
      rangeInstanceId: 'range-2',
      compiledSpec: {
        schemaVersion: '1.0.0',
        topology: {
          vpcCidr: '10.66.0.0/16',
          publicEntryHostKey: 'host-dmz-entry',
          networkZoneKeys: ['dmz', 'office', 'server'],
          hostKeys: ['host-dmz-entry', 'host-office-client', 'host-server-app'],
        },
        resources: [
          {
            id: 'switch-dmz',
            type: 'switch',
            provider: 'alibaba_cloud',
            config: { label: 'DMZ', zoneKey: 'dmz', cidr: '10.66.10.0/24', purpose: 'public-entry' },
          },
          {
            id: 'switch-office',
            type: 'switch',
            provider: 'alibaba_cloud',
            config: {
              label: 'Office',
              zoneKey: 'office',
              cidr: '10.66.20.0/24',
              purpose: 'user-workstations',
            },
          },
          {
            id: 'switch-server',
            type: 'switch',
            provider: 'alibaba_cloud',
            config: {
              label: 'Server',
              zoneKey: 'server',
              cidr: '10.66.30.0/24',
              purpose: 'application-servers',
            },
          },
          {
            id: 'host-dmz-entry',
            type: 'host',
            provider: 'alibaba_cloud',
            config: {
              label: 'DMZ',
              zoneKey: 'dmz',
              role: 'entry',
              privateIp: '10.66.10.10',
              exposePublic: true,
            },
          },
          {
            id: 'host-office-client',
            type: 'host',
            provider: 'alibaba_cloud',
            config: { label: 'Office', zoneKey: 'office', role: 'workstation', privateIp: '10.66.20.10' },
          },
          {
            id: 'host-server-app',
            type: 'host',
            provider: 'alibaba_cloud',
            config: { label: 'Server', zoneKey: 'server', role: 'app', privateIp: '10.66.30.10' },
          },
          {
            id: 'nat-office',
            type: 'nat_gateway',
            provider: 'alibaba_cloud',
            config: { label: 'NAT', zoneKey: 'office', snatEnabled: true },
          },
          {
            id: 'eip-office-nat',
            type: 'eip',
            provider: 'alibaba_cloud',
            config: {
              label: 'EIP',
              bindTargetType: 'nat_gateway',
              bindTargetKey: 'nat-office',
              bandwidthMbps: 50,
            },
          },
          {
            id: 'sg-entry-ssh',
            type: 'security_group_rule',
            provider: 'alibaba_cloud',
            config: {
              label: 'SSH',
              targetHostKey: 'host-dmz-entry',
              direction: 'ingress',
              policy: 'accept',
              protocol: 'tcp',
              portRange: '22/22',
              sourceCidr: '0.0.0.0/0',
              priority: 1,
            },
          },
          {
            id: 'acl-office',
            type: 'acl',
            provider: 'alibaba_cloud',
            config: {
              label: 'ACL',
              zoneKey: 'office',
              direction: 'inbound',
              policy: 'accept',
              protocol: 'tcp',
              portRange: '3389/3389',
              sourceCidr: '10.0.0.0/8',
              priority: 10,
            },
          },
          {
            id: 'snat-office',
            type: 'snat_entry',
            provider: 'alibaba_cloud',
            config: {
              label: 'SNAT',
              natGatewayKey: 'nat-office',
              sourceZoneKey: 'office',
              eipKey: 'eip-office-nat',
            },
          },
          {
            id: 'dnat-web',
            type: 'dnat_entry',
            provider: 'alibaba_cloud',
            config: {
              label: 'DNAT',
              natGatewayKey: 'nat-office',
              eipKey: 'eip-office-nat',
              backendHostKey: 'host-server-app',
              externalPort: 8080,
              internalPort: 80,
              protocol: 'tcp',
            },
          },
        ],
      },
    });
    expect([
      full.natGateways.length,
      full.securityGroupRules[0].key,
      full.aclDefinitions[0].zoneKey,
      full.dnatEntries[0].externalPort,
    ]).toEqual([1, 'sg-entry-ssh', 'office', 8080]);

    const rPlan = planOf({ rangeInstanceId: 'demo', topologySpec: threeZoneTopology('10.90') });
    const vars = new AlibabaCloudOpenTofuRenderer().render({
      plan: {
        ...rPlan,
        resourceNamePrefix: 'range-demo',
        hostDefinitions: [
          { ...rPlan.hostDefinitions[0], hostName: 'dmz-host-01' },
          { ...rPlan.hostDefinitions[1], hostName: null },
          { ...rPlan.hostDefinitions[2], hostName: 'server-app-01' },
        ],
        natGateways: [{ key: 'nat-office', name: 'NAT', zoneKey: 'office', snatEnabled: true }],
        eipDefinitions: [
          {
            key: 'eip-entry',
            name: 'EIP',
            bindTargetType: 'host',
            bindTargetKey: 'dmz-entry',
            bandwidthMbps: 30,
          },
        ],
        securityGroupRules: [
          {
            key: 'sg-ssh',
            name: 'SSH',
            targetHostKey: 'dmz-entry',
            direction: 'ingress',
            policy: 'accept',
            protocol: 'tcp',
            portRange: '22/22',
            sourceCidr: '0.0.0.0/0',
            priority: 1,
          },
        ],
        aclDefinitions: [
          {
            key: 'acl-o',
            name: 'ACL',
            zoneKey: 'office',
            direction: 'inbound',
            policy: 'accept',
            protocol: 'tcp',
            portRange: '3389/3389',
            sourceCidr: '10.0.0.0/8',
            priority: 10,
          },
        ],
        snatEntries: [
          {
            key: 'snat-o',
            name: 'SNAT',
            natGatewayKey: 'nat-office',
            sourceZoneKey: 'office',
            eipKey: 'eip-entry',
          },
        ],
        dnatEntries: [
          {
            key: 'dnat-w',
            name: 'DNAT',
            natGatewayKey: 'nat-office',
            eipKey: 'eip-entry',
            backendHostKey: 'server-app',
            backendPrivateIp: '10.90.20.30',
            backendZoneKey: 'office',
            externalPort: 8080,
            internalPort: 80,
            protocol: 'tcp',
          },
        ],
        hostNetworkInterfaces: [
          {
            hostKey: 'server-app',
            interfaces: [
              { deviceIndex: 0, zoneKey: 'server', privateIp: '10.90.30.10' },
              { deviceIndex: 1, zoneKey: 'office', privateIp: '10.90.20.30', description: 'pivot' },
            ],
          },
        ],
        bootstrapScripts: [
          {
            key: 'bs',
            name: 'BS',
            type: 'shell',
            content: '#!/bin/bash\necho ready',
            targetHostKeys: ['server-app'],
          },
        ],
        runtimeSelections: {
          imagePolicies: { si: { mode: 'fixed', imageId: 'custom' } },
          instanceTypePolicies: { st: { mode: 'prefer-list', preferredInstanceTypes: ['ecs.c7.large'] } },
        },
      },
      rangeInstanceId: 'range-1',
      zoneId: 'cn-hangzhou-h',
      attemptedZones: [{ zoneId: 'cn-hangzhou-h', canCreateAllHosts: true, estimatedTotalPrice: 7.25 }],
      instanceType: 'ecs.e-c1m1.large',
      hostInstanceTypes: {
        'dmz-entry': 'ecs.e-c1m1.large',
        'office-client': 'ecs.c7.large',
        'server-app': 'ecs.c7.large',
      },
      imageId: 'ubuntu.vhd',
      hostPasswords: { 'dmz-entry': 'ChangeMe123!' },
      instancePassword: 'ChangeMe123!',
      allowedIngressCidr: '0.0.0.0/0',
      internetMaxBandwidthOut: 50,
      systemDiskCategory: 'cloud_essd',
      systemDiskSize: 40,
      hostSystemDiskSizes: { 'dmz-entry': 50, 'server-app': 80 },
      tags: { range_instance_id: 'range-1' },
    });
    expect(vars).not.toHaveProperty('selected_zone_id');
    expect(vars).not.toHaveProperty('attempted_zones');
    expect(vars).toMatchObject({
      resource_name_prefix: 'range-demo',
      zone_id: 'cn-hangzhou-h',
      vpc_cidr: '10.90.0.0/16',
      entry_host_key: 'dmz-entry',
    });
    expect(vars.hosts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'dmz-entry', host_name: 'dmz-host-01', system_disk_size: 50 }),
        expect.not.objectContaining({ key: 'office-client', host_name: expect.anything() }),
      ]),
    );
  });

  it('executes OpenTofuRangeProvisioner create/update/destroy, enforces disk floor, policies, single ECS network & env isolation', async () => {
    expect(resolvePreferredInstanceTypes(2, 4)[0]).toMatch(/^ecs\.e-/);
    expect(createRangeProvisionerFromEnv({ env: {} })).toBeInstanceOf(OpenTofuRangeProvisioner);
    expect(createRangeProvisionerFromEnv({ env: { RANGE_PROVISIONER_MODE: 'dry-run' } })).toBeInstanceOf(
      DryRunRangeProvisioner,
    );

    const testCreds = new Proxy<Record<string, { username: string; password: string }>>(
      {},
      { get: () => ({ username: 'root', password: 'RuntimePassword123!' }) },
    );
    const baseCfg = {
      accessKeyId: 'db-ak',
      accessKeySecret: 'db-sk',
      defaultRegion: 'cn-hangzhou',
      defaultZoneId: 'cn-hangzhou-h',
    };
    const baseTopo = makeSimpleTopologySpec('10.90', 'dmz-entry', '10');
    const mkH = async (
      opts: {
        env?: Record<string, string | undefined>;
        imageResolver?: any;
        instanceTypeResolver?: any;
      } = {},
    ) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'open-tofu-prov-'));
      const workspacesRootDir = path.join(root, 'workspaces');
      await fs.mkdir(path.join(root, 'infra/module'), { recursive: true });
      await fs.mkdir(path.join(root, 'infra/opentofu/modules/alicloud-vpc-single-ecs'), { recursive: true });
      const runner = makeOpenTofuRunnerStub({
        apply: jest.fn(persistSuccessfulApply),
        showPlan: jest.fn().mockResolvedValue(fixturePlan),
        output: jest
          .fn()
          .mockResolvedValue({
            public_entry: {
              value: {
                host_role: 'dmz',
                public_ip: '1.1.1.1',
                private_ip: '10.90.10.10',
                ssh: 'ssh root@example.range',
              },
            },
            resource_summary: {
              value: {
                vpc_id: 'vpc-runtime',
                subnet_ids: { dmz: 'vsw-dmz' },
                host_ids: { 'dmz-entry': 'i-dmz' },
                resolved_instance_type: 'ecs.c7.large',
                resolved_image_id: 'ubuntu_24_04.vhd',
              },
            },
          }),
        destroy: jest.fn(async (o: { workspaceDir: string }) => {
          await fs.writeFile(
            path.join(o.workspaceDir, 'terraform.tfstate'),
            JSON.stringify({ version: 4, lineage: 'test-lineage', serial: 2, resources: [] }),
          );
          return { stdout: 'ok', stderr: '' };
        }),
      });
      const provisioner = new OpenTofuRangeProvisioner({
        runner,
        projectRootDir: root,
        workspacesRootDir,
        env: { OPENTOFU_INSTANCE_TYPE: 'ecs.c7.large', OPENTOFU_IMAGE_ID: 'ubuntu_24_04.vhd', ...opts.env },
        ...(opts.imageResolver ? { imageResolver: opts.imageResolver } : {}),
        ...(opts.instanceTypeResolver ? { availableInstanceTypeResolver: opts.instanceTypeResolver } : {}),
      });
      const readVars = async (id: string) => {
        const dir = path.join(workspacesRootDir, id);
        const name =
          (await fs.readdir(dir)).find((f) => f.endsWith('.tfvars.json')) ?? 'range.auto.tfvars.json';
        return JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
      };
      return { runner, provisioner, readVars, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
    };

    jest
      .mocked(imageCapacity.readAliyunImageSystemDisk)
      .mockResolvedValue({ imageId: 'img-1', minimumSystemDiskSize: 64, requestId: 'req-1' });
    const imageResolver = { resolve: jest.fn() };
    const h = await mkH({
      imageResolver,
      env: {
        HTTP_PROXY: 'http://proxy:8080',
        HTTPS_PROXY: 'http://proxy:8080',
        UNRELATED_SECRET_TOKEN: 'leaked',
      },
    });
    try {
      const steps: RangeProvisionStepEvent[] = [];
      const res = await h.provisioner.create({
        rangeInstanceId: 'inst-1',
        templateModulePath: 'infra/module',
        allocatedCidr: null,
        runtimeCredentials: { 'dmz-entry': { username: 'root', password: 'PersistedPassword123!' } },
        runtimeConfig: baseCfg,
        topologySpec: baseTopo,
        reportStep: async (ev) => {
          steps.push(ev);
        },
      });
      const vars = await h.readVars('inst-1');
      expect([
        vars.zone_id,
        vars.hosts[0].system_disk_size,
        vars.host_passwords['dmz-entry'],
        res.resourceSummary.vpcId,
      ]).toEqual(['cn-hangzhou-h', 64, 'PersistedPassword123!', 'vpc-runtime']);
      expect(steps.map((s) => s.stepName)).toEqual(
        expect.arrayContaining([
          'render_template',
          'tofu_init',
          'tofu_plan',
          'tofu_apply',
          'collect_outputs',
        ]),
      );
      const runnerEnv = h.runner.init.mock.calls[0][0].env as Record<string, string | undefined>;
      expect([
        runnerEnv.ALICLOUD_ACCESS_KEY,
        runnerEnv.HTTP_PROXY,
        runnerEnv.HTTPS_PROXY,
        runnerEnv.UNRELATED_SECRET_TOKEN,
      ]).toEqual(['db-ak', undefined, undefined, undefined]);

      h.runner.showPlan.mockResolvedValueOnce({
        format_version: '1.2',
        planned_values: {
          root_module: { resources: [{ mode: 'managed', address: 'terraform_data.fixture' }] },
        },
        resource_changes: [],
      });
      await h.provisioner.create({
        rangeInstanceId: 'inst-1',
        templateModulePath: 'infra/module',
        allocatedCidr: '10.90.0.0/16',
        preserveWorkspaceState: true,
        runtimeCredentials: testCreds,
        runtimeConfig: baseCfg,
        topologySpec: baseTopo,
      });
      await h.provisioner.destroy({
        rangeInstanceId: 'inst-1',
        templateModulePath: 'infra/module',
        allocatedCidr: '10.90.0.0/16',
        runtimeConfig: baseCfg,
        topologySpec: baseTopo,
      });
      expect(h.runner.destroy).toHaveBeenCalled();

      h.runner.plan.mockRejectedValueOnce(
        Object.assign(new Error('tofu plan failed'), { stderr: 'Error: InvalidZoneId detail' }),
      );
      const failSteps: RangeProvisionStepEvent[] = [];
      await expect(
        h.provisioner.create({
          rangeInstanceId: 'inst-fail',
          templateModulePath: 'infra/module',
          allocatedCidr: '10.90.0.0/16',
          runtimeCredentials: testCreds,
          runtimeConfig: baseCfg,
          topologySpec: baseTopo,
          reportStep: async (ev) => {
            failSteps.push(ev);
          },
        }),
      ).rejects.toThrow();
      expect(
        failSteps.some(
          (s) =>
            s.stepName === 'tofu_plan' &&
            s.status === 'failed' &&
            `${s.message ?? ''} ${s.stderrExcerpt ?? ''}`.includes('InvalidZoneId'),
        ),
      ).toBe(true);
    } finally {
      await h.cleanup();
    }

    const instanceTypeResolver = jest.fn(async () => 'ecs.e-c1m2.large');
    const h2 = await mkH({ env: { OPENTOFU_INSTANCE_TYPE: 'auto' }, imageResolver, instanceTypeResolver });
    try {
      await h2.provisioner.create({
        rangeInstanceId: 'single-1',
        instanceMode: 'single',
        templateModulePath: 'infra/opentofu/modules/alicloud-vpc-single-ecs',
        allocatedCidr: '10.200.0.0/16',
        runtimeCredentials: { 'single-host': { username: 'root', password: 'SinglePass123!' } },
        runtimeConfig: baseCfg,
        singleInstanceConfig: {
          hostKey: 'single-host',
          hostName: 'single-host',
          imageId: 'm-single-1',
          cpu: 2,
          memory: 4,
          systemDiskSize: 40,
        } as any,
        singleNetworkProfile: {
          vpcId: 'vpc-ex',
          vpcCidr: '10.200.0.0/16',
          vswitchIds: ['vsw-ex'],
          vswitchCidrs: ['10.200.1.0/24'],
          securityGroupId: 'sg-ex',
          zoneId: 'cn-hangzhou-h',
        } as any,
      });
      expect(await h2.readVars('single-1')).toMatchObject({
        existing_vpc_id: 'vpc-ex',
        existing_vswitch_id: 'vsw-ex',
        existing_security_group_id: 'sg-ex',
        image_id: 'm-single-1',
      });

      jest
        .spyOn(zoneScheduler, 'selectZoneAndHostInstanceTypes')
        .mockResolvedValue({
          zoneId: 'cn-hangzhou-h',
          hostInstanceTypes: { web: 'ecs.c7.large', db: 'ecs.g7.large' },
          fallbackOccurred: false,
          attemptedZones: ['cn-hangzhou-h'],
        } as any);
      imageResolver.resolve.mockClear();
      instanceTypeResolver.mockClear();
      await h2.provisioner.create({
        rangeInstanceId: 'multi-1',
        templateModulePath: 'infra/module',
        allocatedCidr: '10.91.0.0/16',
        runtimeCredentials: testCreds,
        runtimeConfig: baseCfg,
        topologySpec: {
          vpcCidr: '10.91.0.0/16',
          networkZones: [
            { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.91.10.0/24', isPublicEntry: true },
          ],
          hosts: [
            {
              key: 'web',
              name: 'Web',
              zoneKey: 'dmz',
              role: 'entry',
              privateIp: '10.91.10.10',
              exposePublic: true,
            },
            { key: 'db', name: 'DB', zoneKey: 'dmz', role: 'target', privateIp: '10.91.10.20' },
          ],
          publicEntry: { hostKey: 'web', protocols: [{ protocol: 'ssh', port: 22 }] },
        },
        compiledProvisionSpec: {
          topology: { vpcCidr: '10.91.0.0/16', entryHostKey: 'web' },
          networkZones: [
            { key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.91.10.0/24', isPublicEntry: true },
          ],
          hosts: [
            {
              key: 'web',
              name: 'Web',
              zoneKey: 'dmz',
              role: 'entry',
              primaryPrivateIp: '10.91.10.10',
              imageId: 'm-web',
              imagePolicyKey: 'iw',
              instanceTypePolicyKey: 'tw',
              imageStrategy: { mode: 'fixed', imageId: 'm-web' },
            },
            {
              key: 'db',
              name: 'DB',
              zoneKey: 'dmz',
              role: 'target',
              primaryPrivateIp: '10.91.10.20',
              imageId: 'm-db',
              imagePolicyKey: 'id',
              instanceTypePolicyKey: 'td',
              imageStrategy: { mode: 'fixed', imageId: 'm-db' },
            },
          ],
          runtimeSelections: {
            imagePolicies: {
              iw: { key: 'iw', mode: 'fixed', imageId: 'm-web' },
              id: { key: 'id', mode: 'fixed', imageId: 'm-db' },
            },
            instanceTypePolicies: {
              tw: { key: 'tw', mode: 'fixed', instanceType: 'ecs.c7.large' },
              td: { key: 'td', mode: 'fixed', instanceType: 'ecs.g7.large' },
            },
          },
        } as any,
        compiledSpec: {
          schemaVersion: '1.0.0',
          topology: {
            vpcCidr: '10.91.0.0/16',
            publicEntryHostKey: 'web',
            networkZoneKeys: ['dmz'],
            hostKeys: ['web', 'db'],
          },
          resources: [
            {
              id: 'web',
              type: 'host',
              provider: 'alibaba_cloud',
              config: {
                label: 'Web',
                zoneKey: 'dmz',
                role: 'entry',
                privateIp: '10.91.10.10',
                imageId: 'm-web',
                imageStrategy: { mode: 'fixed', imageId: 'm-web' },
                instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.c7.large' },
              },
            },
            {
              id: 'db',
              type: 'host',
              provider: 'alibaba_cloud',
              config: {
                label: 'DB',
                zoneKey: 'dmz',
                role: 'target',
                privateIp: '10.91.10.20',
                imageId: 'm-db',
                imageStrategy: { mode: 'fixed', imageId: 'm-db' },
                instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.g7.large' },
              },
            },
          ],
        } as any,
      });
      const mv = await h2.readVars('multi-1');
      expect(
        mv.hosts.map((x: any) => [x.key, x.image_id ?? mv.host_image_ids?.[x.key], x.instance_type]),
      ).toEqual([
        ['web', 'm-web', 'ecs.c7.large'],
        ['db', 'm-db', 'ecs.g7.large'],
      ]);
      expect([imageResolver.resolve.mock.calls.length, instanceTypeResolver.mock.calls.length]).toEqual([
        0, 0,
      ]);
    } finally {
      await h2.cleanup();
    }
  });
});

describe('controlled provisioning job evidence & safe identity boundaries', () => {
  const now = new Date('2026-10-10T00:00:00Z');
  const job: any = {
    id: 'job-1',
    cloudWorkspaceId: 'workspace-1',
    rangeInstanceId: 'range-1',
    jobType: 'destroy',
    status: 'succeeded',
    createdAt: now,
    startedAt: now,
    finishedAt: now,
    retryCount: 0,
    errorSummary: 'raw secret',
    topologySnapshot: {
      command: 'secret script',
      runtimeCredentials: { host: { password: 'private password' } },
    },
  };
  const context = {
    provider: 'alibaba_cloud',
    cloudAccountContextId: 'context-1',
    cloudAccountUid: '1234',
    regionId: 'cn-hangzhou',
    zoneId: 'cn-hangzhou-h',
    accessKeySecret: 'private key',
  };
  const inventory = {
    version: 1,
    rangeInstanceId: 'range-1',
    executionContext: context,
    resources: {
      hostIds: { win: 'i-win' },
      systemDiskIds: { win: 'd-system' },
      secondaryNetworkInterfaceIds: { 'win:nic-2': 'eni-secondary' },
      vpcId: 'vpc-owned',
      securityGroupIds: { win: 'sg-owned' },
      workspaceDir: '/private/state',
      userData: 'private script',
    },
    password: 'private password',
  };
  const step = (stepName: string, message: string | null = null): any => ({
    id: 'step-1',
    jobId: 'job-1',
    cloudWorkspaceId: 'workspace-1',
    stepName,
    status: 'succeeded',
    message,
    stdoutExcerpt: 'private stdout',
    stderrExcerpt: 'private stderr',
    startedAt: now,
    finishedAt: now,
    createdAt: now,
  });
  const ledger: any = {
    cloudWorkspaceId: 'workspace-1',
    rangeInstanceId: 'range-1',
    cloudProvider: 'alibaba_cloud',
    cloudAccountUid: '1234',
    regionId: 'cn-hangzhou',
    cloudResourceId: 'i-win',
    cloudResourceType: 'ecs',
    sourceProvisionJobId: 'job-create',
    billingStartAt: now,
    releasedAt: now,
    tagsSnapshot: { password: 'private password' },
  };
  const prismaMock = () => ({
    provisionJob: { findUnique: jest.fn(async () => job), findMany: jest.fn(async () => [job]) },
    rangeInstance: {
      findUnique: jest.fn(async () => ({ id: 'range-1', ownerUserId: 'alice', createdBy: 'alice' })),
    },
    provisionJobStepLog: {
      findMany: jest.fn(async () => [
        step('range_resource_inventory', JSON.stringify(inventory)),
        step('verify_destroy', 'private message'),
      ]),
    },
    billingLedgerResource: { findMany: jest.fn(async () => [ledger]) },
  });

  it('projects destroy/EIP/single-instance/billing-repair evidence safely, strips secrets, enforces ownership & strict query/identity formats', async () => {
    const out =
      'module.range.alicloud_instance.hosts["win"]: Destroying... [id=i-win]\nmodule.range.alicloud_instance.hosts["win"]: Destruction complete after 2s\nDestroy complete! Resources: 10 destroyed.\nprivate secret';
    const ev1 = buildProvisionJobEvidence(
      { ...job, status: 'failed' },
      [{ ...step('destroy'), stdoutExcerpt: out }],
      [],
      [ledger],
    );
    expect(ev1.destroyCommands).toEqual([
      {
        stepName: 'destroy',
        status: 'succeeded',
        completedBy: now,
        coverage: 'recorded_opentofu_output',
        commandReportedComplete: true,
        reportedDestroyedCount: 10,
        completedResourceIds: ['i-win'],
        completedAddresses: ['module.range.alicloud_instance.hosts["win"]'],
      },
    ]);
    expect(JSON.stringify(ev1)).not.toMatch(/private|secret|stdoutExcerpt/);

    const badOut = [
      'module.range.alicloud_instance.hosts["win"]: Destruction complete after 2s',
      'module.range.alicloud_instance.hosts["foreign"]: Destroying... [id=i-other]',
      'module.range.alicloud_instance.hosts["foreign"]: Destruction complete after 1s',
      'Destroy complete! Resources: 1 destroyed.',
    ].join('\n');
    expect(
      buildProvisionJobEvidence(
        job,
        [{ ...step('destroy'), status: 'failed', stdoutExcerpt: badOut }],
        [],
        [ledger],
      ).destroyCommands,
    ).toMatchObject([{ commandReportedComplete: false, completedResourceIds: [] }]);
    expect(
      buildProvisionJobEvidence({ ...job, jobType: 'create' }, [step('destroy')], [], [ledger])
        .destroyCommands,
    ).toEqual([]);

    const src = {
      ...job,
      jobType: 'create',
      topologySnapshot: {
        compiledProvisionSpec: {
          eips: [
            {
              key: 'ingress',
              bindTargetType: 'nat_gateway',
              bindTargetKey: 'shared',
              bandwidthMbps: 30,
              password: 'private',
            },
          ],
        },
      },
    };
    const evEip = buildProvisionJobEvidence(
      src,
      [
        step(
          'range_resource_inventory',
          JSON.stringify({ ...inventory, resources: { eipAllocationIds: { ingress: 'eip-owned' } } }),
        ),
      ],
      [],
      [{ ...ledger, sourceProvisionJobId: job.id, cloudResourceId: 'eip-owned', cloudResourceType: 'eip' }],
    );
    expect(evEip.eipAllocationIntents).toEqual([
      {
        cloudResourceId: 'eip-owned',
        key: 'ingress',
        bindTargetType: 'nat_gateway',
        bindTargetKey: 'shared',
        bandwidthMbps: 30,
      },
    ]);
    expect(JSON.stringify(evEip)).not.toContain('private');
    expect(
      buildProvisionJobEvidence(
        src,
        [step('range_resource_inventory', JSON.stringify(inventory))],
        [],
        [ledger],
      ).eipAllocationIntents,
    ).toEqual([]);

    const pCode = prismaMock();
    pCode.provisionJob.findUnique.mockResolvedValue({ ...job, status: 'failed' });
    pCode.rangeInstance.findUnique.mockResolvedValue({
      id: 'range-1',
      ownerUserId: 'alice',
      createdBy: 'alice',
      cloudWorkspaceId: job.cloudWorkspaceId,
      resourceSummary: { executionContext: context },
      runtimeCredentials: { win: { password: 'FixturePassword' } },
    } as any);
    pCode.provisionJobStepLog.findMany.mockResolvedValue([
      {
        ...step('tofu_apply'),
        status: 'failed',
        stdoutExcerpt:
          'SDKError: Code: InvalidUserData.NotSupported\nCode: Invalid.FixturePassword\nCode: Invalid.privatekey',
      },
      {
        ...step('tofu_apply'),
        status: 'failed',
        cloudWorkspaceId: 'foreign',
        stdoutExcerpt: 'Code: ForeignCode',
      },
    ]);
    const codeRes = await new ProvisionJobsService(
      pCode as any,
      {
        getAccountContextById: jest
          .fn()
          .mockResolvedValue({
            provider: 'alibaba_cloud',
            accountUid: context.cloudAccountUid,
            defaultRegion: context.regionId,
            accessKeyId: 'key-id',
            accessKeySecret: 'privatekey',
          }),
      } as any,
    ).getById('job-1', { id: 'alice', role: 'user' } as any, true);
    expect(codeRes.errorSummary).toBe('Alibaba cloud error codes: InvalidUserData.NotSupported');
    expect(JSON.stringify(codeRes)).not.toMatch(
      /FixturePassword|privatekey|ForeignCode|stdoutExcerpt|SDKError/,
    );

    const singleRec = step('single_instance_creation_receipt', JSON.stringify(inventory));
    expect(
      buildProvisionJobEvidence(job, [singleRec, { ...singleRec, cloudWorkspaceId: 'foreign' }], [], [])
        .inventories,
    ).toHaveLength(1);
    const repair = step(
      'platform_billing_origin_repair',
      JSON.stringify({ officialRowsFingerprint: 'private', rawPayload: 'private' }),
    );
    expect(
      JSON.stringify(
        buildProvisionJobEvidence(job, [repair, { ...repair, cloudWorkspaceId: 'foreign' }], [], []),
      ),
    ).not.toMatch(/private|rawPayload/);

    const pFull = prismaMock();
    const resFull = await new ProvisionJobsService(pFull as any).getById(
      'job-1',
      { id: 'alice', role: 'user' } as any,
      true,
    );
    expect(resFull).toMatchObject({
      id: 'job-1',
      evidence: { coverage: 'platform_recorded_job_evidence', invalidInventoryCount: 0 },
    });
    for (const f of [
      'private',
      'secret',
      'topologySnapshot',
      'stdoutExcerpt',
      'stderrExcerpt',
      'workspaceDir',
      'userData',
      'password',
    ])
      expect(JSON.stringify(resFull)).not.toContain(f);

    const pDef = prismaMock();
    expect(
      await new ProvisionJobsService(pDef as any).getById('job-1', { id: 'admin', role: 'admin' } as any),
    ).not.toHaveProperty('evidence');
    expect(pDef.provisionJobStepLog.findMany).not.toHaveBeenCalled();
    await expect(
      new ProvisionJobsService(prismaMock() as any).getById(
        'job-1',
        { id: 'other', role: 'user' } as any,
        true,
      ),
    ).rejects.toThrow('denied');

    const filt = buildProvisionJobEvidence(
      job,
      [
        step('verify_destroy'),
        { ...step('verify_destroy'), cloudWorkspaceId: 'foreign' },
        { ...step('verify_destroy'), jobId: 'foreign' },
      ],
      [
        job,
        { ...job, id: 'wr', rangeInstanceId: 'foreign' },
        { ...job, id: 'ww', cloudWorkspaceId: 'foreign' },
      ],
      [ledger, { ...ledger, cloudWorkspaceId: 'foreign' }, { ...ledger, rangeInstanceId: 'foreign' }],
    );
    expect([filt.steps.length, filt.relatedJobs.length, filt.billingResources.length]).toEqual([1, 1, 1]);

    for (const msg of [
      'not-json',
      JSON.stringify({ ...inventory, rangeInstanceId: 'foreign' }),
      JSON.stringify({ ...inventory, executionContext: { ...context, provider: 'unknown' } }),
      JSON.stringify({ ...inventory, resources: { hostIds: { win: 'invalid id\nprivate token' } } }),
    ]) {
      const r = buildProvisionJobEvidence(job, [step('range_resource_inventory', msg)], [], []);
      expect([r.inventories.length, r.invalidInventoryCount]).toEqual([0, 1]);
      expect(JSON.stringify(r)).not.toContain('private');
    }
    expect(buildProvisionJobEvidence(job, [step('untrusted phase', 'verified')], [], []).steps).toEqual([]);

    const col = {
      ...inventory,
      resources: {
        hostIds: {
          'module.range.alicloud_instance.hosts["win"]#1': 'i-owned',
          'observed:module.range.alicloud_instance.hosts["win"]#2': 'i-old',
        },
        securityGroupIds: { 'module.range.alicloud_security_group.default': 'sg-owned' },
      },
    };
    expect(
      buildProvisionJobEvidence(job, [step('range_resource_inventory', JSON.stringify(col))], [], [])
        .inventories[0].resources,
    ).toEqual(col.resources);

    for (const bad of [
      {
        provider: 'alibaba_cloud',
        field: 'dnatEntryIds',
        id: 'TCP://vpc-owned:nat-owned@203.0.113.10:3389',
        retired: true,
      },
      { provider: 'alibaba_cloud', field: 'snatEntryIds', id: 'nat-owned#subnet-main', retired: true },
      { provider: 'alibaba_cloud', field: 'dnatEntryIds', id: 'TCP://vpc-owned:nat-owned@203.0.113.10:3389' },
      { provider: 'tencent_cloud', field: 'hostIds', id: 'nat-owned#subnet-main' },
      { provider: 'tencent_cloud', field: 'dnatEntryIds', id: 'TCP://vpc-owned:nat-owned@999.0.0.1:3389' },
      {
        provider: 'tencent_cloud',
        field: 'dnatEntryIds',
        id: 'TCP://vpc-owned:nat-owned@203.0.113.10:65536',
      },
      { provider: 'tencent_cloud', field: 'dnatEntryIds', id: 'TCP://private:password@203.0.113.10:3389' },
      { provider: 'tencent_cloud', field: 'snatEntryIds', id: 'nat-owned#subnet-main\nprivate secret' },
    ]) {
      const resources = bad.retired
        ? { retiredResources: { [bad.field]: { [bad.id]: bad.id } } }
        : { [bad.field]: { native: bad.id } };
      const r = buildProvisionJobEvidence(
        job,
        [
          step(
            'range_resource_inventory',
            JSON.stringify({
              ...inventory,
              executionContext: { ...context, provider: bad.provider },
              resources,
            }),
          ),
        ],
        [],
        [],
      );
      expect(r.invalidInventoryCount).toBe(1);
      expect(JSON.stringify(r)).not.toContain('private');
    }
    expect(
      buildProvisionJobEvidence(
        job,
        [
          step(
            'range_resource_inventory',
            JSON.stringify({
              ...inventory,
              resources: { hostIds: { 'module.private.command["secret"]': 'i-owned' } },
            }),
          ),
        ],
        [],
        [],
      ).invalidInventoryCount,
    ).toBe(1);

    const svcMock: any = { getById: jest.fn() };
    const ctrl = new ProvisionJobsController(svcMock);
    const req: any = { adminUser: { id: 'alice' } };
    ctrl.getById(req, 'job-1', 'true');
    expect(svcMock.getById).toHaveBeenLastCalledWith('job-1', req.adminUser, true, false, undefined);
    ctrl.getById(req, 'job-1', undefined, 'true', 'i-owned,d-owned');
    expect(svcMock.getById).toHaveBeenLastCalledWith('job-1', req.adminUser, false, true, [
      'i-owned',
      'd-owned',
    ]);
    for (const call of [
      () => ctrl.getById(req, 'job-1', 'yes'),
      () => ctrl.getById(req, 'job-1', undefined, 'true', 'i-owned,i-owned'),
      () => ctrl.getById(req, 'job-1', undefined, 'true', 'i-owned,../../secret'),
      () => ctrl.getById(req, 'job-1', undefined, 'false', 'i-owned'),
    ])
      expect(call).toThrow();
  });
});

describe('legacy native batches: real ECS contract, multi-user isolation & complete cleanup', () => {
  const alice = { id: 'alice', username: 'Alice', role: 'user' as const };
  const bob = { id: 'bob', username: 'Bob', role: 'user' as const };
  const admin = { id: 'admin', username: 'Admin', role: 'admin' as const };
  const account = makeAliyunAccount({
    cloudAccountContextId: 'account-context',
    accountUid: 'account-1',
    accessKeyId: 'synthetic-ak',
    accessKeySecret: 'synthetic-sk',
  });

  beforeEach(() =>
    jest
      .spyOn(imageCapacity, 'readAliyunImageSystemDisk')
      .mockImplementation(async (_a, imageId) => ({
        imageId,
        minimumSystemDiskSize: 20,
        requestId: 'image-request',
      })),
  );
  afterEach(() => jest.restoreAllMocks());

  async function fixture(failDiskForOwner?: string) {
    const { prisma, adminTx } = createPrismaStub();
    const snapshot = await prisma.cloudImageSnapshot.create({
      data: {
        provider: 'alibaba_cloud',
        accountUid: account.accountUid,
        accountScopeKey: account.accountUid,
        regionId: account.defaultRegion,
        scope: 'custom',
        imageId: 'm-test',
        sourceImageName: 'Ubuntu',
        status: 'Available',
        isAvailable: true,
        lastSyncedAt: new Date(),
      },
    });
    const asset = await collectPlatformImageAssetQuery(prisma, {
      snapshotId: snapshot.id,
      displayName: 'Ubuntu',
      visibility: 'platform',
    });
    const profile = await upsertSingleInstanceNetworkProfileQuery(prisma, {
      provider: 'alibaba_cloud',
      cloudAccountUid: account.accountUid,
      cloudAccountContextId: account.cloudAccountContextId,
      regionId: account.defaultRegion,
      zoneId: account.defaultZoneId,
      workspaceKey: 'single-instance-network-account-1-cn-hangzhou-cn-hangzhou-h',
      createdByUserId: alice.id,
      managedByPlatform: true,
      vpcId: 'vpc-test',
      vpcCidr: '10.99.0.0/16',
      vswitchIds: ['vsw-1', 'vsw-2', 'vsw-3'],
      vswitchCidrs: ['10.99.1.0/24', '10.99.2.0/24', '10.99.3.0/24'],
      securityGroupId: 'sg-test',
      securityGroupName: 'test',
    });
    const config: any = makeSystemConfigStub(account, { instanceTypeId: 'ecs.u1-c1m1.large' });
    const native: any = new SingleInstanceBatchExecutionService(prisma, config);
    const cloud = new Map<string, any>();
    const calls: any[] = [];
    const tokens = new Map<string, { id: string; parameters: any }>();
    let count = 0;
    let failed = false;
    native.performAliyunRpcRequest = async (input: any) => {
      calls.push({ action: input.action, regionId: input.regionId, parameters: input.parameters });
      expect(input.regionId).toBe(account.defaultRegion);
      const p = input.parameters ?? {};
      if (input.action === 'RunInstances') {
        expect([p.InstanceType, p.PrivateIpAddress]).toEqual(['ecs.u1-c1m1.large', undefined]);
        const prev = tokens.get(p.ClientToken);
        if (prev) {
          expect(p).toEqual(prev.parameters);
          return { InstanceIdSets: { InstanceIdSet: [prev.id] } };
        }
        const tags = Object.fromEntries(
          Object.keys(p)
            .filter((k) => /^Tag\.\d+\.Key$/.test(k))
            .map((k) => [p[k], p[k.replace('.Key', '.Value')]]),
        );
        const id = `i-${++count}`;
        tokens.set(p.ClientToken, { id, parameters: structuredClone(p) });
        cloud.set(id, {
          id,
          tags,
          privateIp: `10.99.1.${count + 10}`,
          publicIp: `192.0.2.${count}`,
          diskId: `d-${count}`,
        });
        return { InstanceIdSets: { InstanceIdSet: [id] } };
      }
      if (input.action === 'DescribeInstances') {
        const ids = p.InstanceIds ? JSON.parse(p.InstanceIds) : null;
        const rows = [...cloud.values()].filter((e) =>
          ids ? ids.includes(e.id) : p['Tag.1.Value'] ? e.tags.RangeInstanceId === p['Tag.1.Value'] : true,
        );
        return {
          RequestId: 'test',
          TotalCount: rows.length,
          PageNumber: Number(p.PageNumber ?? 1),
          PageSize: Number(p.PageSize ?? 100),
          Instances: {
            Instance: rows.map((e) => ({
              InstanceId: e.id,
              Tags: { Tag: ecsTags(e.tags) },
              Status: 'Running',
              PublicIpAddress: { IpAddress: [e.publicIp] },
              VpcAttributes: { PrivateIpAddress: { IpAddress: [e.privateIp] } },
            })),
          },
        };
      }
      if (input.action === 'DescribeDisks') {
        const entry = cloud.get(p.InstanceId);
        if (failDiskForOwner && !failed && entry?.tags.PlatformUserId === failDiskForOwner) {
          failed = true;
          throw new Error('Synthetic disk lookup failure');
        }
        const req = p.DiskIds ? JSON.parse(p.DiskIds) : null;
        const rows = req ? [...cloud.values()].filter((v) => req.includes(v.diskId)) : entry ? [entry] : [];
        return {
          RequestId: 'disks',
          PageNumber: 1,
          PageSize: 100,
          TotalCount: rows.length,
          Disks: {
            Disk: rows.map((v) => ({
              DiskId: v.diskId,
              InstanceId: v.id,
              Type: 'system',
              DeleteWithInstance: true,
              Tags: { Tag: ecsTags(v.tags) },
            })),
          },
        };
      }
      if (input.action === 'DeleteInstances') {
        for (const [k, v] of Object.entries(p)) if (k.startsWith('InstanceId.')) cloud.delete(v as string);
        return { RequestId: 'deleted' };
      }
      return { RequestId: 'ok' };
    };
    const network = new SingleInstanceNetworkService(
      prisma,
      config,
      {
        destroyDefaultProfile: jest.fn(async (_p, _a, v) => {
          await v();
        }),
      } as any,
      new CidrPoolService(),
      native,
      undefined,
      adminTx,
    );
    const worker: any = new ProvisioningWorkerService(
      prisma,
      { create: async () => {}, destroy: async () => {} } as any,
      config,
      native,
      { reconcile: async () => {} } as any,
    );
    worker.dispatch = jest.fn();
    const service = new SingleInstancesService(
      prisma,
      config,
      {
        ensureDefaultProfile: async () => profile,
        allocateVswitch: network.allocateVswitch.bind(network),
      } as any,
      native,
      worker,
      {} as any,
      undefined,
      undefined,
      adminTx,
    );
    await network.registerCleanup(
      profile.id,
      'synthetic-run',
      '2020-01-01T00:00:00Z',
      [alice.id, bob.id],
      admin,
    );
    const launch = async (actor: typeof alice) => {
      const res = await service.launch(
        {
          name: actor.username,
          platformImageAssetId: asset.id,
          cpu: 2,
          memory: 2,
          quantity: 2,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        actor.id,
      );
      await markQueuedInstancesAsLegacyNative(
        prisma,
        res.instances.map((i) => i.id),
      );
      return {
        ...res,
        instances: await Promise.all(
          res.instances.map(
            async (m) => (await prisma.rangeInstance.findUnique({ where: { id: m.id } }))! as any,
          ),
        ),
      };
    };
    return {
      prisma,
      adminTx,
      config,
      native,
      cloud,
      calls,
      profile,
      network,
      service,
      worker,
      launch,
      drain: () => pumpLegacySingleInstanceWorker(worker, prisma),
    };
  }

  it('blocks unbound/mismatched accounts, isolates Alice/Bob batches, rolls back failed disks & enforces network cleanup guards', async () => {
    for (const [op, missing] of [
      ['create', 'cloudAccountContextId'],
      ['create', 'cloudAccountUid'],
      ['destroy', 'cloudAccountContextId'],
      ['destroy', 'cloudAccountUid'],
    ] as const) {
      const f = await fixture();
      const a = await f.launch(alice);
      await f.drain();
      const orig: any = (await f.prisma.rangeInstance.findUnique({ where: { id: a.instances[0].id } }))!;
      const cfg = { ...orig.singleInstanceConfig! };
      delete cfg[missing];
      const job = await f.prisma.provisionJob.create({
        data: {
          rangeInstanceId: orig.id,
          jobType: op === 'create' ? 'retry' : 'destroy',
          triggeredBy: alice.id,
        },
      });
      await f.prisma.rangeInstance.update({
        where: { id: orig.id },
        data: {
          singleInstanceConfig: cfg,
          lastJobId: job.id,
          status: op === 'create' ? 'creating' : 'destroying',
          errorSummary: 'earlier',
        },
      });
      f.calls.length = 0;
      await (op === 'create' ? f.native.executeCreateBatch : f.native.executeDestroyBatch).call(f.native, [
        {
          instance: (await f.prisma.rangeInstance.findUnique({ where: { id: orig.id } }))!,
          job: await f.adminTx.claimProvisionJob(job.id, new Date()),
        },
      ]);
      expect([
        (await f.prisma.rangeInstance.findUnique({ where: { id: orig.id } }))?.status,
        f.cloud.size,
        f.calls.length,
      ]).toEqual(['destroy_failed', 2, 0]);
      await expect(f.service.retry(orig.id, alice)).rejects.toThrow('缺少原云账号绑定');
    }
    for (const invalid of [
      { accountUidResolved: false },
      { accountUid: 'other-account' },
      { cloudAccountContextId: 'other-context' },
      null,
    ]) {
      const f = await fixture();
      const a = await f.launch(alice);
      await f.drain();
      const orig: any = (await f.prisma.rangeInstance.findUnique({ where: { id: a.instances[0].id } }))!;
      const job = await f.prisma.provisionJob.create({
        data: { rangeInstanceId: orig.id, jobType: 'destroy', triggeredBy: alice.id },
      });
      await f.prisma.rangeInstance.update({
        where: { id: orig.id },
        data: { lastJobId: job.id, status: 'destroying' },
      });
      if (invalid) f.config.getAccountContextById.mockResolvedValue({ ...account, ...invalid });
      else f.config.getAccountContextById.mockRejectedValue(new Error('unavailable'));
      f.calls.length = 0;
      await f.native.executeDestroyBatch([
        {
          instance: (await f.prisma.rangeInstance.findUnique({ where: { id: orig.id } }))!,
          job: await f.adminTx.claimProvisionJob(job.id, new Date()),
        },
      ]);
      expect([
        (await f.prisma.rangeInstance.findUnique({ where: { id: orig.id } }))?.status,
        f.cloud.size,
        f.calls.length,
      ]).toEqual(['destroy_failed', 2, 0]);
    }

    const f = await fixture();
    const [a, b] = await Promise.all([f.launch(alice), f.launch(bob)]);
    expect(
      new Set(
        [...a.instances, ...b.instances].map(
          (i) => (i.runtimeScenarioTemplateSpec as any).hosts[0].primaryPrivateIp,
        ),
      ).size,
    ).toBe(4);
    await expect(f.service.destroyBatch(a.batch.id, alice)).rejects.toThrow('仍在创建');
    f.config.getAccountContext.mockResolvedValue({ ...account, defaultRegion: 'cn-shanghai' });
    await f.drain();
    expect([
      (await f.prisma.rangeInstance.findMany()).every((i: any) => i.status === 'running'),
      f.cloud.size,
    ]).toEqual([true, 4]);
    await expect(f.service.destroyBatch(a.batch.id, bob)).rejects.toThrow('access denied');
    await expect(f.network.destroy(f.profile.id, alice, 'synthetic-run')).rejects.toThrow('administrators');
    await expect(f.network.destroy(f.profile.id, admin, 'synthetic-run')).rejects.toThrow('referenced');
    await expect(f.network.destroy(f.profile.id, admin, 'different-run')).rejects.toThrow('pre-registered');

    const status = await f.service.getCloudResourceStatus(a.instances[0].id, alice);
    expect(status.matchedInstances).toEqual([expect.objectContaining({ ownerUserId: alice.id })]);
    expect(JSON.stringify(status)).not.toContain('password');

    await Promise.all([f.service.destroyBatch(a.batch.id, alice), f.service.destroyBatch(a.batch.id, alice)]);
    await f.drain();
    expect(f.cloud.size).toBe(2);
    await f.service.destroyBatch(b.batch.id, bob);
    await f.drain();
    expect(f.cloud.size).toBe(0);
    await f.network.destroy(f.profile.id, admin, 'synthetic-run');
    expect(
      await f.prisma.singleInstanceNetworkProfile.findUnique({ where: { id: f.profile.id } }),
    ).toBeNull();

    const fd = await fixture(alice.id);
    await Promise.all([fd.launch(alice), fd.launch(bob)]);
    await fd.drain();
    const insts: any[] = await fd.prisma.rangeInstance.findMany();
    const failed = insts.find((i) => i.status === 'create_failed')!;
    expect([failed.resourceSummary, fd.cloud.size]).toEqual([null, 3]);
    expect(
      (await fd.prisma.billingLedgerResource.findMany({ where: { rangeInstanceId: failed.id } })).every(
        (r: any) => r.releasedAt !== null,
      ),
    ).toBe(true);
  }, 15_000);

  it('fences stale refresh/reclaimed creates, retries billing release, stops superseded deletes & guards deadlines/claims', async () => {
    const fRef = await fixture();
    const aRef = await fRef.launch(alice);
    await fRef.drain();
    const iRef = (await fRef.prisma.rangeInstance.findUnique({ where: { id: aRef.instances[0].id } }))!;
    const jRef = await fRef.prisma.provisionJob.create({
      data: { rangeInstanceId: iRef.id, jobType: 'refresh_status', triggeredBy: alice.id },
    });
    await fRef.prisma.rangeInstance.update({ where: { id: iRef.id }, data: { lastJobId: jRef.id } });
    const cRef = await fRef.adminTx.claimProvisionJob(jRef.id, new Date());
    await fRef.prisma.rangeInstance.update({
      where: { id: iRef.id },
      data: { status: 'destroyed', lastJobId: null },
    });
    await fRef.native.refreshSingleInstanceAccessEntry({ instance: iRef, job: cRef });
    expect((await fRef.prisma.rangeInstance.findUnique({ where: { id: iRef.id } }))?.status).toBe(
      'destroyed',
    );

    const fRec = await fixture();
    const iRec = (await fRec.launch(alice)).instances[0];
    const jRec = (await fRec.prisma.provisionJob.findUnique({ where: { id: iRec.lastJobId! } }))!;
    const cRec = await fRec.adminTx.claimProvisionJob(jRec.id, new Date());
    const gate = createGate(),
      ready = createGate();
    let pause = true;
    const baseRec = fRec.native.performAliyunRpcRequest;
    fRec.native.performAliyunRpcRequest = async (inp: any) => {
      const r = await baseRec(inp);
      if (inp.action === 'RunInstances' && pause) {
        pause = false;
        ready.release();
        await gate.promise;
      }
      return r;
    };
    const oldRun = fRec.native.executeCreateBatch([{ instance: iRec, job: cRec }]);
    await ready.promise;
    await fRec.adminTx.requeueInterruptedProvisionJobs(new Date(Date.now() + 1000));
    const reclaimed = await fRec.adminTx.claimProvisionJob(jRec.id, new Date(Date.now() + 2000));
    gate.release();
    await oldRun;
    await fRec.native.executeCreateBatch([
      { instance: await fRec.prisma.rangeInstance.findUnique({ where: { id: iRec.id } }), job: reclaimed },
    ]);
    expect([
      fRec.cloud.size,
      fRec.calls.filter((c) => c.action === 'RunInstances').length,
      (await fRec.prisma.rangeInstance.findUnique({ where: { id: iRec.id } }))?.status,
    ]).toEqual([1, 1, 'destroy_failed']);

    for (const kind of ['foreign-owner', 'malformed-empty', 'malformed-cleanup'] as const) {
      const f = await fixture();
      const a = await f.launch(alice);
      await f.drain();
      if (kind === 'foreign-owner') for (const r of f.cloud.values()) r.tags.PlatformUserId = 'bob';
      else if (kind === 'malformed-empty')
        f.native.performAliyunRpcRequest = async (inp: any) =>
          inp.action === 'DescribeInstances'
            ? inp.parameters?.['Tag.1.Value']
              ? { RequestId: 'inc', Instances: { Instance: [] } }
              : { RequestId: 'e', TotalCount: 0, Instances: { Instance: [] } }
            : { RequestId: 'ok' };
      else f.native.performAliyunRpcRequest = async () => ({ RequestId: 'ambiguous' });
      await f.service.destroyBatch(a.batch.id, alice);
      await f.drain();
      expect((await f.prisma.rangeInstance.findMany()).every((i: any) => i.status === 'destroy_failed')).toBe(
        true,
      );
    }

    const fBill = await fixture();
    const aBill = await fBill.launch(alice);
    await fBill.drain();
    const origUpd = fBill.prisma.billingLedgerResource.update.bind(fBill.prisma.billingLedgerResource);
    let failOnce = true;
    jest.spyOn(fBill.prisma.billingLedgerResource, 'update').mockImplementation((async (args: any) => {
      if (args?.data?.releasedAt && failOnce) {
        failOnce = false;
        throw new Error('db fail');
      }
      return origUpd(args);
    }) as any);
    await fBill.service.destroy(aBill.instances[0].id, alice);
    await fBill.drain();
    expect(
      (await fBill.prisma.rangeInstance.findUnique({ where: { id: aBill.instances[0].id } }))?.status,
    ).toBe('destroy_failed');
    await fBill.service.destroy(aBill.instances[0].id, alice);
    await fBill.drain();
    expect(
      await fBill.prisma.rangeInstance.findUnique({ where: { id: aBill.instances[0].id } }),
    ).toMatchObject({ status: 'destroyed', errorSummary: null });

    const fClaim = await fixture();
    const iClaim = (await fClaim.launch(alice)).instances[0];
    const jClaim = (await fClaim.prisma.provisionJob.findUnique({ where: { id: iClaim.lastJobId! } }))!;
    const spy = jest
      .spyOn(AdminTransactionsService.prototype, 'commitSingleInstanceClaim')
      .mockResolvedValueOnce(false);
    await fClaim.native.executeCreateBatch([
      {
        instance: (await fClaim.prisma.rangeInstance.findUnique({ where: { id: iClaim.id } }))!,
        job: await fClaim.adminTx.claimProvisionJob(jClaim.id, new Date()),
      },
    ]);
    spy.mockRestore();
    expect([
      ((await fClaim.prisma.rangeInstance.findUnique({ where: { id: iClaim.id } })) as any)
        ?.singleInstanceConfig?.nativeCreateJobId,
      fClaim.calls.filter((c) => c.action === 'RunInstances').length,
    ]).toEqual([undefined, 0]);

    const fClose = await fixture();
    const iClose = (await fClose.launch(alice)).instances[0];
    const close = new Date(Date.now() + 10 * 60_000).toISOString();
    await fClose.prisma.rangeInstance.update({
      where: { id: iClose.id },
      data: {
        singleInstanceConfig: {
          ...iClose.singleInstanceConfig!,
          autoReleaseTime: close,
          cloudReleaseDeadline: {
            provider: 'alibaba_cloud',
            platformExpiresAt: close,
            creationPhaseStartedAt: new Date().toISOString(),
            cloudReleaseAt: close,
            sourceProvisionJobId: 'earlier',
            status: 'unverified',
          },
        },
      },
    });
    await fClose.native.executeCreateBatch([
      {
        instance: (await fClose.prisma.rangeInstance.findUnique({ where: { id: iClose.id } }))!,
        job: await fClose.adminTx.claimProvisionJob(iClose.lastJobId!, new Date()),
      },
    ]);
    expect(await fClose.prisma.rangeInstance.findUnique({ where: { id: iClose.id } })).toMatchObject({
      status: 'create_failed',
      errorSummary: expect.stringContaining('too close'),
    });
    await fClose.prisma.singleInstanceNetworkProfile.update({
      where: { id: fClose.profile.id },
      data: { status: 'destroying' },
    });
    await expect(fClose.network.ensureDefaultProfile(account, alice.id)).rejects.toThrow(
      'cleanup is required',
    );
    fClose.native.performAliyunRpcRequest = async () => ({ Instances: { Instance: [] }, TotalCount: 0 });
    await expect(fClose.service.getCloudResourceStatus(iClose.id, alice)).rejects.toThrow(
      'incomplete or malformed',
    );
  });
});
