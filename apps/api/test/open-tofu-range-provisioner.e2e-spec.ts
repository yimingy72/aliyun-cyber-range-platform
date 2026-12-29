import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as imageCapacity from '../src/admin/aliyun-image-capacity';
import * as zoneScheduler from '../src/provisioning/aliyun-zone-instance-scheduler';
import { DryRunRangeProvisioner } from '../src/provisioning/dry-run-range-provisioner';
import { resolvePreferredInstanceTypes } from '../src/provisioning/instance-type-catalog';
import {
  createRangeProvisionerFromEnv,
  OpenTofuRangeProvisioner,
} from '../src/provisioning/open-tofu-range-provisioner';
import type { RangeProvisionStepEvent } from '../src/provisioning/provisioning.types';
import { fixturePlan, persistSuccessfulApply } from './opentofu-state-fixture';

const testCreds = new Proxy<Record<string, { username: string; password: string }>>(
  {},
  { get: () => ({ username: 'root', password: 'RuntimePassword123!' }) },
);

const baseRuntimeConfig = {
  accessKeyId: 'db-ak',
  accessKeySecret: 'db-sk',
  defaultRegion: 'cn-hangzhou',
  defaultZoneId: 'cn-hangzhou-h',
};

const baseTopologySpec = {
  vpcCidr: '10.90.0.0/16',
  networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.90.10.0/24', isPublicEntry: true }],
  hosts: [{ key: 'dmz-entry', name: 'DMZ Entry', zoneKey: 'dmz', role: 'entry', privateIp: '10.90.10.10', exposePublic: true }],
  publicEntry: { hostKey: 'dmz-entry', protocols: [{ protocol: 'ssh', port: 22 }] },
};

async function createProvisionerHarness(opts: { env?: Record<string, string | undefined>; imageResolver?: any; instanceTypeResolver?: any } = {}) {
  const tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'open-tofu-prov-'));
  const moduleDir = path.join(tempRootDir, 'infra', 'module');
  const workspacesRootDir = path.join(tempRootDir, 'workspaces');
  await fs.mkdir(moduleDir, { recursive: true });
  await fs.mkdir(path.join(tempRootDir, 'infra/opentofu/modules/alicloud-vpc-single-ecs'), { recursive: true });

  const runner = {
    init: jest.fn().mockResolvedValue({ stdout: 'init ok', stderr: '' }),
    validate: jest.fn().mockResolvedValue({ stdout: 'validate ok', stderr: '' }),
    plan: jest.fn().mockResolvedValue({ stdout: 'plan ok', stderr: '' }),
    apply: jest.fn(persistSuccessfulApply),
    showPlan: jest.fn().mockResolvedValue(fixturePlan),
    output: jest.fn().mockResolvedValue({
      public_entry: { value: { host_role: 'dmz', public_ip: '1.1.1.1', private_ip: '10.90.10.10', ssh: 'ssh root@example.range' } },
      resource_summary: {
        value: {
          vpc_id: 'vpc-runtime', subnet_ids: { dmz: 'vsw-dmz' }, host_ids: { 'dmz-entry': 'i-dmz' },
          resolved_instance_type: 'ecs.c7.large', resolved_image_id: 'ubuntu_24_04_x64_20G_alibase_20260615.vhd',
        },
      },
    }),
    destroy: jest.fn(async (opts: { workspaceDir: string }) => {
      await fs.writeFile(path.join(opts.workspaceDir, 'terraform.tfstate'), JSON.stringify({ version: 4, lineage: 'test-lineage', serial: 2, resources: [] }));
      return { stdout: 'destroy ok', stderr: '' };
    }),
  };

  const provisioner = new OpenTofuRangeProvisioner({
    runner,
    projectRootDir: tempRootDir,
    workspacesRootDir,
    env: { OPENTOFU_INSTANCE_TYPE: 'ecs.c7.large', OPENTOFU_IMAGE_ID: 'ubuntu_24_04_x64_20G_alibase_20260615.vhd', ...opts.env },
    ...(opts.imageResolver ? { imageResolver: opts.imageResolver } : {}),
    ...(opts.instanceTypeResolver ? { availableInstanceTypeResolver: opts.instanceTypeResolver } : {}),
  });

  const readVars = async (instanceId: string) => {
    const dir = path.join(workspacesRootDir, instanceId);
    const files = await fs.readdir(dir);
    const name = files.find((f) => f.endsWith('.tfvars.json')) ?? 'range.auto.tfvars.json';
    return JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
  };

  return {
    tempRootDir,
    workspacesRootDir,
    runner,
    provisioner,
    readVars,
    cleanup: () => fs.rm(tempRootDir, { recursive: true, force: true }),
  };
}

