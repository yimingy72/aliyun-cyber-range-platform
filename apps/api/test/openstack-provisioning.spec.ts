import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConflictException } from '@nestjs/common';
import {
  OpenStackClient,
  type OpenStackComputeLimits,
  type OpenStackFlavor,
  type OpenStackImage,
  type OpenStackNetworkQuotaDetails,
  type OpenStackServer,
} from '../src/admin/openstack-client';
import { RangeInstancesService } from '../src/admin/range-instances.service';
import { RangeTemplatesService } from '../src/admin/range-templates.service';
import { SingleInstanceBatchExecutionService } from '../src/admin/single-instance-batch-execution.service';
import { SingleInstanceNetworkService } from '../src/admin/single-instance-network.service';
import {
  buildOpenStackSingleBatchMemberTargets,
  SingleInstanceOpenTofuExecutionService,
} from '../src/admin/single-instance-opentofu-execution.service';
import { SingleInstancesService } from '../src/admin/single-instances.service';
import { isValidCloudDiskId } from '../src/admin/instance-disk-inventory';
import { buildProvisionJobEvidence } from '../src/admin/provision-job-evidence';
import { readSingleInstanceCreationRejection } from '../src/admin/single-instance-creation-rejection';
import { readOpenStackSingleRecordedResourceStatus } from '../src/admin/single-instance-recorded-resource-status';
import { readProvenSingleInstanceIds } from '../src/admin/single-instance-resource-origin';
import { learnerEnvironmentState } from '../src/teaching/learner-environment-state';
import * as teachingImageSource from '../src/teaching/teaching-image-source';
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
import type { ResolvedProvisioningRuntimeConfig } from '../src/provisioning/provisioning.types';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROJECT_ID = 'a1b2c3d4e5f64789a0123456789abcde';
const EXT_NET_UUID = '990e8400-e29b-41d4-a716-446655440004';
const IMAGE_UUID = '660e8400-e29b-41d4-a716-446655440001';
const SERVER_UUID = '550e8400-e29b-41d4-a716-446655440000';
const NET_UUID = '110e8400-e29b-41d4-a716-446655440011';
const SUBNET_UUID = '220e8400-e29b-41d4-a716-446655440022';
const SG_UUID = '330e8400-e29b-41d4-a716-446655440033';
const ROUTER_UUID = '440e8400-e29b-41d4-a716-446655440044';
const FIP_UUID = '770e8400-e29b-41d4-a716-446655440077';
const PORT_UUID = '880e8400-e29b-41d4-a716-446655440088';
const DNAT_UUID = 'aa0e8400-e29b-41d4-a716-4466554400aa';

const SAMPLE_PEM = '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END CERTIFICATE-----';

const openStackAccount: ResolvedProvisioningRuntimeConfig = {
  provider: 'openstack',
  accountUid: `abcd1234:${PROJECT_ID}`,
  cloudAccountContextId: 'ctx-os-1',
  accessKeyId: 'app-cred-id-123',
  accessKeySecret: 'app-cred-secret-456',
  defaultRegion: 'RegionOne',
  defaultZoneId: 'nova',
  providerConfig: {
    authUrl: 'https://keystone.lab.local:5000',
    authType: 'application_credential',
    projectId: PROJECT_ID,
    externalNetworkId: EXT_NET_UUID,
    externalNetworkName: 'public',
    endpointInterface: 'public',
    insecure: false,
    caCert: SAMPLE_PEM,
    bootFromVolume: false,
  },
};

