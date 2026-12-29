import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConflictException } from '@nestjs/common';

import { isValidCloudDiskId } from '../src/admin/instance-disk-inventory';
import {
  OpenStackClient,
  type OpenStackComputeLimits,
  type OpenStackNetworkQuotaDetails,
} from '../src/admin/openstack-client';
import { buildProvisionJobEvidence } from '../src/admin/provision-job-evidence';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { readSingleInstanceCreationRejection } from '../src/admin/single-instance-creation-rejection';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import {
  buildOpenStackSingleBatchMemberTargets,
  SingleInstanceOpenTofuExecutionService,
} from '../src/admin/single-instance-opentofu-execution.service';
import { readOpenStackSingleRecordedResourceStatus } from '../src/admin/single-instance-recorded-resource-status';
import { readProvenSingleInstanceIds } from '../src/admin/single-instance-resource-origin';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { runInCloudWorkspace } from '../src/auth/cloud-workspace-scope';
import {
  assertCloudReleaseDeadlineCanCreate,
  createHostCloudReleaseDeadline,
  hasSingleInstanceLaunchWindow,
  verifyCloudReleaseDeadlines,
} from '../src/provisioning/cloud-release-deadlines';
import { OpenTofuRangeProvisioner } from '../src/provisioning/open-tofu-range-provisioner';
import { buildOpenStackRunnerEnv } from '../src/provisioning/openstack-runner-env';
import { ProvisioningWorkerService } from '../src/provisioning/provisioning-worker.service';
import { validRangeResourceCreatedEvent } from '../src/provisioning/range-resource-creation-receipts';
import {
  assertRangeStateMatchesInventory,
  assertRangeStateOwnership,
  desiredResources,
} from '../src/provisioning/range-update-plan-safety';
import { learnerEnvironmentState } from '../src/teaching/learner-environment-state';
import * as teachingImageSource from '../src/teaching/teaching-image-source';
import {
  makeFlavor,
  makeGlanceImage,
  makeNovaServer,
  makeOpenStackRuntimeConfig,
  OS_IDS,
  SAMPLE_OS_PEM,
} from './support/openstack-harness';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const openStackAccount = makeOpenStackRuntimeConfig({
  providerConfig: {
    authUrl: 'https://keystone.lab.local:5000',
    authType: 'application_credential',
    projectId: OS_IDS.projectId,
    externalNetworkId: OS_IDS.extNetId,
    externalNetworkName: 'public',
    endpointInterface: 'public',
    insecure: false,
    caCert: SAMPLE_OS_PEM,
    bootFromVolume: false,
  },
});
const osScope = {
  cloudWorkspaceId: 'ws-os-1',
  provider: 'openstack' as const,
  accountUid: openStackAccount.accountUid!,
  cloudAccountContextId: openStackAccount.cloudAccountContextId!,
  actorUserId: 'admin-1',
};
const execCtx = {
  provider: 'openstack' as const,
  cloudAccountContextId: openStackAccount.cloudAccountContextId!,
  cloudAccountUid: openStackAccount.accountUid!,
  regionId: 'RegionOne',
  zoneId: 'nova',
};

const withTmpDir = async <T>(prefix: string, fn: (dir: string) => Promise<T>) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
};