describe('OpenTofuRangeProvisioner', () => {
  beforeEach(() =>
    jest.spyOn(imageCapacity, 'readAliyunImageSystemDisk').mockImplementation(async (_account, imageId) => ({
      imageId, minimumSystemDiskSize: 20, requestId: 'image-request',
    })),
  );
  afterEach(() => jest.restoreAllMocks());

  it('uses explicit runtime config, image disk floor, persisted passwords, skips image resolver on fixed imageId, and reports step events', async () => {
    jest.mocked(imageCapacity.readAliyunImageSystemDisk).mockResolvedValue({ imageId: 'img-1', minimumSystemDiskSize: 64, requestId: 'req-1' });
    const imageResolver = { resolve: jest.fn() };
    const h = await createProvisionerHarness({ imageResolver });
    try {
      const steps: RangeProvisionStepEvent[] = [];
      const res = await h.provisioner.create({
        rangeInstanceId: 'inst-runtime',
        templateModulePath: 'infra/module',
        allocatedCidr: null,
        runtimeCredentials: { 'dmz-entry': { username: 'root', password: 'PersistedPassword123!' } },
        runtimeConfig: baseRuntimeConfig,
        topologySpec: baseTopologySpec,
        reportStep: async (ev) => { steps.push(ev); },
      });

      const vars = await h.readVars('inst-runtime');
      expect(vars.zone_id).toBe('cn-hangzhou-h');
      expect(vars.hosts[0].system_disk_size).toBe(64);
      expect(vars.host_passwords['dmz-entry']).toBe('PersistedPassword123!');
      expect(imageResolver.resolve).not.toHaveBeenCalled();
      expect(h.runner.init).toHaveBeenCalledWith(expect.objectContaining({
        env: expect.objectContaining({ ALICLOUD_ACCESS_KEY: 'db-ak', ALICLOUD_SECRET_KEY: 'db-sk', ALICLOUD_REGION: 'cn-hangzhou' }),
      }));
      expect(steps.map((s) => s.stepName)).toEqual(expect.arrayContaining(['render_template', 'tofu_init', 'tofu_plan', 'tofu_apply', 'collect_outputs']));
      expect(res.resourceSummary.vpcId).toBe('vpc-runtime');

      // Update-style apply preserves existing state file written by initial create
      const stateFile = path.join(h.workspacesRootDir, 'inst-runtime', 'terraform.tfstate');
      expect(await fs.readFile(stateFile, 'utf8')).toBeTruthy();
      h.runner.showPlan.mockResolvedValueOnce({ format_version: '1.2', planned_values: { root_module: { resources: [{ mode: 'managed', address: 'terraform_data.fixture' }] } }, resource_changes: [] });
      await h.provisioner.create({
        rangeInstanceId: 'inst-runtime',
        templateModulePath: 'infra/module',
        allocatedCidr: '10.90.0.0/16',
        preserveWorkspaceState: true,
        runtimeCredentials: testCreds,
        runtimeConfig: baseRuntimeConfig,
        topologySpec: baseTopologySpec,
      });
      expect(await fs.readFile(stateFile, 'utf8')).toBeTruthy();

      // Destroy lifecycle
      await h.provisioner.destroy({ rangeInstanceId: 'inst-runtime', templateModulePath: 'infra/module', allocatedCidr: '10.90.0.0/16', runtimeConfig: baseRuntimeConfig, topologySpec: baseTopologySpec });
      expect(h.runner.destroy).toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  });

  it('renders single ECS module with existing network IDs, respects fixed & per-host compiled image/instanceType policies, and resolves auto instance types', async () => {
    const imageResolver = { resolve: jest.fn() };
    const instanceTypeResolver = jest.fn(async () => 'ecs.e-c1m2.large');
    const h = await createProvisionerHarness({ env: { OPENTOFU_INSTANCE_TYPE: 'auto' }, imageResolver, instanceTypeResolver });
    try {
      // Single-instance mode renders existing network IDs
      await h.provisioner.create({
        rangeInstanceId: 'single-1',
        instanceMode: 'single',
        templateModulePath: 'infra/opentofu/modules/alicloud-vpc-single-ecs',
        allocatedCidr: '10.200.0.0/16',
        runtimeCredentials: { 'single-host': { username: 'root', password: 'SinglePass123!' } },
        runtimeConfig: baseRuntimeConfig,
        singleInstanceConfig: {
          hostKey: 'single-host', hostName: 'single-host', imageId: 'm-single-1', cpu: 2, memory: 4, systemDiskSize: 40,
        } as any,
        singleNetworkProfile: {
          vpcId: 'vpc-existing', vpcCidr: '10.200.0.0/16', vswitchIds: ['vsw-existing'], vswitchCidrs: ['10.200.1.0/24'],
          securityGroupId: 'sg-existing', zoneId: 'cn-hangzhou-h',
        } as any,
      });
      const singleVars = await h.readVars('single-1');
      expect(singleVars).toMatchObject({ existing_vpc_id: 'vpc-existing', existing_vswitch_id: 'vsw-existing', existing_security_group_id: 'sg-existing', image_id: 'm-single-1' });
      expect(instanceTypeResolver).toHaveBeenCalled();

      // Compiled per-host fixed imageId & instanceType bypass runtime resolvers
      jest.spyOn(zoneScheduler, 'selectZoneAndHostInstanceTypes').mockResolvedValue({
        zoneId: 'cn-hangzhou-h',
        hostInstanceTypes: { web: 'ecs.c7.large', db: 'ecs.g7.large' },
        fallbackOccurred: false,
        attemptedZones: ['cn-hangzhou-h'],
      } as any);
      imageResolver.resolve.mockClear();
      instanceTypeResolver.mockClear();
      await h.provisioner.create({
        rangeInstanceId: 'multi-host-compiled',
        templateModulePath: 'infra/module',
        allocatedCidr: '10.91.0.0/16',
        runtimeCredentials: testCreds,
        runtimeConfig: baseRuntimeConfig,
        topologySpec: {
          vpcCidr: '10.91.0.0/16',
          networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.91.10.0/24', isPublicEntry: true }],
          hosts: [
            { key: 'web', name: 'Web', zoneKey: 'dmz', role: 'entry', privateIp: '10.91.10.10', exposePublic: true },
            { key: 'db', name: 'DB', zoneKey: 'dmz', role: 'target', privateIp: '10.91.10.20' },
          ],
          publicEntry: { hostKey: 'web', protocols: [{ protocol: 'ssh', port: 22 }] },
        },
        compiledProvisionSpec: {
          topology: { vpcCidr: '10.91.0.0/16', entryHostKey: 'web' },
          networkZones: [{ key: 'dmz', name: 'DMZ', purpose: 'public-entry', cidr: '10.91.10.0/24', isPublicEntry: true }],
          hosts: [
            { key: 'web', name: 'Web', zoneKey: 'dmz', role: 'entry', primaryPrivateIp: '10.91.10.10', imageId: 'm-webdistinct', imagePolicyKey: 'img-web', instanceTypePolicyKey: 'it-web', imageStrategy: { mode: 'fixed', imageId: 'm-webdistinct' } },
            { key: 'db', name: 'DB', zoneKey: 'dmz', role: 'target', primaryPrivateIp: '10.91.10.20', imageId: 'm-dbdistinct', imagePolicyKey: 'img-db', instanceTypePolicyKey: 'it-db', imageStrategy: { mode: 'fixed', imageId: 'm-dbdistinct' } },
          ],
          runtimeSelections: {
            imagePolicies: {
              'img-web': { key: 'img-web', mode: 'fixed', imageId: 'm-webdistinct' },
              'img-db': { key: 'img-db', mode: 'fixed', imageId: 'm-dbdistinct' },
            },
            instanceTypePolicies: {
              'it-web': { key: 'it-web', mode: 'fixed', instanceType: 'ecs.c7.large' },
              'it-db': { key: 'it-db', mode: 'fixed', instanceType: 'ecs.g7.large' },
            },
          },
        } as any,
        compiledSpec: {
          schemaVersion: '1.0.0',
          topology: { vpcCidr: '10.91.0.0/16', publicEntryHostKey: 'web', networkZoneKeys: ['dmz'], hostKeys: ['web', 'db'] },
          resources: [
            { id: 'web', type: 'host', provider: 'alibaba_cloud', config: { label: 'Web', zoneKey: 'dmz', role: 'entry', privateIp: '10.91.10.10', imageId: 'm-webdistinct', imageStrategy: { mode: 'fixed', imageId: 'm-webdistinct' }, instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.c7.large' } } },
            { id: 'db', type: 'host', provider: 'alibaba_cloud', config: { label: 'DB', zoneKey: 'dmz', role: 'target', privateIp: '10.91.10.20', imageId: 'm-dbdistinct', imageStrategy: { mode: 'fixed', imageId: 'm-dbdistinct' }, instanceTypeStrategy: { mode: 'fixed', instanceType: 'ecs.g7.large' } } },
          ],
        } as any,
      });
      const compiledVars = await h.readVars('multi-host-compiled');
      expect(compiledVars.hosts.map((x: any) => [x.key, x.image_id ?? compiledVars.host_image_ids?.[x.key], x.instance_type])).toEqual([
        ['web', 'm-webdistinct', 'ecs.c7.large'],
        ['db', 'm-dbdistinct', 'ecs.g7.large'],
      ]);
      expect(imageResolver.resolve).not.toHaveBeenCalled();
      expect(instanceTypeResolver).not.toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  });

  it('reports failed step stderr excerpts, strips proxy/unrelated parent env vars, orders economy-first instance types, and defaults to OpenTofu mode', async () => {
    expect(resolvePreferredInstanceTypes(2, 4)[0]).toMatch(/^ecs\.e-/);
    expect(createRangeProvisionerFromEnv({ env: {} })).toBeInstanceOf(OpenTofuRangeProvisioner);
    expect(createRangeProvisionerFromEnv({ env: { RANGE_PROVISIONER_MODE: 'dry-run' } })).toBeInstanceOf(DryRunRangeProvisioner);

    const h = await createProvisionerHarness({
      env: { HTTP_PROXY: 'http://proxy:8080', HTTPS_PROXY: 'http://proxy:8080', UNRELATED_SECRET_TOKEN: 'leaked' },
    });
    try {
      h.runner.plan.mockRejectedValueOnce(Object.assign(new Error('tofu plan failed'), { stderr: 'Error: InvalidZoneId detail' }));
      const steps: RangeProvisionStepEvent[] = [];
      await expect(
        h.provisioner.create({
          rangeInstanceId: 'inst-fail',
          templateModulePath: 'infra/module',
          allocatedCidr: '10.90.0.0/16',
          runtimeCredentials: testCreds,
          runtimeConfig: baseRuntimeConfig,
          topologySpec: baseTopologySpec,
          reportStep: async (ev) => { steps.push(ev); },
        }),
      ).rejects.toThrow();

      const runnerEnv = h.runner.init.mock.calls[0][0].env as Record<string, string | undefined>;
      expect(runnerEnv.HTTP_PROXY).toBeUndefined();
      expect(runnerEnv.HTTPS_PROXY).toBeUndefined();
      expect(runnerEnv.UNRELATED_SECRET_TOKEN).toBeUndefined();
      expect(steps.some((s) => s.stepName === 'tofu_plan' && s.status === 'failed' && `${s.message ?? ''} ${s.stderrExcerpt ?? ''}`.includes('InvalidZoneId'))).toBe(true);
    } finally {
      await h.cleanup();
    }
  });
});