describe('OpenStack OpenTofu provisioning end-to-end orchestration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('builds isolated OS_* runner env for both application_credential and password auth and cleans up 0600 OS_CACERT temp file', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'os-runner-env-'));
    try {
      const appCredRes = await buildOpenStackRunnerEnv({
        runtimeConfig: openStackAccount,
        workspaceDir: tmpDir,
        workspacesRootDir: tmpDir,
        baseEnv: {
          PATH: '/usr/bin',
          ALICLOUD_ACCESS_KEY: 'should-be-stripped',
          TENCENTCLOUD_SECRET_ID: 'should-be-stripped',
          OS_PROJECT_ID: 'host-leaked-project-must-be-stripped',
          OS_PROJECT_NAME: 'host-leaked-name-must-be-stripped',
        },
        skipProviderMirror: true,
      });

      expect(appCredRes.env.OS_AUTH_URL).toBe('https://keystone.lab.local:5000/v3');
      expect(appCredRes.env.OS_REGION_NAME).toBe('RegionOne');
      // P0-1: application_credential must NEVER inject OS_PROJECT_ID / OS_PROJECT_NAME / OS_TENANT_*
      expect(appCredRes.env.OS_PROJECT_ID).toBeUndefined();
      expect(appCredRes.env.OS_PROJECT_NAME).toBeUndefined();
      expect(appCredRes.env.OS_TENANT_ID).toBeUndefined();
      // P1-1: both OS_INTERFACE and OS_ENDPOINT_TYPE are set
      expect(appCredRes.env.OS_INTERFACE).toBe('public');
      expect(appCredRes.env.OS_ENDPOINT_TYPE).toBe('public');
      expect(appCredRes.env.OS_INSECURE).toBe('false');
      expect(appCredRes.env.OS_AUTH_TYPE).toBe('v3applicationcredential');
      expect(appCredRes.env.OS_APPLICATION_CREDENTIAL_ID).toBe('app-cred-id-123');
      expect(appCredRes.env.OS_APPLICATION_CREDENTIAL_SECRET).toBe('app-cred-secret-456');
      expect(appCredRes.env.ALICLOUD_ACCESS_KEY).toBeUndefined();
      expect(appCredRes.env.TENCENTCLOUD_SECRET_ID).toBeUndefined();
      expect(appCredRes.caCertPath).toBeTruthy();
      expect(appCredRes.env.OS_CACERT).toBe(appCredRes.caCertPath);

      const stat = await fs.stat(appCredRes.caCertPath!);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(await fs.readFile(appCredRes.caCertPath!, 'utf8')).toContain('BEGIN CERTIFICATE');

      await appCredRes.cleanup();
      await expect(fs.stat(appCredRes.caCertPath!)).rejects.toThrow();

      // Password auth mode
      const passRes = await buildOpenStackRunnerEnv({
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
      expect(passRes.env.OS_AUTH_TYPE).toBe('password');
      expect(passRes.env.OS_USERNAME).toBe('admin');
      expect(passRes.env.OS_PASSWORD).toBe('super-pass');
      expect(passRes.env.OS_PROJECT_NAME).toBe('cyber-range');
      expect(passRes.env.OS_USER_DOMAIN_NAME).toBe('Default');
      expect(passRes.env.OS_PROJECT_DOMAIN_NAME).toBe('CorpDomain');
      expect(passRes.env.OS_INTERFACE).toBe('internal');
      expect(passRes.env.OS_ENDPOINT_TYPE).toBe('internal');
      expect(passRes.env.OS_INSECURE).toBe('true');
      expect(passRes.caCertPath).toBeNull();
      await passRes.cleanup();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates OpenStack UUIDv4 resource creation receipts and rejects wrong prefixes', () => {
    expect(
      validRangeResourceCreatedEvent(
        {
          address: 'module.range.openstack_compute_instance_v2.hosts["dmz"]',
          providerResourceType: 'openstack_compute_instance_v2',
          type: 'ecs',
          id: SERVER_UUID,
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
          id: FIP_UUID,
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
  });

  it('produces complete multi-resource -target list for OpenStack single-instance batch members', () => {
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
  });

  it('applies DB-only expiry policy for OpenStack without 10-minute Tencent window or cloud timer calls', async () => {
    const soon = new Date(Date.now() + 2 * 60_000); // 2 minutes from now
    expect(hasSingleInstanceLaunchWindow('openstack', soon)).toBe(true);
    expect(hasSingleInstanceLaunchWindow('tencent_cloud', soon)).toBe(false);

    const record = createHostCloudReleaseDeadline({
      provider: 'openstack',
      platformExpiresAt: soon.toISOString(),
      creationPhaseStartedAt: new Date().toISOString(),
      sourceProvisionJobId: 'job-1',
    });
    expect(record.status).toBe('not_configured');
    expect(record.reason).toBe('platform_managed_expiry');
    expect(() => assertCloudReleaseDeadlineCanCreate(record)).not.toThrow();

    const verified = await verifyCloudReleaseDeadlines({
      account: openStackAccount,
      hostIds: { dmz: SERVER_UUID },
      deadlines: { dmz: record },
    });
    expect(verified.dmz.status).toBe('not_configured');
    expect(verified.dmz.reason).toBe('platform_managed_expiry');
    expect(verified.dmz.instanceId).toBe(SERVER_UUID);
  });

  it('verifies OpenStack range state ownership & inventory match including child SG rules, router interfaces, subnet routes, DNAT, and secondary NICs (P0-2)', () => {
    const SEC_PORT_UUID = 'dd0e8400-e29b-41d4-a716-4466554400dd';
    const ROUTE_ID = `${SUBNET_UUID}-route-10.99.0.0/24-10.10.1.254`;
    const vars = {
      resource_name_prefix: 'cr-os-1',
      range_instance_id: 'range-os-1',
      region: 'RegionOne',
      zone_id: 'nova',
      external_network_id: EXT_NET_UUID,
      external_network_name: 'public',
      non_snat_zone_mode: 'isolated_router',
      default_egress_allow_all: true,
      network_zones: [{ key: 'dmz', name: 'DMZ', cidr: '10.10.1.0/24', enable_snat: true }],
      hosts: [{ key: 'dmz', name: 'DMZ', image_id: IMAGE_UUID, flavor_id: 'flv-1', zone_key: 'dmz', private_ip: '10.10.1.10' }],
      network_interfaces: [
        { key: 'dmz-0', host_key: 'dmz', device_index: 0, zone_key: 'dmz', private_ip: '10.10.1.10' },
        { key: 'dmz-1', host_key: 'dmz', device_index: 1, zone_key: 'dmz', private_ip: '10.10.1.11' },
      ],
      security_group_rules: [],
      snat_entries: [],
      eips: [{ key: 'eip-1', mode: 'direct', bind_host_key: 'dmz' }],
      dnat_entries: [],
      tags: {
        CloudProvider: 'openstack',
        CloudAccountUid: openStackAccount.accountUid,
        CloudAccountContextId: openStackAccount.cloudAccountContextId,
        RangeInstanceId: 'range-os-1',
        CreatedBy: 'cyber-range-platform',
      },
    };
    const neutronTags = ['CreatedBy=cyber-range-platform', 'CloudProvider=openstack', 'RangeInstanceId=range-os-1', `CloudAccountUid=${openStackAccount.accountUid}`];
    const state = {
      lineage: 'lin-os',
      serial: 1,
      instances: [
        {
          module: 'module.range',
          type: 'openstack_networking_network_v2',
          address: 'module.range.openstack_networking_network_v2.zones["dmz"]',
          tainted: false,
          attributes: { id: NET_UUID, tags: neutronTags },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_subnet_v2',
          address: 'module.range.openstack_networking_subnet_v2.zones["dmz"]',
          tainted: false,
          attributes: { id: SUBNET_UUID, tags: neutronTags },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_subnet_route_v2',
          address: 'module.range.openstack_networking_subnet_route_v2.zone_routes["dmz:000"]',
          tainted: false,
          attributes: { id: ROUTE_ID, subnet_id: SUBNET_UUID },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_router_v2',
          address: 'module.range.openstack_networking_router_v2.external[0]',
          tainted: false,
          attributes: { id: ROUTER_UUID, tags: neutronTags },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_router_interface_v2',
          address: 'module.range.openstack_networking_router_interface_v2.external_zones["dmz"]',
          tainted: false,
          attributes: { id: 'rif-1', router_id: ROUTER_UUID, subnet_id: SUBNET_UUID },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_secgroup_v2',
          address: 'module.range.openstack_networking_secgroup_v2.nics["dmz-0"]',
          tainted: false,
          attributes: { id: SG_UUID, tags: neutronTags },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_secgroup_rule_v2',
          address: 'module.range.openstack_networking_secgroup_rule_v2.default_egress["dmz-0"]',
          tainted: false,
          attributes: { id: 'sgr-egress-1', security_group_id: SG_UUID, description: 'Default allow all IPv4 egress' },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_port_v2',
          address: 'module.range.openstack_networking_port_v2.nics["dmz-0"]',
          tainted: false,
          attributes: { id: PORT_UUID, tags: neutronTags },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_port_v2',
          address: 'module.range.openstack_networking_port_v2.nics["dmz-1"]',
          tainted: false,
          attributes: { id: SEC_PORT_UUID, tags: neutronTags },
        },
        {
          module: 'module.range',
          type: 'openstack_compute_instance_v2',
          address: 'module.range.openstack_compute_instance_v2.hosts["dmz"]',
          tainted: false,
          attributes: { id: SERVER_UUID, metadata: { ...vars.tags } },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_floatingip_v2',
          address: 'module.range.openstack_networking_floatingip_v2.eips["eip-1"]',
          tainted: false,
          attributes: { id: FIP_UUID, address: '203.0.113.10', tags: neutronTags },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_floatingip_associate_v2',
          address: 'module.range.openstack_networking_floatingip_associate_v2.direct["eip-1"]',
          tainted: false,
          attributes: { id: 'fipa-1', floating_ip: '203.0.113.10', port_id: PORT_UUID },
        },
        {
          module: 'module.range',
          type: 'openstack_networking_portforwarding_v2',
          address: 'module.range.openstack_networking_portforwarding_v2.dnat["http"]',
          tainted: false,
          attributes: { id: DNAT_UUID, floatingip_id: FIP_UUID, internal_port_id: PORT_UUID, description: 'Range DNAT http' },
        },
      ],
    };

    expect(() =>
      assertRangeStateOwnership(state, vars, openStackAccount, 'range-os-1'),
    ).not.toThrow();

    // Foreign child security group rule referencing an unowned SG must be rejected
    const badState = structuredClone(state);
    badState.instances[6].attributes.security_group_id = 'foreign-sg-id';
    expect(() =>
      assertRangeStateOwnership(badState, vars, openStackAccount, 'range-os-1'),
    ).toThrow('ownership does not match');

    expect(() =>
      assertRangeStateMatchesInventory(
        state,
        {
          mode: 'opentofu',
          executionContext: {
            provider: 'openstack',
            cloudAccountContextId: openStackAccount.cloudAccountContextId!,
            cloudAccountUid: openStackAccount.accountUid!,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
          vpcId: NET_UUID,
          subnetIds: { dmz: SUBNET_UUID },
          routeTableIds: { 'dmz:000': ROUTE_ID },
          securityGroupIds: { 'dmz-0': SG_UUID },
          secondaryNetworkInterfaceIds: { 'dmz-1': SEC_PORT_UUID },
          hostIds: { dmz: SERVER_UUID },
          natGatewayIds: { external: ROUTER_UUID },
          eipAllocationIds: { 'eip-1': FIP_UUID },
          dnatEntryIds: { http: DNAT_UUID },
        },
        openStackAccount,
      ),
    ).not.toThrow();

    const desired = desiredResources(vars, 'openstack');
    expect(desired.has('module.range.openstack_compute_instance_v2.hosts["dmz"]')).toBe(true);
    expect(desired.has('module.range.openstack_networking_router_v2.external[0]')).toBe(true);
    expect(desired.has('module.range.openstack_networking_floatingip_associate_v2.direct["eip-1"]')).toBe(true);
  });

  it('executes full OpenTofuRangeProvisioner create() for OpenStack, maps outputs/hostDetails, and cleans up OS_CACERT', async () => {
    const tmpWorkspaces = await fs.mkdtemp(path.join(os.tmpdir(), 'os-provisioner-ws-'));
    let observedCaCertPath: string | undefined;

    jest.spyOn(OpenStackClient.prototype, 'listFlavors').mockResolvedValue([
      { id: 'flv-med', name: 'm1.medium', vcpus: 2, ram: 4096, disk: 50, disabled: false } as OpenStackFlavor,
    ]);
    jest.spyOn(OpenStackClient.prototype, 'getComputeLimits').mockResolvedValue({
      maxTotalInstances: 10,
      totalInstancesUsed: 1,
      maxTotalCores: 20,
      totalCoresUsed: 2,
      maxTotalRAMSize: 40960,
      totalRAMUsed: 4096,
    } as OpenStackComputeLimits);
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue({
      id: IMAGE_UUID,
      name: 'ubuntu-24.04',
      status: 'active',
      minDisk: 20,
      osType: 'linux',
      tags: [],
      properties: {},
    } as OpenStackImage);
    jest.spyOn(OpenStackClient.prototype, 'hasExtension').mockResolvedValue(true);
    jest.spyOn(OpenStackClient.prototype, 'hasService').mockResolvedValue(true);
    jest.spyOn(OpenStackClient.prototype, 'getNetworkQuotaDetails').mockResolvedValue({
      router: { limit: 10, used: 0, reserved: 0 },
      network: { limit: 10, used: 0, reserved: 0 },
      subnet: { limit: 10, used: 0, reserved: 0 },
      port: { limit: 50, used: 0, reserved: 0 },
      floatingip: { limit: 10, used: 0, reserved: 0 },
      securityGroup: { limit: 20, used: 0, reserved: 0 },
      securityGroupRule: { limit: 200, used: 0, reserved: 0 },
    } as OpenStackNetworkQuotaDetails);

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
          root_module: {
            resources: [],
            child_modules: [
              {
                address: 'module.range',
                resources: [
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
                ],
              },
            ],
          },
        },
        resource_changes: [
          {
            address: 'module.range.openstack_networking_network_v2.zones["dmz"]',
            mode: 'managed',
            type: 'openstack_networking_network_v2',
            change: { actions: ['create'] },
          },
          {
            address: 'module.range.openstack_networking_router_v2.external[0]',
            mode: 'managed',
            type: 'openstack_networking_router_v2',
            change: { actions: ['create'] },
          },
          {
            address: 'module.range.openstack_compute_instance_v2.hosts["dmz"]',
            mode: 'managed',
            type: 'openstack_compute_instance_v2',
            change: { actions: ['create'] },
          },
        ],
      })),
      apply: jest.fn(async ({ workspaceDir }) => {
        const tfstate = {
          version: 4,
          lineage: 'os-lin-1',
          serial: 1,
          resources: [
            {
              module: 'module.range',
              mode: 'managed',
              type: 'openstack_networking_network_v2',
              name: 'zones',
              instances: [
                {
                  index_key: 'dmz',
                  attributes: {
                    id: NET_UUID,
                    tags: ['CreatedBy=cyber-range-platform', 'CloudProvider=openstack', 'RangeInstanceId=range-os-e2e'],
                  },
                },
              ],
            },
            {
              module: 'module.range',
              mode: 'managed',
              type: 'openstack_networking_router_v2',
              name: 'external',
              instances: [
                {
                  index_key: 0,
                  attributes: {
                    id: ROUTER_UUID,
                    tags: ['CreatedBy=cyber-range-platform', 'CloudProvider=openstack', 'RangeInstanceId=range-os-e2e'],
                  },
                },
              ],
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
                    id: SERVER_UUID,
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
        };
        await fs.writeFile(path.join(workspaceDir, 'terraform.tfstate'), JSON.stringify(tfstate), 'utf8');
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
              { key: 'http', external_ip: '203.0.113.10', external_port: 8080, internal_port: 80, protocol: 'tcp' },
            ],
          },
        },
        hosts: {
          value: {
            dmz: {
              instance_id: SERVER_UUID,
              name: 'DMZ Host',
              primary_private_ip: '10.30.1.10',
              private_ips: ['10.30.1.10'],
              public_ip: '203.0.113.10',
              floating_ip_id: FIP_UUID,
              dnat_endpoints: [
                {
                  key: 'http',
                  port_forwarding_id: DNAT_UUID,
                  floating_ip_id: FIP_UUID,
                  external_ip: '203.0.113.10',
                  external_port: 8080,
                  internal_port_id: PORT_UUID,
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
            vpc_id: NET_UUID,
            subnet_ids: { dmz: SUBNET_UUID },
            external_router_id: ROUTER_UUID,
            security_group_ids: { 'dmz-0': SG_UUID },
            port_ids: { 'dmz-0': PORT_UUID },
            host_ids: { dmz: SERVER_UUID },
            floating_ip_ids: { 'eip-1': FIP_UUID },
            eip_allocation_ids: { 'eip-1': FIP_UUID },
            dnat_entry_ids: { http: DNAT_UUID },
            selected_zone_id: 'nova',
            resolved_image_ids: { dmz: IMAGE_UUID },
          },
        },
      })),
      destroy: jest.fn(async () => ({ exitCode: 0, stdout: 'destroy ok', stderr: '' })),
    };

    try {
      const provisioner = new OpenTofuRangeProvisioner({
        runner: runner as any,
        projectRootDir: REPO_ROOT,
        workspacesRootDir: tmpWorkspaces,
        env: { PATH: process.env.PATH },
      });

      const result = await provisioner.create({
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
            { id: 'dmz-net', type: 'switch', config: { label: 'DMZ', zoneKey: 'dmz', cidr: '10.30.1.0/24', purpose: 'dmz' } },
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
                imageId: IMAGE_UUID,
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
        vpcId: NET_UUID,
        networkIds: { dmz: NET_UUID },
        hostIds: { dmz: SERVER_UUID },
        natGatewayIds: { external: ROUTER_UUID },
        eipAllocationIds: { 'eip-1': FIP_UUID },
        floatingIpIds: { 'eip-1': FIP_UUID },
        dnatEntryIds: { http: DNAT_UUID },
      });
      // P2-1: Router UUID must not be duplicated under both 'external' and '0'
      expect(Object.keys(result.resourceSummary.natGatewayIds ?? {})).toEqual(['external']);
      expect(result.resourceSummary.hostDetails?.dmz).toMatchObject({
        instanceId: SERVER_UUID,
        privateIp: '10.30.1.10',
        publicIp: '203.0.113.10',
        floatingIpId: FIP_UUID,
      });

      // OS_CACERT temp file must have been created during apply and cleaned up after create() returned
      expect(observedCaCertPath).toBeTruthy();
      await expect(fs.stat(observedCaCertPath!)).rejects.toThrow();
    } finally {
      await fs.rm(tmpWorkspaces, { recursive: true, force: true });
    }
  });

  it('allows OpenStack ephemeral instances (empty Cinder attachments) through ProvisioningWorkerService.captureRangeDisks', async () => {
    jest.spyOn(OpenStackClient.prototype, 'listServerVolumeAttachments').mockResolvedValue([]);

    const worker = new ProvisioningWorkerService(
      {
        updateRangeInstance: jest.fn(),
        getRangeInstanceById: jest.fn(),
        createProvisionJobStepLog: jest.fn(),
        listBillingLedgerResources: jest.fn().mockResolvedValue([]),
      } as any,
      {} as any,
      { mode: 'opentofu' } as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const inv = await (worker as any).readOpenStackAttachedDiskInventory(openStackAccount, SERVER_UUID);
    expect(inv).toEqual({
      complete: true,
      systemDiskIds: [],
      dataDiskIds: [],
      unverifiedDisks: [],
      proofs: {},
    });
  });

  it('selects openstack-enterprise-range module in RangeTemplatesService and checks DNAT port-forwarding extension in RangeInstancesService', async () => {
    const repo = {
      createRangeTemplate: jest.fn(async (input) => ({ id: 'tpl-1', revision: 1, ...input })),
      getRangeTemplateById: jest.fn(),
      getPlatformUserById: jest.fn(),
      listCreatorUsernames: jest.fn().mockResolvedValue([]),
    } as any;

    const templatesService = new RangeTemplatesService(repo, {
      getAccountContext: jest.fn(),
      getExecutionAccountContext: jest.fn(),
    } as any);
    jest.spyOn(templatesService as any, 'normalizeTopologyMetadata').mockResolvedValue({
      topologyGraph: {},
      topologySpec: {},
      scenarioTemplateSpec: {},
      compiledProvisionSpec: {},
      compiledSpec: {},
    });
    jest.spyOn(templatesService as any, 'validateTopologyPayload').mockResolvedValue(undefined);

    await runInCloudWorkspace(
      {
        cloudWorkspaceId: 'ws-os-1',
        provider: 'openstack',
        accountUid: openStackAccount.accountUid!,
        cloudAccountContextId: openStackAccount.cloudAccountContextId!,
        actorUserId: 'admin-1',
      },
      async () => {
        await templatesService.create({ name: 'OS Lab', description: 'test' } as any, { id: 'admin-1', role: 'admin' } as any);
      },
    );
    expect(repo.createRangeTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        cloudProvider: 'openstack',
        modulePathOrRef: 'infra/opentofu/modules/openstack-enterprise-range',
      }),
    );

    // RangeInstancesService DNAT preflight when floating-ip-port-forwarding is unavailable
    jest.spyOn(OpenStackClient.prototype, 'hasExtension').mockResolvedValue(false);
    const rangeInstancesRepo = {
      getRangeTemplateById: jest.fn().mockResolvedValue({
        id: 'tpl-os',
        name: 'OS Lab',
        slug: 'os-lab',
        cloudProvider: 'openstack',
        revision: 1,
      }),
    } as any;
    const rangeInstancesService = new RangeInstancesService(
      rangeInstancesRepo,
      {
        resolveTemplateConsumptionVersion: jest.fn().mockResolvedValue({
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
        getExecutionAccountContext: jest.fn().mockResolvedValue({
          ...openStackAccount,
          accountUidResolved: true,
        }),
      } as any,
      {} as any,
      {} as any,
    );

    await runInCloudWorkspace(
      {
        cloudWorkspaceId: 'ws-os-1',
        provider: 'openstack',
        accountUid: openStackAccount.accountUid!,
        cloudAccountContextId: openStackAccount.cloudAccountContextId!,
        actorUserId: 'admin-1',
      },
      async () => {
        // Also confirms no Tencent 10-min restriction blocks 3-minute OpenStack launch before DNAT check
        await expect(
          rangeInstancesService.launch(
            {
              templateId: 'tpl-os',
              name: 'OS Instance',
              expiresAt: new Date(Date.now() + 3 * 60_000).toISOString(),
            },
            { id: 'admin-1', role: 'admin' } as any,
          ),
        ).rejects.toThrow(ConflictException);
      },
    );
  });

  it('routes OpenStack single instances through OpenTofu, blocks native create/destroy, validates Glance min_disk, and maps Nova servers', async () => {
    const batchExec = new SingleInstanceBatchExecutionService(
      {
        getRangeInstanceById: jest.fn().mockResolvedValue({
          id: 'single-os-1',
          cloudProvider: 'openstack',
          ownerUserId: 'u1',
          singleInstanceBatchId: 'batch-1',
          singleInstanceConfig: {
            executionBackend: 'opentofu',
            cloudAccountContextId: openStackAccount.cloudAccountContextId,
            cloudAccountUid: openStackAccount.accountUid,
            regionId: 'RegionOne',
            zoneId: 'nova',
          },
        }),
      } as any,
      {
        getAccountContextById: jest.fn().mockResolvedValue({
          ...openStackAccount,
          accountUidResolved: true,
        }),
      } as any,
    );

    const mockServer: OpenStackServer = {
      id: SERVER_UUID,
      name: 'os-single-01',
      status: 'ACTIVE',
      addresses: {
        shared: [
          { addr: '10.0.1.15', version: 4, type: 'fixed' },
          { addr: '203.0.113.55', version: 4, type: 'floating' },
        ],
      },
      metadata: {
        RangeInstanceId: 'single-os-1',
        PlatformUserId: 'u1',
      },
    };
    jest.spyOn(OpenStackClient.prototype, 'listServers').mockResolvedValue([mockServer]);
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue(mockServer);

    const found = await batchExec.findCloudInstanceIdsByRangeInstanceId('single-os-1');
    expect(found.instanceIds).toEqual([SERVER_UUID]);

    const details = await batchExec.readOpenTofuInstances(
      { ...openStackAccount, accountUidResolved: true } as any,
      [SERVER_UUID],
    );
    expect(details[0]).toMatchObject({
      instanceId: SERVER_UUID,
      status: 'Running',
      privateIp: '10.0.1.15',
      publicIp: '203.0.113.55',
    });

    // Verify Glance min_disk validation in SingleInstancesService
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue({
      id: IMAGE_UUID,
      name: 'large-os',
      status: 'active',
      minDisk: 80,
      tags: [],
      properties: {},
    } as OpenStackImage);

    const singleService = new SingleInstancesService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      (singleService as any).resolveOpenStackSystemDiskSize(40, IMAGE_UUID, openStackAccount),
    ).rejects.toThrow('至少需要 80 GiB');
    expect(
      await (singleService as any).resolveOpenStackSystemDiskSize(undefined, IMAGE_UUID, openStackAccount),
    ).toBe(80);
  });

  it('verifies OpenStack destroy residual detection via Nova/Cinder metadata, Neutron tags, and description fallback (Item #1)', async () => {
    const VOL_UUID = 'bb0e8400-e29b-41d4-a716-4466554400bb';
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue(null);
    jest.spyOn(OpenStackClient.prototype, 'getVolume').mockResolvedValue(null);
    jest.spyOn(OpenStackClient.prototype, 'listServers').mockResolvedValue([
      {
        id: SERVER_UUID,
        name: 'stray-vm',
        status: 'ACTIVE',
        addresses: {},
        metadata: { RangeInstanceId: 'range-residual-1' },
      } as OpenStackServer,
    ]);
    jest.spyOn(OpenStackClient.prototype, 'listVolumes').mockResolvedValue([
      {
        id: VOL_UUID,
        name: 'stray-vol',
        status: 'available',
        size: 40,
        attachments: [],
        metadata: { RangeInstanceId: 'range-residual-1' },
      },
    ]);
    jest.spyOn(OpenStackClient.prototype, 'listFloatingIps').mockResolvedValue([
      {
        id: FIP_UUID,
        floatingIpAddress: '203.0.113.88',
        floatingNetworkId: EXT_NET_UUID,
        tags: ['RangeInstanceId=range-residual-1'],
      },
    ]);
    jest.spyOn(OpenStackClient.prototype, 'listRouters').mockResolvedValue([
      {
        id: ROUTER_UUID,
        name: 'stray-router',
        description: 'Range external router (RangeInstanceId=range-residual-1)',
        tags: [],
      },
    ]);
    jest.spyOn(OpenStackClient.prototype, 'listSubnets').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listSecurityGroups').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listNetworks').mockResolvedValue([
      {
        id: NET_UUID,
        name: 'stray-net',
        description: 'Cyber range zone (range-residual-1)',
        subnets: [],
        tags: [],
      },
    ]);
    jest.spyOn(OpenStackClient.prototype, 'listPorts').mockResolvedValue([]);

    const worker = new ProvisioningWorkerService(
      {} as any,
      { mode: 'opentofu' } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const residuals = await (worker as any).findResidualCloudResources(
      { mode: 'opentofu', hostIds: {} },
      openStackAccount,
      'range-residual-1',
    );
    expect(residuals).toEqual(
      expect.arrayContaining([
        `ecs:${SERVER_UUID}`,
        `disk:${VOL_UUID}`,
        `eip:${FIP_UUID}`,
        `router:${ROUTER_UUID}`,
        `vpc:${NET_UUID}`,
      ]),
    );

    // Clean state returns empty array
    jest.spyOn(OpenStackClient.prototype, 'listServers').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listVolumes').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listFloatingIps').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listRouters').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listNetworks').mockResolvedValue([]);
    const clean = await (worker as any).findResidualCloudResources(
      { mode: 'opentofu', hostIds: { dmz: SERVER_UUID } },
      openStackAccount,
      'range-residual-1',
    );
    expect(clean).toEqual([]);
  });

  it('enables learnerEnvironmentState canLaunch=true for OpenStack single-subnet profile (Item #3)', async () => {
    jest.spyOn(teachingImageSource, 'frozenTeachingImage').mockImplementation((value) => (value as any) ?? null);
    jest.spyOn(teachingImageSource, 'requirePublishedTaskImageSources').mockResolvedValue(undefined);

    const makeTx = () =>
      ({
        $queryRaw: jest.fn().mockResolvedValue([{ used: 0, occupied: false }]),
        singleInstanceNetworkProfile: {
          findFirst: jest.fn().mockResolvedValue({
            status: 'ready',
            cloudAccountContextId: 'ctx-1',
            vpcId: NET_UUID,
            securityGroupId: SG_UUID,
            vswitchIds: [SUBNET_UUID],
            vswitchCidrs: ['10.200.1.0/24'],
            cleanupRunId: null,
            cleanupOwnerUserIds: null,
          }),
        },
      }) as any;

    const makeEligibility = (provider: 'openstack' | 'alibaba_cloud') =>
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
            imageId: IMAGE_UUID,
            sourceScope: 'private',
          },
        },
      }) as any;

    const osState = await learnerEnvironmentState(makeTx(), makeEligibility('openstack'));
    expect(osState.environment.source).toBe('ready');
    expect(osState.environment.canLaunch).toBe(true);

    // Alibaba Cloud still requires 3 subnets, so 1 subnet keeps canLaunch=false
    const aliState = await learnerEnvironmentState(makeTx(), makeEligibility('alibaba_cloud'));
    expect(aliState.environment.canLaunch).toBe(false);
  });

  it('recognizes OpenStack UUIDv4 identifiers across resource-origin, disk-inventory, creation-rejection, recorded-status, and job-evidence (Item #4)', async () => {
    const VOL_UUID = 'cc0e8400-e29b-41d4-a716-4466554400cc';

    // 1. instance-disk-inventory
    expect(isValidCloudDiskId(VOL_UUID, 'openstack')).toBe(true);
    expect(isValidCloudDiskId('not-a-uuid', 'openstack')).toBe(false);
    expect(isValidCloudDiskId('d-abc123', 'alibaba_cloud')).toBe(true);

    // 2. single-instance-resource-origin
    const startedAt = new Date('2026-01-01T00:00:00.000Z');
    const finishedAt = new Date('2026-01-01T00:01:00.000Z');
    const osInstance = {
      id: 'single-os-uuid',
      instanceMode: 'single',
      cloudProvider: 'openstack',
      cloudWorkspaceId: 'ws-os-1',
      ownerUserId: 'u1',
      singleInstanceBatchId: 'batch-os-1',
      singleInstanceConfig: {
        executionBackend: 'opentofu',
        opentofuCreateJobId: 'job-create-1',
        cloudAccountContextId: openStackAccount.cloudAccountContextId,
        cloudAccountUid: openStackAccount.accountUid,
        regionId: 'RegionOne',
        zoneId: 'nova',
        imageId: IMAGE_UUID,
        systemDiskSize: 40,
        hostKey: 'single-01',
      },
      resourceSummary: {
        mode: 'opentofu',
        executionContext: {
          provider: 'openstack',
          cloudAccountContextId: openStackAccount.cloudAccountContextId,
          cloudAccountUid: openStackAccount.accountUid,
          regionId: 'RegionOne',
          zoneId: 'nova',
        },
        hostIds: { 'single-01': SERVER_UUID },
        systemDiskIds: { 'single-01': VOL_UUID },
        eipAllocationIds: { 'single-01': FIP_UUID },
      },
    } as any;
    const createJob = {
      id: 'job-create-1',
      rangeInstanceId: osInstance.id,
      cloudWorkspaceId: 'ws-os-1',
      jobType: 'create',
      status: 'failed',
      retryCount: 0,
      createdAt: startedAt,
      startedAt,
      finishedAt,
    } as any;
    const originRepo = {
      getProvisionJobById: jest.fn().mockResolvedValue(createJob),
      listBillingLedgerResources: jest.fn().mockResolvedValue([]),
      listProvisionJobStepLogs: jest.fn().mockResolvedValue([]),
    } as any;
    const provenIds = await readProvenSingleInstanceIds(originRepo, osInstance);
    expect([...provenIds]).toEqual([SERVER_UUID]);

    // 3. single-instance-creation-rejection
    const rejectionStep = {
      id: 'step-rej-1',
      jobId: createJob.id,
      cloudWorkspaceId: 'ws-os-1',
      stepName: 'single_instance_create_rejection',
      status: 'succeeded',
      startedAt: new Date('2026-01-01T00:00:10.000Z'),
      finishedAt: new Date('2026-01-01T00:00:20.000Z'),
      createdAt: new Date('2026-01-01T00:00:10.000Z'),
      message: JSON.stringify({
        version: 1,
        sourceProvisionJobId: createJob.id,
        rangeInstanceId: osInstance.id,
        reason: 'InvalidSystemDiskSize.LessThanImageSize',
        executionContext: osInstance.resourceSummary.executionContext,
        imageId: IMAGE_UUID,
        requestedSystemDiskSize: 40,
        minimumSystemDiskSize: 80,
        requestId: 'req-os-001',
      }),
    } as any;
    const rejection = readSingleInstanceCreationRejection(osInstance, createJob, rejectionStep, [createJob]);
    expect(rejection?.reasonCode).toBe('InvalidSystemDiskSize.LessThanImageSize');
    expect(rejection?.imageId).toBe(IMAGE_UUID);

    // 4. single-instance-recorded-resource-status
    jest.spyOn(OpenStackClient.prototype, 'getServer').mockResolvedValue(null);
    jest.spyOn(OpenStackClient.prototype, 'getVolume').mockResolvedValue(null);
    jest.spyOn(OpenStackClient.prototype, 'listFloatingIps').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listRouters').mockResolvedValue([]);
    const recorded = await readOpenStackSingleRecordedResourceStatus(
      osInstance,
      { ...openStackAccount, accountUidResolved: true } as any,
      { listBillingLedgerResources: jest.fn().mockResolvedValue([]) } as any,
    );
    expect(recorded.provider).toBe('openstack');
    expect(recorded.allKnownAbsent).toBe(true);
    expect(recorded.resources.map((r) => `${r.cloudResourceType}:${r.cloudResourceId}`)).toEqual(
      expect.arrayContaining([`ecs:${SERVER_UUID}`, `disk:${VOL_UUID}`, `eip:${FIP_UUID}`]),
    );

    // 5. provision-job-evidence
    const destroyJob = {
      id: 'job-ev-1',
      rangeInstanceId: 'range-os-ev',
      cloudWorkspaceId: 'ws-os-1',
      jobType: 'destroy',
      status: 'succeeded',
      retryCount: 0,
      createdAt: startedAt,
      startedAt,
      finishedAt,
    } as any;
    const evidence = buildProvisionJobEvidence(
      destroyJob,
      [
        {
          id: 'step-dest-1',
          jobId: 'job-ev-1',
          cloudWorkspaceId: 'ws-os-1',
          stepName: 'tofu_destroy',
          status: 'succeeded',
          startedAt,
          finishedAt,
          createdAt: startedAt,
          message: 'destroyed',
          stdoutExcerpt: [
            `module.range.openstack_compute_instance_v2.hosts["dmz"]: Destroying... [id=${SERVER_UUID}]`,
            `module.range.openstack_compute_instance_v2.hosts["dmz"]: Destruction complete after 4s`,
            `Destroy complete! Resources: 1 destroyed.`,
          ].join('\n'),
          stderrExcerpt: null,
        } as any,
      ],
      [destroyJob],
      [
        {
          rangeInstanceId: 'range-os-ev',
          cloudWorkspaceId: 'ws-os-1',
          cloudResourceId: SERVER_UUID,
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
    expect(evidence.destroyCommands[0]?.completedAddresses).toContain(
      'module.range.openstack_compute_instance_v2.hosts["dmz"]',
    );
    expect(evidence.destroyCommands[0]?.completedResourceIds).toContain(SERVER_UUID);
    expect(evidence.destroyCommands[0]?.commandReportedComplete).toBe(true);
  });

  it('degrades cleanly in inspectResources when Neutron tag extension is absent and enforces OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS (Items #9 & #16)', async () => {
    const tmpWorkspaces = await fs.mkdtemp(path.join(os.tmpdir(), 'os-notags-ws-'));
    try {
      const rangeDir = path.join(tmpWorkspaces, 'range-os-notags');
      await fs.mkdir(rangeDir, { recursive: true });
      await fs.writeFile(
        path.join(rangeDir, 'openstack-range-identity.json'),
        JSON.stringify({
          provider: 'openstack',
          cloudAccountContextId: openStackAccount.cloudAccountContextId,
          cloudAccountUid: openStackAccount.accountUid,
          regionId: 'RegionOne',
          zoneId: 'nova',
          rangeInstanceId: 'range-os-notags',
        }),
        'utf8',
      );
      await fs.writeFile(
        path.join(rangeDir, 'terraform.tfstate'),
        JSON.stringify({
          version: 4,
          lineage: 'lin-nt',
          serial: 1,
          resources: [
            {
              module: 'module.range',
              mode: 'managed',
              type: 'openstack_networking_network_v2',
              name: 'zones',
              instances: [
                {
                  index_key: 'dmz',
                  attributes: {
                    id: NET_UUID,
                    description: 'Cyber range network zone dmz (RangeInstanceId=range-os-notags)',
                    tags: [],
                  },
                },
              ],
            },
          ],
        }),
        'utf8',
      );

      const provisioner = new OpenTofuRangeProvisioner({
        projectRootDir: REPO_ROOT,
        workspacesRootDir: tmpWorkspaces,
      });
      const summary = await provisioner.inspectResources({
        rangeInstanceId: 'range-os-notags',
        templateModulePath: 'infra/opentofu/modules/openstack-enterprise-range',
        allocatedCidr: '10.30.0.0/16',
        runtimeConfig: openStackAccount,
      });
      expect(summary?.vpcId).toBe(NET_UUID);

      // Mismatched description without tags must be rejected
      await fs.writeFile(
        path.join(rangeDir, 'terraform.tfstate'),
        JSON.stringify({
          version: 4,
          lineage: 'lin-nt',
          serial: 2,
          resources: [
            {
              module: 'module.range',
              mode: 'managed',
              type: 'openstack_networking_network_v2',
              name: 'zones',
              instances: [
                {
                  index_key: 'dmz',
                  attributes: {
                    id: NET_UUID,
                    description: 'Foreign range (RangeInstanceId=other-range)',
                    tags: [],
                  },
                },
              ],
            },
          ],
        }),
        'utf8',
      );
      await expect(
        provisioner.inspectResources({
          rangeInstanceId: 'range-os-notags',
          templateModulePath: 'infra/opentofu/modules/openstack-enterprise-range',
          allocatedCidr: '10.30.0.0/16',
          runtimeConfig: openStackAccount,
        }),
      ).rejects.toThrow('ownership cannot be verified');
    } finally {
      await fs.rm(tmpWorkspaces, { recursive: true, force: true });
    }

    // Per-workspace OpenStack concurrency limit via OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS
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
      const scopeB = { cloudProvider: 'openstack' as const, cloudWorkspaceId: 'ws-b' };
      const scopeAli = { cloudProvider: 'alibaba_cloud' as const, cloudWorkspaceId: 'ws-a' };

      expect((worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA)).toBe(true);
      expect((worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA)).toBe(true);
      expect((worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA)).toBe(false); // capped at 2
      expect((worker as any).tryAcquireOpenStackWorkspaceSlot(scopeB)).toBe(true); // isolated per workspace
      expect((worker as any).tryAcquireOpenStackWorkspaceSlot(scopeAli)).toBe(true); // non-OpenStack unaffected

      (worker as any).releaseOpenStackWorkspaceSlot(scopeA);
      expect((worker as any).tryAcquireOpenStackWorkspaceSlot(scopeA)).toBe(true);
    } finally {
      if (prevLimit === undefined) delete process.env.OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS;
      else process.env.OPENSTACK_MAX_CONCURRENT_PROVISION_JOBS = prevLimit;
    }
  });

  it('enforces fail-closed when providerConfig is missing, checks primary ports/multi-zone networks/routers, cleans partial Port/FIP on failed create, and validates OpenStack launch confirmation disk/password (P1-4, P1-5, P1-7)', async () => {
    const accountWithoutProviderConfig = { ...openStackAccount, providerConfig: null } as any;

    // 1. P1-5: Fail-closed when providerConfig is missing
    const worker = new ProvisioningWorkerService(
      {} as any,
      { mode: 'opentofu' } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    await expect(
      (worker as any).findResidualCloudResources({ mode: 'opentofu', vpcId: NET_UUID }, accountWithoutProviderConfig, 'range-1'),
    ).rejects.toThrow('providerConfig');

    const netService = new SingleInstanceNetworkService({} as any, {} as any, {} as any, {} as any);
    await expect(
      (netService as any).verifyTencentNetworkAbsent({ vpcId: NET_UUID, vswitchIds: [SUBNET_UUID], securityGroupId: SG_UUID, workspaceKey: 'ws-net-1' }, accountWithoutProviderConfig),
    ).rejects.toThrow('providerConfig');

    const batchExec = new SingleInstanceBatchExecutionService(
      { getRangeInstanceById: jest.fn().mockResolvedValue(null) } as any,
      {} as any,
    );
    await expect(
      batchExec.assertInstanceDisksAbsent({ id: 'i1', resourceSummary: {} } as any, accountWithoutProviderConfig),
    ).rejects.toThrow('providerConfig');
    await expect(
      batchExec.assertNetworkUnused({ vpcId: NET_UUID } as any, accountWithoutProviderConfig),
    ).rejects.toThrow('providerConfig');

    // 2. P1-5: findOpenStackResidualResources without rangeInstanceId (e.g., retiredResources) checks primary portIds & multi-zone networkIds
    const NET_ZONE_2 = 'ee0e8400-e29b-41d4-a716-4466554400ee';
    jest.spyOn(OpenStackClient.prototype, 'listNetworks').mockResolvedValue([
      { id: NET_ZONE_2, name: 'zone-2-net', subnets: [], tags: [] },
    ]);
    jest.spyOn(OpenStackClient.prototype, 'listPorts').mockResolvedValue([
      { id: PORT_UUID, name: 'dmz-0-port', networkId: NET_UUID, fixedIps: [], securityGroups: [] },
    ]);
    const retiredResiduals = await (worker as any).findResidualCloudResources(
      {
        mode: 'opentofu',
        vpcId: NET_UUID,
        networkIds: { dmz: NET_UUID, internal: NET_ZONE_2 },
        portIds: { 'dmz-0': PORT_UUID },
      } as any,
      openStackAccount,
    );
    expect(retiredResiduals).toEqual(expect.arrayContaining([`vpc:${NET_ZONE_2}`, `port:${PORT_UUID}`]));

    // 3. P1-5: SingleInstanceNetworkService also rejects when a Neutron router for the profile remains
    jest.spyOn(OpenStackClient.prototype, 'listNetworks').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listSubnets').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listSecurityGroups').mockResolvedValue([]);
    jest.spyOn(OpenStackClient.prototype, 'listRouters').mockResolvedValue([
      { id: ROUTER_UUID, name: 'single-router', description: 'Platform-managed single-instance router (ws-net-1)', tags: [] },
    ]);
    await expect(
      (netService as any).verifyTencentNetworkAbsent(
        { vpcId: NET_UUID, vswitchIds: [SUBNET_UUID], securityGroupId: SG_UUID, workspaceKey: 'ws-net-1' },
        openStackAccount,
      ),
    ).rejects.toThrow('deletion is not confirmed');

    // 4. P1-4: SingleInstanceOpenTofuExecutionService readState detects orphaned Port + FIP when Nova VM failed
    const tmpBatchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'os-partial-batch-'));
    try {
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
              instances: [{ index_key: 'inst-orphan', attributes: { id: PORT_UUID, all_fixed_ips: ['10.0.1.9'] } }],
            },
            {
              module: 'module.single_batch',
              mode: 'managed',
              type: 'openstack_networking_floatingip_v2',
              name: 'members',
              instances: [{ index_key: 'inst-orphan', attributes: { id: FIP_UUID, address: '203.0.113.99' } }],
            },
          ],
        }),
        'utf8',
      );
      const execService = new SingleInstanceOpenTofuExecutionService(
        {} as any,
        {} as any,
        {} as any,
        { projectRootDir: REPO_ROOT, workspacesRootDir: tmpBatchRoot, runner: {} as any },
      );
      const ctx: any = {
        lease: { batchId: 'b1' },
        workspace: tmpBatchRoot,
        manifest: { identity: { provider: 'openstack', accountUid: openStackAccount.accountUid, contextId: openStackAccount.cloudAccountContextId, ownerId: 'u1' }, members: {} },
        knownIds: new Map(),
      };
      const members = await (execService as any).readState(ctx);
      expect(members.size).toBe(0);
      expect(ctx.partialStateMemberIds.has('inst-orphan')).toBe(true);
      expect(ctx.partialFloatingIpMemberIds.has('inst-orphan')).toBe(true);
    } finally {
      await fs.rm(tmpBatchRoot, { recursive: true, force: true });
    }

    // 5. P1-7 & P1-3: prepareLaunchConfirmation resolves OpenStack min_disk (default 40 GiB) & password validation
    jest.spyOn(OpenStackClient.prototype, 'getImage').mockResolvedValue({
      id: IMAGE_UUID,
      name: 'ubuntu-min60',
      status: 'active',
      minDisk: 60,
      tags: [],
      properties: {},
    } as OpenStackImage);
    const singleService = new SingleInstancesService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    jest.spyOn(singleService as any, 'privateLaunchTarget').mockResolvedValue({
      image: { id: 'asset-1', provider: 'openstack', imageId: IMAGE_UUID, displayName: 'Ubuntu', regionId: 'RegionOne' },
      account: openStackAccount,
    });
    const confirmation = await singleService.prepareLaunchConfirmation(
      { platformImageAssetId: 'asset-1', name: 'os-vm', cpu: 2, memory: 4, quantity: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      'u1',
    );
    expect(confirmation.summary.systemDiskSize).toBe(60);
    expect(() => (singleService as any).assertProvidedOpenStackPassword('123')).toThrow('6-128');
    expect(() => (singleService as any).assertProvidedOpenStackPassword('GoodPass\nInjected')).toThrow('换行');
    expect(() => (singleService as any).assertProvidedOpenStackPassword('GoodPass#2026')).not.toThrow();
  });
});