describe('OpenStack OpenTofu provisioning end-to-end orchestration', () => {
  afterEach(() => jest.restoreAllMocks());

  it('builds isolated OS_* runner env (app_cred + password), cleans 0600 OS_CACERT, validates UUIDv4 receipts/targets & DB-only expiry', () =>
    withTmpDir('os-runner-env-', async (tmpDir) => {
      const appCred = await buildOpenStackRunnerEnv({
        runtimeConfig: openStackAccount,
        workspaceDir: tmpDir,
        workspacesRootDir: tmpDir,
        baseEnv: {
          PATH: '/usr/bin',
          ALICLOUD_ACCESS_KEY: 'strip',
          TENCENTCLOUD_SECRET_ID: 'strip',
          OS_PROJECT_ID: 'strip',
          OS_PROJECT_NAME: 'strip',
        },
        skipProviderMirror: true,
      });
      expect(appCred.env).toMatchObject({
        OS_AUTH_URL: 'https://keystone.lab.local:5000/v3',
        OS_REGION_NAME: 'RegionOne',
        OS_INTERFACE: 'public',
        OS_ENDPOINT_TYPE: 'public',
        OS_INSECURE: 'false',
        OS_AUTH_TYPE: 'v3applicationcredential',
        OS_APPLICATION_CREDENTIAL_ID: 'app-cred-id-123',
        OS_APPLICATION_CREDENTIAL_SECRET: 'app-cred-secret-456',
        OS_CACERT: appCred.caCertPath,
      });
      for (const k of [
        'OS_PROJECT_ID',
        'OS_PROJECT_NAME',
        'OS_TENANT_ID',
        'ALICLOUD_ACCESS_KEY',
        'TENCENTCLOUD_SECRET_ID',
      ])
        expect(appCred.env[k]).toBeUndefined();
      expect((await fs.stat(appCred.caCertPath!)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(appCred.caCertPath!, 'utf8')).toContain('BEGIN CERTIFICATE');
      await appCred.cleanup();
      await expect(fs.stat(appCred.caCertPath!)).rejects.toThrow();

      const pass = await buildOpenStackRunnerEnv({
        runtimeConfig: {
          ...openStackAccount,
          accessKeyId: 'admin',
          accessKeySecret: 'super-pass',
          providerConfig: {
            authUrl: 'https://keystone.lab.local:5000/v3',
            authType: 'password',
            projectName: 'cyber-range',
            userDomainName: 'Default',
            projectDomainName: 'CorpDomain',
            endpointInterface: 'internal',
            insecure: true,
          },
        },
        workspaceDir: tmpDir,
        workspacesRootDir: tmpDir,
        skipProviderMirror: true,
      });
      expect(pass.env).toMatchObject({
        OS_AUTH_TYPE: 'password',
        OS_USERNAME: 'admin',
        OS_PASSWORD: 'super-pass',
        OS_PROJECT_NAME: 'cyber-range',
        OS_USER_DOMAIN_NAME: 'Default',
        OS_PROJECT_DOMAIN_NAME: 'CorpDomain',
        OS_INTERFACE: 'internal',
        OS_ENDPOINT_TYPE: 'internal',
        OS_INSECURE: 'true',
      });
      expect(pass.caCertPath).toBeNull();
      await pass.cleanup();

      expect(
        validRangeResourceCreatedEvent(
          {
            address: 'module.range.openstack_compute_instance_v2.hosts["dmz"]',
            providerResourceType: 'openstack_compute_instance_v2',
            type: 'ecs',
            id: OS_IDS.serverId,
            logicalKey: 'dmz',
          },
          'openstack',
        ),
      ).toBe(true);
      expect(
        validRangeResourceCreatedEvent(
          {
            address: 'module.range.openstack_networking_floatingip_v2.eips["eip-1"]',
            providerResourceType: 'openstack_networking_floatingip_v2',
            type: 'eip',
            id: OS_IDS.fipId,
          },
          'openstack',
        ),
      ).toBe(true);
      expect(
        validRangeResourceCreatedEvent(
          {
            address: 'module.range.tencentcloud_instance.hosts["dmz"]',
            providerResourceType: 'tencentcloud_instance',
            type: 'ecs',
            id: 'ins-123456',
          },
          'openstack',
        ),
      ).toBe(false);
      expect(buildOpenStackSingleBatchMemberTargets('inst-1', true)).toEqual([
        'module.single_batch.openstack_networking_port_v2.members["inst-1"]',
        'module.single_batch.openstack_compute_instance_v2.members["inst-1"]',
        'module.single_batch.openstack_networking_floatingip_v2.members["inst-1"]',
        'module.single_batch.openstack_networking_floatingip_associate_v2.members["inst-1"]',
      ]);
      expect(buildOpenStackSingleBatchMemberTargets('inst-2', false)).toEqual([
        'module.single_batch.openstack_networking_port_v2.members["inst-2"]',
        'module.single_batch.openstack_compute_instance_v2.members["inst-2"]',
      ]);

      const soon = new Date(Date.now() + 2 * 60_000);
      expect(hasSingleInstanceLaunchWindow('openstack', soon)).toBe(true);
      const rec = createHostCloudReleaseDeadline({
        provider: 'openstack',
        platformExpiresAt: soon.toISOString(),
        creationPhaseStartedAt: new Date().toISOString(),
        sourceProvisionJobId: 'job-1',
      });
      expect(rec).toMatchObject({ status: 'not_configured', reason: 'platform_managed_expiry' });
      expect(() => assertCloudReleaseDeadlineCanCreate(rec)).not.toThrow();
      expect(
        (
          await verifyCloudReleaseDeadlines({
            account: openStackAccount,
            hostIds: { dmz: OS_IDS.serverId },
            deadlines: { dmz: rec },
          })
        ).dmz,
      ).toMatchObject({
        status: 'not_configured',
        reason: 'platform_managed_expiry',
        instanceId: OS_IDS.serverId,
      });
    }));

  it('verifies OpenStack range state ownership, inventory match, and desiredResources families (P0-2)', () => {
    const secPortId = 'dd0e8400-e29b-41d4-a716-4466554400dd',
      routeId = `${OS_IDS.subnetId}-route-10.99.0.0/24-10.10.1.254`;
    const tags = {
      CloudProvider: 'openstack',
      CloudAccountUid: openStackAccount.accountUid,
      CloudAccountContextId: openStackAccount.cloudAccountContextId,
      RangeInstanceId: 'range-os-1',
      CreatedBy: 'cyber-range-platform',
    };
    const vars = {
      resource_name_prefix: 'cr-os-1',
      range_instance_id: 'range-os-1',
      region: 'RegionOne',
      zone_id: 'nova',
      external_network_id: OS_IDS.extNetId,
      external_network_name: 'public',
      non_snat_zone_mode: 'isolated_router',
      default_egress_allow_all: true,
      network_zones: [{ key: 'dmz', name: 'DMZ', cidr: '10.10.1.0/24', enable_snat: true }],
      hosts: [
        {
          key: 'dmz',
          name: 'DMZ',
          image_id: OS_IDS.imageId,
          flavor_id: 'flv-1',
          zone_key: 'dmz',
          private_ip: '10.10.1.10',
        },
      ],
      network_interfaces: [
        { key: 'dmz-0', host_key: 'dmz', device_index: 0, zone_key: 'dmz', private_ip: '10.10.1.10' },
        { key: 'dmz-1', host_key: 'dmz', device_index: 1, zone_key: 'dmz', private_ip: '10.10.1.11' },
      ],
      security_group_rules: [],
      snat_entries: [],
      eips: [{ key: 'eip-1', mode: 'direct', bind_host_key: 'dmz' }],
      dnat_entries: [],
      tags,
    };
    const nTags = [
      'CreatedBy=cyber-range-platform',
      'CloudProvider=openstack',
      'RangeInstanceId=range-os-1',
      `CloudAccountUid=${openStackAccount.accountUid}`,
    ];
    const inst = (type: string, suffix: string, attributes: Record<string, unknown>) => ({
      module: 'module.range',
      type,
      address: `module.range.${type}.${suffix}`,
      tainted: false,
      attributes,
    });
    const state = {
      lineage: 'lin-os',
      serial: 1,
      instances: [
        inst('openstack_networking_network_v2', 'zones["dmz"]', { id: OS_IDS.netId, tags: nTags }),
        inst('openstack_networking_subnet_v2', 'zones["dmz"]', { id: OS_IDS.subnetId, tags: nTags }),
        inst('openstack_networking_subnet_route_v2', 'zone_routes["dmz:000"]', {
          id: routeId,
          subnet_id: OS_IDS.subnetId,
        }),
        inst('openstack_networking_router_v2', 'external[0]', { id: OS_IDS.routerId, tags: nTags }),
        inst('openstack_networking_router_interface_v2', 'external_zones["dmz"]', {
          id: 'rif-1',
          router_id: OS_IDS.routerId,
          subnet_id: OS_IDS.subnetId,
        }),
        inst('openstack_networking_secgroup_v2', 'nics["dmz-0"]', { id: OS_IDS.sgId, tags: nTags }),
        inst('openstack_networking_secgroup_rule_v2', 'default_egress["dmz-0"]', {
          id: 'sgr-egress-1',
          security_group_id: OS_IDS.sgId,
          description: 'Default allow all IPv4 egress',
        }),
        inst('openstack_networking_port_v2', 'nics["dmz-0"]', { id: OS_IDS.portId, tags: nTags }),
        inst('openstack_networking_port_v2', 'nics["dmz-1"]', { id: secPortId, tags: nTags }),
        inst('openstack_compute_instance_v2', 'hosts["dmz"]', { id: OS_IDS.serverId, metadata: { ...tags } }),
        inst('openstack_networking_floatingip_v2', 'eips["eip-1"]', {
          id: OS_IDS.fipId,
          address: '203.0.113.10',
          tags: nTags,
        }),
        inst('openstack_networking_floatingip_associate_v2', 'direct["eip-1"]', {
          id: 'fipa-1',
          floating_ip: '203.0.113.10',
          port_id: OS_IDS.portId,
        }),
        inst('openstack_networking_portforwarding_v2', 'dnat["http"]', {
          id: OS_IDS.dnatId,
          floatingip_id: OS_IDS.fipId,
          internal_port_id: OS_IDS.portId,
          description: 'Range DNAT http',
        }),
      ],
    };

    expect(() => assertRangeStateOwnership(state, vars, openStackAccount, 'range-os-1')).not.toThrow();
    const badState = structuredClone(state);
    badState.instances[6].attributes.security_group_id = 'foreign-sg-id';
    expect(() => assertRangeStateOwnership(badState, vars, openStackAccount, 'range-os-1')).toThrow(
      'ownership does not match',
    );
    expect(() =>
      assertRangeStateMatchesInventory(
        state,
        {
          mode: 'opentofu',
          executionContext: execCtx,
          vpcId: OS_IDS.netId,
          subnetIds: { dmz: OS_IDS.subnetId },
          routeTableIds: { 'dmz:000': routeId },
          securityGroupIds: { 'dmz-0': OS_IDS.sgId },
          secondaryNetworkInterfaceIds: { 'dmz-1': secPortId },
          hostIds: { dmz: OS_IDS.serverId },
          natGatewayIds: { external: OS_IDS.routerId },
          eipAllocationIds: { 'eip-1': OS_IDS.fipId },
          dnatEntryIds: { http: OS_IDS.dnatId },
        },
        openStackAccount,
      ),
    ).not.toThrow();

    const desired = desiredResources(vars, 'openstack');
    for (const addr of [
      'module.range.openstack_compute_instance_v2.hosts["dmz"]',
      'module.range.openstack_networking_router_v2.external[0]',
      'module.range.openstack_networking_floatingip_associate_v2.direct["eip-1"]',
    ])
      expect(desired.has(addr)).toBe(true);

    const chp = desiredResources(
      {
        network_zones: [{ key: 'dmz' }],
        hosts: [],
        network_interfaces: [],
        snat_entries: [],
        dnat_entries: [],
        security_group_rules: [],
        reserved_ports: [{ key: 'rp-web', zone_key: 'dmz' }],
        container_host_ports: [
          {
            key: 'chp-dmz-0',
            zone_key: 'dmz',
            security_group_rules: [{ key: 'allow-http', direction: 'ingress' }],
          },
          {
            key: 'chp-dmz-1',
            zone_key: 'dmz',
            security_group_rules: [{ key: 'allow-out', direction: 'egress' }],
          },
        ],
        eips: [{ key: 'eip-c', mode: '', bind_reserved_port_key: 'rp-web' }],
      },
      'openstack',
    );
    for (const addr of [
      'module.range.openstack_networking_secgroup_v2.container_host_ports["chp-dmz-0"]',
      'module.range.openstack_networking_port_v2.container_host_ports["chp-dmz-0"]',
      'module.range.openstack_networking_secgroup_rule_v2.container_host_ports["chp-dmz-0:000:allow-http"]',
      'module.range.openstack_networking_secgroup_rule_v2.container_host_default_egress["chp-dmz-0"]',
      'module.range.openstack_networking_secgroup_rule_v2.container_host_ports["chp-dmz-1:000:allow-out"]',
      'module.range.openstack_networking_floatingip_associate_v2.direct["eip-c"]',
    ])
      expect(chp.has(addr)).toBe(true);
    expect(
      chp.has(
        'module.range.openstack_networking_secgroup_rule_v2.container_host_default_egress["chp-dmz-1"]',
      ),
    ).toBe(false);
  });

  it('executes full OpenTofuRangeProvisioner create() for OpenStack, maps outputs/hostDetails, and cleans up OS_CACERT', () =>
    withTmpDir('os-provisioner-ws-', async (tmpWorkspaces) => {
      let observedCaCertPath: string | undefined;
      jest
        .spyOn(OpenStackClient.prototype, 'listFlavors')
        .mockResolvedValue([makeFlavor({ id: 'flv-med', name: 'm1.medium', disk: 50 })]);
      jest
        .spyOn(OpenStackClient.prototype, 'getComputeLimits')
        .mockResolvedValue({
          maxTotalInstances: 10,
          totalInstancesUsed: 1,
          maxTotalCores: 20,
          totalCoresUsed: 2,
          maxTotalRAMSize: 40960,
          totalRAMUsed: 4096,
        } as OpenStackComputeLimits);
      jest
        .spyOn(OpenStackClient.prototype, 'getImage')
        .mockResolvedValue(makeGlanceImage({ name: 'ubuntu-24.04' }));
      jest.spyOn(OpenStackClient.prototype, 'hasExtension').mockResolvedValue(true);
      jest.spyOn(OpenStackClient.prototype, 'hasService').mockResolvedValue(true);
      jest
        .spyOn(OpenStackClient.prototype, 'getNetworkQuotaDetails')
        .mockResolvedValue({
          router: { limit: 10, used: 0, reserved: 0 },
          network: { limit: 10, used: 0, reserved: 0 },
          subnet: { limit: 10, used: 0, reserved: 0 },
          port: { limit: 50, used: 0, reserved: 0 },
          floatingip: { limit: 10, used: 0, reserved: 0 },
          securityGroup: { limit: 20, used: 0, reserved: 0 },
          securityGroupRule: { limit: 200, used: 0, reserved: 0 },
        } as OpenStackNetworkQuotaDetails);

      const planned = [
        {
          address: 'module.range.openstack_networking_network_v2.zones["dmz"]',
          mode: 'managed',
          type: 'openstack_networking_network_v2',
        },
        {
          address: 'module.range.openstack_networking_router_v2.external[0]',
          mode: 'managed',
          type: 'openstack_networking_router_v2',
        },
        {
          address: 'module.range.openstack_compute_instance_v2.hosts["dmz"]',
          mode: 'managed',
          type: 'openstack_compute_instance_v2',
        },
      ];
      const runner = {
        init: jest.fn(async ({ env }) => {
          observedCaCertPath = env?.OS_CACERT;
          expect(env?.OS_AUTH_TYPE).toBe('v3applicationcredential');
          expect(env?.ALICLOUD_ACCESS_KEY).toBeUndefined();
          return { exitCode: 0, stdout: 'init ok', stderr: '' };
        }),
        validate: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
        plan: jest.fn(async () => ({ exitCode: 0, stdout: 'plan ok', stderr: '' })),
        showPlan: jest.fn(async () => ({
          format_version: '1.2',
          terraform_version: '1.13.1',
          errored: false,
          planned_values: {
            root_module: { resources: [], child_modules: [{ address: 'module.range', resources: planned }] },
          },
          resource_changes: planned.map((r) => ({ ...r, change: { actions: ['create'] } })),
        })),
        apply: jest.fn(async ({ workspaceDir }) => {
          const baseTags = [
            'CreatedBy=cyber-range-platform',
            'CloudProvider=openstack',
            'RangeInstanceId=range-os-e2e',
          ];
          await fs.writeFile(
            path.join(workspaceDir, 'terraform.tfstate'),
            JSON.stringify({
              version: 4,
              lineage: 'os-lin-1',
              serial: 1,
              resources: [
                {
                  module: 'module.range',
                  mode: 'managed',
                  type: 'openstack_networking_network_v2',
                  name: 'zones',
                  instances: [{ index_key: 'dmz', attributes: { id: OS_IDS.netId, tags: baseTags } }],
                },
                {
                  module: 'module.range',
                  mode: 'managed',
                  type: 'openstack_networking_router_v2',
                  name: 'external',
                  instances: [{ index_key: 0, attributes: { id: OS_IDS.routerId, tags: baseTags } }],
                },
                {
                  module: 'module.range',
                  mode: 'managed',
                  type: 'openstack_compute_instance_v2',
                  name: 'hosts',
                  instances: [
                    {
                      index_key: 'dmz',
                      attributes: {
                        id: OS_IDS.serverId,
                        metadata: {
                          CloudProvider: 'openstack',
                          RangeInstanceId: 'range-os-e2e',
                          CloudAccountContextId: openStackAccount.cloudAccountContextId,
                          CloudAccountUid: openStackAccount.accountUid,
                          CreatedBy: 'cyber-range-platform',
                        },
                      },
                    },
                  ],
                },
              ],
            }),
            'utf8',
          );
          return { exitCode: 0, stdout: 'apply ok', stderr: '' };
        }),
        output: jest.fn(async () => ({
          public_entry: {
            value: {
              host_role: 'dmz',
              public_ip: '203.0.113.10',
              private_ip: '10.30.1.10',
              ssh: 'ssh root@203.0.113.10',
              dnat_endpoints: [
                {
                  key: 'http',
                  external_ip: '203.0.113.10',
                  external_port: 8080,
                  internal_port: 80,
                  protocol: 'tcp',
                },
              ],
            },
          },
          hosts: {
            value: {
              dmz: {
                instance_id: OS_IDS.serverId,
                name: 'DMZ Host',
                primary_private_ip: '10.30.1.10',
                private_ips: ['10.30.1.10'],
                public_ip: '203.0.113.10',
                floating_ip_id: OS_IDS.fipId,
                dnat_endpoints: [
                  {
                    key: 'http',
                    port_forwarding_id: OS_IDS.dnatId,
                    floating_ip_id: OS_IDS.fipId,
                    external_ip: '203.0.113.10',
                    external_port: 8080,
                    internal_port_id: OS_IDS.portId,
                    internal_ip_address: '10.30.1.10',
                    internal_port: 80,
                    protocol: 'tcp',
                  },
                ],
              },
            },
          },
          resource_summary: {
            value: {
              vpc_id: OS_IDS.netId,
              subnet_ids: { dmz: OS_IDS.subnetId },
              external_router_id: OS_IDS.routerId,
              security_group_ids: { 'dmz-0': OS_IDS.sgId },
              port_ids: { 'dmz-0': OS_IDS.portId },
              host_ids: { dmz: OS_IDS.serverId },
              floating_ip_ids: { 'eip-1': OS_IDS.fipId },
              eip_allocation_ids: { 'eip-1': OS_IDS.fipId },
              dnat_entry_ids: { http: OS_IDS.dnatId },
              selected_zone_id: 'nova',
              resolved_image_ids: { dmz: OS_IDS.imageId },
            },
          },
        })),
        destroy: jest.fn(async () => ({ exitCode: 0, stdout: 'destroy ok', stderr: '' })),
      };

      const result = await new OpenTofuRangeProvisioner({
        runner: runner as any,
        projectRootDir: REPO_ROOT,
        workspacesRootDir: tmpWorkspaces,
        env: { PATH: process.env.PATH },
      }).create({
        rangeInstanceId: 'range-os-e2e',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        templateModulePath: 'infra/opentofu/modules/openstack-enterprise-range',
        allocatedCidr: '10.30.0.0/16',
        runtimeConfig: openStackAccount,
        runtimeCredentials: { dmz: { username: 'root', password: 'LabPassword#2026' } },
        billingTags: { PlatformCreateJobId: 'job-e2e-1', PlatformScope: 'user', PlatformUserId: 'u1' },
        topologySpec: {
          vpcCidr: '10.30.0.0/16',
          dmzCidr: '10.30.1.0/24',
          officeCidr: '10.30.2.0/24',
          serverCidr: '10.30.3.0/24',
          publicEntry: { hostKey: 'dmz' },
          networkZones: [
            { key: 'dmz', name: 'DMZ', cidr: '10.30.1.0/24', purpose: 'dmz', isPublicEntry: true },
          ],
          hosts: [
            {
              key: 'dmz',
              name: 'DMZ Host',
              hostName: 'dmz',
              zoneKey: 'dmz',
              privateIp: '10.30.1.10',
              role: 'entry',
              exposePublic: true,
            },
          ],
        } as any,
        compiledSpec: {
          schemaVersion: '1.0',
          resources: [
            {
              id: 'dmz-net',
              type: 'switch',
              config: { label: 'DMZ', zoneKey: 'dmz', cidr: '10.30.1.0/24', purpose: 'dmz' },
            },
            {
              id: 'dmz',
              type: 'host',
              config: {
                label: 'DMZ Host',
                zoneKey: 'dmz',
                privateIp: '10.30.1.10',
                exposePublic: true,
                cpu: 2,
                memory: 4,
                imageId: OS_IDS.imageId,
              },
            },
          ],
        } as any,
      });
      expect(result.accessEntry).toMatchObject({
        hostRole: 'dmz',
        publicIp: '203.0.113.10',
        privateIp: '10.30.1.10',
        ssh: 'ssh root@203.0.113.10',
      });
      expect(result.accessEntry.dnatEndpoints).toHaveLength(1);
      expect(result.resourceSummary).toMatchObject({
        mode: 'opentofu',
        vpcId: OS_IDS.netId,
        networkIds: { dmz: OS_IDS.netId },
        hostIds: { dmz: OS_IDS.serverId },
        natGatewayIds: { external: OS_IDS.routerId },
        eipAllocationIds: { 'eip-1': OS_IDS.fipId },
        floatingIpIds: { 'eip-1': OS_IDS.fipId },
        dnatEntryIds: { http: OS_IDS.dnatId },
      });
      expect(result.resourceSummary.hostDetails?.dmz).toMatchObject({
        instanceId: OS_IDS.serverId,
        privateIp: '10.30.1.10',
        publicIp: '203.0.113.10',
        floatingIpId: OS_IDS.fipId,
      });
      expect(observedCaCertPath).toBeTruthy();
      await expect(fs.stat(observedCaCertPath!)).rejects.toThrow();
    }));

  it('handles ephemeral disks, openstack module/DNAT preflight, single routing, Glance min_disk, residuals & single-subnet learner eligibility', async () => {
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);
    const worker = new ProvisioningWorkerService(
      {} as any,
      {} as any,
      { mode: 'opentofu' } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    expect(
      await (worker as any).readOpenStackAttachedDiskInventory(openStackAccount, OS_IDS.serverId),
    ).toEqual({ complete: true, systemDiskIds: [], dataDiskIds: [], unverifiedDisks: [], proofs: {} });

    const createRangeTemplate = jest.fn(async (input) => ({ id: 'tpl-1', revision: 1, ...input }));
    const templatesService = new RangeTemplatesService(
      {
        platformUser: { findMany: jest.fn().mockResolvedValue([]) },
        rangeTemplate: { findUnique: jest.fn() },
      } as any,
      { getAccountContext: jest.fn(), getExecutionAccountContext: jest.fn() } as any,
      { createRangeTemplate } as any,
    );
    jest
      .spyOn(templatesService as any, 'normalizeTopologyMetadata')
      .mockResolvedValue({
        topologyGraph: {},
        topologySpec: {},
        scenarioTemplateSpec: {},
        compiledProvisionSpec: {},
        compiledSpec: {},
      });
    jest.spyOn(templatesService as any, 'validateTopologyPayload').mockResolvedValue(undefined);
    await runInCloudWorkspace(osScope, () =>
      templatesService.create(
        { name: 'OS Lab', description: 'test' } as any,
        { id: 'admin-1', role: 'admin' } as any,
      ),
    );
    expect(createRangeTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudProvider: 'openstack',
        modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
      }),
    );

    jest.spyOn(OpenStackClient.prototype, 'hasExtension').mockResolvedValue(false);
    const rangeInstancesService = new RangeInstancesService(
      {
        rangeTemplate: {
          findUnique: jest
            .fn()
            .mockResolvedValue({
              id: 'tpl-os',
              name: 'OS Lab',
              slug: 'os-lab',
              cloudProvider: 'openstack',
              revision: 1,
            }),
        },
      } as any,
      {
        resolveTemplateConsumptionVersion: jest
          .fn()
          .mockResolvedValue({
            id: 'ver-1',
            version: 'v1',
            modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
            compiledProvisionSpec: {
              dnatEntries: [{ key: 'd1', externalPort: 80, internalPort: 80, protocol: 'tcp' }],
            },
            scenarioTemplateSpec: { topology: { defaultRegion: 'RegionOne' } },
          }),
        assertTemplateEcsImageSelections: jest.fn().mockResolvedValue('RegionOne'),
      } as any,
      {
        getExecutionAccountContext: jest
          .fn()
          .mockResolvedValue({ ...openStackAccount, accountUidResolved: true }),
      } as any,
      {} as any,
      {} as any,
    );
    await runInCloudWorkspace(osScope, async () =>
      expect(
        rangeInstancesService.launch(
          {
            templateId: 'tpl-os',
            name: 'OS Instance',
            expiresAt: new Date(Date.now() + 3 * 60_000).toISOString(),
          },
          { id: 'admin-1', role: 'admin' } as any,
        ),
      ).rejects.toThrow(ConflictException),
    );

    const batchExec = new SingleInstanceBatchExecutionService(
      {
        rangeInstance: {
          findUnique: jest
            .fn()
            .mockResolvedValue({
              id: 'single-os-1',
              cloudProvider: 'openstack',
              ownerUserId: 'u1',
              singleInstanceBatchId: 'batch-1',
              singleInstanceConfig: { executionBackend: 'opentofu', ...execCtx },
            }),
        },
      } as any,
      {
        getAccountContextById: jest.fn().mockResolvedValue({ ...openStackAccount, accountUidResolved: true }),
      } as any,
    );
    const srv = makeNovaServer({
      name: 'os-single-01',
      addresses: {
        shared: [
          { addr: '10.0.1.15', version: 4, type: 'fixed' },
          { addr: '203.0.113.55', version: 4, type: 'floating' },
        ],
      },
      metadata: { RangeInstanceId: 'single-os-1', PlatformUserId: 'u1' },
    });
    jest.spyOn(OpenStackClient.prototype, 'listServers').mockResolvedValue([srv]);
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue(srv);
    expect((await batchExec.findCloudInstanceIdsByRangeInstanceId('single-os-1')).instanceIds).toEqual([
      OS_IDS.serverId,
    ]);
    expect(
      (
        await batchExec.readOpenTofuInstances({ ...openStackAccount, accountUidResolved: true } as any, [
          OS_IDS.serverId,
        ])
      )[0],
    ).toMatchObject({
      instanceId: OS_IDS.serverId,
      status: 'Running',
      privateIp: '10.0.1.15',
      publicIp: '203.0.113.55',
    });

    jest
      .spyOn(OpenStackClient.prototype, 'getImage')
      .mockResolvedValue(makeGlanceImage({ name: 'large-os', minDisk: 80 }));
    const singleService = new SingleInstancesService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(
      (singleService as any).resolveOpenStackSystemDiskSize(40, OS_IDS.imageId, openStackAccount),
    ).rejects.toThrow('至少需要 80 GiB');
    expect(
      await (singleService as any).resolveOpenStackSystemDiskSize(
        undefined,
        OS_IDS.imageId,
        openStackAccount,
      ),
    ).toBe(80);

    // Residual detection via Nova/Cinder metadata, Neutron tags & description fallback
    for (const [m, v] of [
      ['getServer', null],
      ['getVolume', null],
      [
        'listServers',
        [
          makeNovaServer({
            name: 'stray-vm',
            addresses: {},
            metadata: { RangeInstanceId: 'range-residual-1' },
          }),
        ],
      ],
      [
        'listVolumes',
        [
          {
            id: OS_IDS.volumeId,
            name: 'stray-vol',
            status: 'available',
            size: 40,
            attachments: [],
            metadata: { RangeInstanceId: 'range-residual-1' },
          },
        ],
      ],
      [
        'listFloatingIps',
        [
          {
            id: OS_IDS.fipId,
            floatingIpAddress: '203.0.113.88',
            floatingNetworkId: OS_IDS.extNetId,
            tags: ['RangeInstanceId=range-residual-1'],
          },
        ],
      ],
      [
        'listRouters',
        [
          {
            id: OS_IDS.routerId,
            name: 'stray-router',
            description: 'Range external router (RangeInstanceId=range-residual-1)',
            tags: [],
          },
        ],
      ],
      ['listSubnets', []],
      ['listSecurityGroups', []],
      [
        'listNetworks',
        [
          {
            id: OS_IDS.netId,
            name: 'stray-net',
            description: 'Cyber range zone (range-residual-1)',
            subnets: [],
            tags: [],
          },
        ],
      ],
      ['listPorts', []],
    ] as const)
      jest.spyOn(OpenStackClient.prototype, m).mockResolvedValue(v as never);
    const resWorker = new ProvisioningWorkerService(
      {} as any,
      { mode: 'opentofu' } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    expect(
      await (resWorker as any).findResidualCloudResources(
        { mode: 'opentofu', hostIds: {} },
        openStackAccount,
        'range-residual-1',
      ),
    ).toEqual(
      expect.arrayContaining([
        `ecs:${OS_IDS.serverId}`,
        `disk:${OS_IDS.volumeId}`,
        `eip:${OS_IDS.fipId}`,
        `router:${OS_IDS.routerId}`,
        `vpc:${OS_IDS.netId}`,
      ]),
    );
    for (const m of ['listServers', 'listVolumes', 'listFloatingIps', 'listRouters', 'listNetworks'] as const)
      jest.spyOn(OpenStackClient.prototype, m).mockResolvedValue([]);
    expect(
      await (resWorker as any).findResidualCloudResources(
        { mode: 'opentofu', hostIds: { dmz: OS_IDS.serverId } },
        openStackAccount,
        'range-residual-1',
      ),
    ).toEqual([]);

    // Single-subnet learnerEnvironmentState eligibility
    jest.spyOn(teachingImageSource, 'frozenTeachingImage').mockImplementation((v) => (v as any) ?? null);
    jest.spyOn(teachingImageSource, 'requirePublishedTaskImageSources').mockResolvedValue(undefined);
    const makeTx = () =>
      ({
        $queryRaw: jest.fn().mockResolvedValue([{ used: 0, occupied: false }]),
        singleInstanceNetworkProfile: {
          findFirst: jest
            .fn()
            .mockResolvedValue({
              status: 'ready',
              cloudAccountContextId: 'ctx-1',
              vpcId: OS_IDS.netId,
              securityGroupId: OS_IDS.sgId,
              vswitchIds: [OS_IDS.subnetId],
              vswitchCidrs: ['10.200.1.0/24'],
              cleanupRunId: null,
              cleanupOwnerUserIds: null,
            }),
        },
      }) as any;
    const makeElig = (provider: 'openstack' | 'alibaba_cloud') =>
      ({
        taskId: 'task-1',
        userId: 'learner-1',
        workspaceId: 'ws-1',
        environmentLimit: 2,
        deadline: new Date(Date.now() + 3600_000),
        target: { attemptId: 'att-1', paperItemId: 'item-1' },
        question: {
          ports: [22, 80],
          imageSource: {
            assetId: 'img-asset-1',
            name: 'Ubuntu 24.04',
            sourceSnapshotId: 'snap-1',
            cloudWorkspaceId: 'ws-1',
            provider,
            cloudAccountContextId: 'ctx-1',
            cloudAccountUid: 'uid-1',
            regionId: 'RegionOne',
            zoneId: 'nova',
            imageId: OS_IDS.imageId,
            sourceScope: 'private',
          },
        },
      }) as any;
    expect((await learnerEnvironmentState(makeTx(), makeElig('openstack'))).environment).toMatchObject({
      source: 'ready',
      canLaunch: true,
    });
    expect((await learnerEnvironmentState(makeTx(), makeElig('alibaba_cloud'))).environment.canLaunch).toBe(
      false,
    );
  });

  it('validates OpenStack UUIDv4 evidence, degrades without Neutron tags, caps concurrency, fails closed without providerConfig & cleans partial Port/FIP', async () => {
    const volId = 'cc0e8400-e29b-41d4-a716-4466554400cc';
    expect([
      isValidCloudDiskId(volId, 'openstack'),
      isValidCloudDiskId('not-a-uuid', 'openstack'),
      isValidCloudDiskId('d-abc123', 'alibaba_cloud'),
    ]).toEqual([true, false, true]);

    const t0 = new Date('2026-01-01T00:00:00.000Z'),
      t1 = new Date('2026-01-01T00:01:00.000Z');
    const osInst = {
      id: 'single-os-uuid',
      instanceMode: 'single',
      cloudProvider: 'openstack',
      cloudWorkspaceId: 'ws-os-1',
      ownerUserId: 'u1',
      singleInstanceBatchId: 'batch-os-1',
      singleInstanceConfig: {
        executionBackend: 'opentofu',
        opentofuCreateJobId: 'job-create-1',
        ...execCtx,
        imageId: OS_IDS.imageId,
        systemDiskSize: 40,
        hostKey: 'single-01',
      },
      resourceSummary: {
        mode: 'opentofu',
        executionContext: execCtx,
        hostIds: { 'single-01': OS_IDS.serverId },
        systemDiskIds: { 'single-01': volId },
        eipAllocationIds: { 'single-01': OS_IDS.fipId },
      },
    } as any;
    const createJob = {
      id: 'job-create-1',
      rangeInstanceId: osInst.id,
      cloudWorkspaceId: 'ws-os-1',
      jobType: 'create',
      status: 'failed',
      retryCount: 0,
      createdAt: t0,
      startedAt: t0,
      finishedAt: t1,
    } as any;
    expect([
      ...(await readProvenSingleInstanceIds(
        {
          provisionJob: { findUnique: jest.fn().mockResolvedValue(createJob) },
          billingLedgerResource: { findMany: jest.fn().mockResolvedValue([]) },
          provisionJobStepLog: { findMany: jest.fn().mockResolvedValue([]) },
        } as any,
        osInst,
      )),
    ]).toEqual([OS_IDS.serverId]);

    const rejStep = {
      id: 'step-rej-1',
      jobId: createJob.id,
      cloudWorkspaceId: 'ws-os-1',
      stepName: 'single_instance_create_rejection',
      status: 'succeeded',
      startedAt: t0,
      finishedAt: t1,
      createdAt: t0,
      message: JSON.stringify({
        version: 1,
        sourceProvisionJobId: createJob.id,
        rangeInstanceId: osInst.id,
        reason: 'InvalidSystemDiskSize.LessThanImageSize',
        executionContext: execCtx,
        imageId: OS_IDS.imageId,
        requestedSystemDiskSize: 40,
        minimumSystemDiskSize: 80,
        requestId: 'req-os-001',
      }),
    } as any;
    expect(readSingleInstanceCreationRejection(osInst, createJob, rejStep, [createJob])).toMatchObject({
      reasonCode: 'InvalidSystemDiskSize.LessThanImageSize',
      imageId: OS_IDS.imageId,
    });

    for (const [m, v] of [
      ['getServer', null],
      ['getVolume', null],
      ['listFloatingIps', []],
      ['listRouters', []],
    ] as const)
      jest.spyOn(OpenStackClient.prototype, m).mockResolvedValue(v as never);
    const recorded = await readOpenStackSingleRecordedResourceStatus(
      osInst,
      { ...openStackAccount, accountUidResolved: true } as any,
      { billingLedgerResource: { findMany: jest.fn().mockResolvedValue([]) } } as any,
    );
    expect(recorded).toMatchObject({ provider: 'openstack', allKnownAbsent: true });
    expect(recorded.resources.map((r) => `${r.cloudResourceType}:${r.cloudResourceId}`)).toEqual(
      expect.arrayContaining([`ecs:${OS_IDS.serverId}`, `disk:${volId}`, `eip:${OS_IDS.fipId}`]),
    );

    const destroyJob = {
      id: 'job-ev-1',
      rangeInstanceId: 'range-os-ev',
      cloudWorkspaceId: 'ws-os-1',
      jobType: 'destroy',
      status: 'succeeded',
      retryCount: 0,
      createdAt: t0,
      startedAt: t0,
      finishedAt: t1,
    } as any;
    const ev = buildProvisionJobEvidence(
      destroyJob,
      [
        {
          id: 'step-dest-1',
          jobId: 'job-ev-1',
          cloudWorkspaceId: 'ws-os-1',
          stepName: 'tofu_destroy',
          status: 'succeeded',
          startedAt: t0,
          finishedAt: t1,
          createdAt: t0,
          message: 'destroyed',
          stdoutExcerpt: [
            `module.range.openstack_compute_instance_v2.hosts["dmz"]: Destroying... [id=${OS_IDS.serverId}]`,
            'module.range.openstack_compute_instance_v2.hosts["dmz"]: Destruction complete after 4s',
            'Destroy complete! Resources: 1 destroyed.',
          ].join('\n'),
          stderrExcerpt: null,
        } as any,
      ],
      [destroyJob],
      [
        {
          rangeInstanceId: 'range-os-ev',
          cloudWorkspaceId: 'ws-os-1',
          cloudResourceId: OS_IDS.serverId,
          sourceProvisionJobId: 'job-ev-1',
        } as any,
      ],
      {
        id: 'range-os-ev',
        cloudProvider: 'openstack',
        cloudWorkspaceId: 'ws-os-1',
        instanceMode: 'range',
      } as any,
    );
    expect(ev.destroyCommands[0]).toMatchObject({
      completedAddresses: expect.arrayContaining(['module.range.openstack_compute_instance_v2.hosts["dmz"]']),
      completedResourceIds: expect.arrayContaining([OS_IDS.serverId]),
      commandReportedComplete: true,
    });

    await withTmpDir('os-notags-ws-', async (tmpWorkspaces) => {
      const rangeDir = path.join(tmpWorkspaces, 'range-os-notags');
      await fs.mkdir(rangeDir, { recursive: true });
      await fs.writeFile(
        path.join(rangeDir, 'openstack-range-identity.json'),
        JSON.stringify({ ...execCtx, rangeInstanceId: 'range-os-notags' }),
      );
      const writeState = (desc: string, serial: number) =>
        fs.writeFile(
          path.join(rangeDir, 'terraform.tfstate'),
          JSON.stringify({
            version: 4,
            lineage: 'lin-nt',
            serial,
            resources: [
              {
                module: 'module.range',
                mode: 'managed',
                type: 'openstack_networking_network_v2',
                name: 'zones',
                instances: [
                  { index_key: 'dmz', attributes: { id: OS_IDS.netId, description: desc, tags: [] } },
                ],
              },
            ],
          }),
        );
      await writeState('Cyber range network zone dmz (RangeInstanceId=range-os-notags)', 1);
      const provisioner = new OpenTofuRangeProvisioner({
        projectRootDir: REPO_ROOT,
        workspacesRootDir: tmpWorkspaces,
      });
      const req = {
        rangeInstanceId: 'range-os-notags',
        templateModulePath: 'infra/opentofu/modules/openstack-enterprise-range',
        allocatedCidr: '10.30.0.0/16',
        runtimeConfig: openStackAccount,
      };
      expect((await provisioner.inspectResources(req))?.vpcId).toBe(OS_IDS.netId);
      await writeState('Foreign range (RangeInstanceId=other-range)', 2);
      await expect(provisioner.inspectResources(req)).rejects.toThrow('ownership cannot be verified');
    });

    const prevLimit = process.env.OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS;
    process.env.OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS = '2';
    try {
      const worker = new ProvisioningWorkerService(
        {} as any,
        { mode: 'opentofu' } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );
      const scopeA = { cloudProvider: 'openstack' as const, cloudWorkspaceId: 'ws-a' };
      expect([
        (worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA),
        (worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA),
        (worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA),
        (worker as any).tryAcquireOpenStackWorkspaceSlot({
          cloudProvider: 'openstack',
          cloudWorkspaceId: 'ws-b',
        }),
        (worker as any).tryAcquireOpenStackWorkspaceSlot({
          cloudProvider: 'alibaba_cloud',
          cloudWorkspaceId: 'ws-a',
        }),
      ]).toEqual([true, true, false, true, true]);
      (worker as any).releaseOpenStackWorkspaceSlot(scopeA);
      expect((worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA)).toBe(true);

      const noCfg = { ...openStackAccount, providerConfig: null } as any;
      const netService = new SingleInstanceNetworkService({} as any, {} as any, {} as any, {} as any);
      const batchExec = new SingleInstanceBatchExecutionService(
        { rangeInstance: { findUnique: jest.fn().mockResolvedValue(null) } } as any,
        {} as any,
      );
      for (const call of [
        () =>
          (worker as any).findResidualCloudResources(
            { mode: 'opentofu', vpcId: OS_IDS.netId },
            noCfg,
            'range-1',
          ),
        () =>
          (netService as any).verifyNetworkAbsent(
            {
              vpcId: OS_IDS.netId,
              vswitchIds: [OS_IDS.subnetId],
              securityGroupId: OS_IDS.sgId,
              workspaceKey: 'ws-net-1',
            },
            noCfg,
          ),
        () => batchExec.assertInstanceDisksAbsent({ id: 'i1', resourceSummary: {} } as any, noCfg),
        () => batchExec.assertNetworkUnused({ vpcId: OS_IDS.netId } as any, noCfg),
      ]) {
        await expect(call()).rejects.toThrow('providerConfig');
      }

      const netZone2 = 'ee0e8400-e29b-41d4-a716-4466554400ee';
      jest
        .spyOn(OpenStackClient.prototype, 'listNetworks')
        .mockResolvedValue([{ id: netZone2, name: 'zone-2-net', subnets: [], tags: [] }]);
      jest
        .spyOn(OpenStackClient.prototype, 'listPorts')
        .mockResolvedValue([
          {
            id: OS_IDS.portId,
            name: 'dmz-0-port',
            networkId: OS_IDS.netId,
            fixedIps: [],
            securityGroups: [],
          },
        ]);
      expect(
        await (worker as any).findResidualCloudResources(
          {
            mode: 'opentofu',
            vpcId: OS_IDS.netId,
            networkIds: { dmz: OS_IDS.netId, internal: netZone2 },
            portIds: { 'dmz-0': OS_IDS.portId },
          } as any,
          openStackAccount,
        ),
      ).toEqual(expect.arrayContaining([`vpc:${netZone2}`, `port:${OS_IDS.portId}`]));

      for (const m of ['listNetworks', 'listSubnets', 'listSecurityGroups'] as const)
        jest.spyOn(OpenStackClient.prototype, m).mockResolvedValue([]);
      jest
        .spyOn(OpenStackClient.prototype, 'listRouters')
        .mockResolvedValue([
          {
            id: OS_IDS.routerId,
            name: 'single-router',
            description: 'Platform-managed single-instance router (ws-net-1)',
            tags: [],
          },
        ]);
      await expect(
        (netService as any).verifyNetworkAbsent(
          {
            vpcId: OS_IDS.netId,
            vswitchIds: [OS_IDS.subnetId],
            securityGroupId: OS_IDS.sgId,
            workspaceKey: 'ws-net-1',
          },
          openStackAccount,
        ),
      ).rejects.toThrow('deletion is not confirmed');
    } finally {
      if (prevLimit === undefined) delete process.env.OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS;
      else process.env.OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS = prevLimit;
    }

    await withTmpDir('os-partial-batch-', async (tmpBatchRoot) => {
      await fs.writeFile(
        path.join(tmpBatchRoot, 'terraform.tfstate'),
        JSON.stringify({
          version: 4,
          lineage: 'partial-lin',
          serial: 1,
          resources: [
            {
              module: 'module.single_batch',
              mode: 'managed',
              type: 'openstack_networking_port_v2',
              name: 'members',
              instances: [
                { index_key: 'inst-orphan', attributes: { id: OS_IDS.portId, all_fixed_ips: ['10.0.1.9'] } },
              ],
            },
            {
              module: 'module.single_batch',
              mode: 'managed',
              type: 'openstack_networking_floatingip_v2',
              name: 'members',
              instances: [
                { index_key: 'inst-orphan', attributes: { id: OS_IDS.fipId, address: '203.0.113.99' } },
              ],
            },
          ],
        }),
      );
      const execService = new SingleInstanceOpenTofuExecutionService({} as any, {} as any, {} as any, {
        projectRootDir: REPO_ROOT,
        workspacesRootDir: tmpBatchRoot,
        runner: {} as any,
      });
      const ctx: any = {
        lease: { batchId: 'b1' },
        workspace: tmpBatchRoot,
        manifest: {
          identity: {
            provider: 'openstack',
            accountUid: openStackAccount.accountUid,
            contextId: openStackAccount.cloudAccountContextId,
            ownerId: 'u1',
          },
          members: {},
        },
        knownIds: new Map(),
      };
      expect((await (execService as any).readState(ctx)).size).toBe(0);
      expect([
        ctx.partialStateMemberIds.has('inst-orphan'),
        ctx.partialFloatingIpMemberIds.has('inst-orphan'),
      ]).toEqual([true, true]);
    });

    jest
      .spyOn(OpenStackClient.prototype, 'getImage')
      .mockResolvedValue(makeGlanceImage({ name: 'ubuntu-min60', minDisk: 60 }));
    const singleService = new SingleInstancesService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(singleService as any, 'privateLaunchTarget')
      .mockResolvedValue({
        image: {
          id: 'asset-1',
          provider: 'openstack',
          imageId: OS_IDS.imageId,
          displayName: 'Ubuntu',
          regionId: 'RegionOne',
        },
        account: openStackAccount,
      });
    expect(
      (
        await singleService.prepareLaunchConfirmation(
          {
            platformImageAssetId: 'asset-1',
            name: 'os-vm',
            cpu: 2,
            memory: 4,
            quantity: 1,
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          },
          'u1',
        )
      ).summary.systemDiskSize,
    ).toBe(60);
    expect(() => (singleService as any).assertProvidedOpenStackPassword('123')).toThrow('6-128');
    expect(() => (singleService as any).assertProvidedOpenStackPassword('GoodPass\nInjected')).toThrow(
      '换行',
    );
    expect(() => (singleService as any).assertProvidedOpenStackPassword('GoodPass#2026')).not.toThrow();
  });
});
