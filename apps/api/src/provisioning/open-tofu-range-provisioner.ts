import fs from 'node:fs/promises';
import path from 'node:path';
import { APPLY_PENDING_FILE, assertWorkspaceCanApply, readWorkspaceState, readPendingApplyEvidence, recordApplyPlan, completeApply, hasUnresolvedApply, assertDestroyComplete, assertPendingApplyAncestor, fileExists, type WorkspaceState } from './opentofu-state-evidence';
import { prepareOpenTofuProviderEnv, migrateAliCloudWorkspaceProvider } from './provider-mirror-publication';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { requestTencentCloud } from '../admin/tencent-cloud-client';
import { isAliyunRequestTimeout, sanitizeAliyunErrorCode } from '../admin/aliyun-error-code';
import { readAliyunImageSystemDisk } from '../admin/aliyun-image-capacity';
import { assertApprovedRangeUpdatePlan, assertRangeStateOwnership, assertRangeStateMatchesInventory, preserveDeployedRangeHostFacts } from './range-update-plan-safety';
import { createHostCloudReleaseDeadline, assertCloudReleaseDeadlineCanCreate, verifyCloudReleaseDeadlines, assertPlatformExpirationSupportsCloudDeadline } from './cloud-release-deadlines';
import { aliyunRangeHostAddress, createRangeResourceReceiptObserver } from './range-resource-creation-receipts';
import {
  isAliyunReadThrottlingCode,
  retryReadOnlyCloudRequest,
  runWithBoundedConcurrency,
} from './provision-perf.utils';

import {
  OpenTofuRunner,
  type OpenTofuInitOptions,
  type OpenTofuApplyOptions,
  type OpenTofuDestroyOptions,
  type OpenTofuCommandResult,
  type OpenTofuPlanOptions,
  type OpenTofuValidateOptions,
  type OpenTofuShowPlanOptions,
  type OpenTofuImportOptions,
  type OpenTofuWorkspaceCommandOptions,
} from '@aliyun-cyber-range/iac-runner';

import type {
  RangeRuntimeCredentials,
  RangeResourceSummary,
  RangeTemplateCompiledSpec,
  SingleInstanceConfig,
  SingleInstanceNetworkProfileRecord,
  HostCloudReleaseDeadline,
} from '../admin/admin.repository';
import { selectZoneAndHostInstanceTypes } from './aliyun-zone-instance-scheduler';
import { DryRunRangeProvisioner } from './dry-run-range-provisioner';
import { describeTencentResourceInventory } from '../admin/tencent-cloud-resources';
import { isOpenStackIdentifier } from '../admin/openstack-types';
import type { SystemCloudAccountContext } from '../admin/system-config.service';
import { renderTencentRangeVariables } from './renderers/tencent-cloud-range-renderer';
import type { CompiledContainerNode } from '@aliyun-cyber-range/scenario-runtime';
import {
  resolveRegistryPullHost,
  rewritePrivateRegistryImageRef,
} from '../container-runtime/registry-endpoint';
import { getCurrentCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { selectTencentHostInstanceTypes, assertTencentImagesAvailable } from './tencent-cloud-zone-instance-scheduler';
import {
  planRangeContainerHostPlacement,
  type ContainerHostFlavorTier,
} from '../container-runtime/container-host-placement-planner';
import type { ContainerHostPoolPersistenceService } from '../container-runtime/container-host-pool-persistence.service';
import type { ContainerHostPoolService } from '../container-runtime/container-host-pool.service';
import type {
  OpenStackContainerNetworkZoneSpec,
  OpenStackContainerNodeSpec,
  PrecreatedOpenTofuHostZonePort,
} from '../container-runtime/container-runtime.types';
import { renderOpenStackRangeVariables } from './renderers/openstack-range-renderer';
import {
  assertOpenStackImagesAvailable,
  assertOpenStackNetworkAndVolumeQuotas,
  createOpenStackClientForProvisioning,
  estimateOpenStackRangeQuotaDemand,
  probeOpenStackCinderAvailability,
  selectOpenStackHostFlavors,
} from './openstack-flavor-scheduler';
import { buildOpenStackRunnerEnv } from './openstack-runner-env';
import { preserveOpenStackHostUserData } from './openstack-user-data';
import { buildEnterpriseProvisionPlan, createResourceNamePrefix } from './enterprise-provision-plan';
import { resolvePreferredInstanceTypes } from './instance-type-catalog';
import { AlibabaCloudOpenTofuRenderer } from './renderers/alibaba-cloud-opentofu-renderer';
import { buildRootWrapperFiles } from './root-wrapper-template';
import { buildSingleInstanceRootWrapperFiles } from './single-instance-root-wrapper-template';
import {
  type ProvisioningAttemptedZoneSummary,
  type ProvisioningHostDnatEndpoint,
  type ProvisioningHostInventoryDetail,
  type ProvisioningResourceSummary,
  type RangeProvisionCreateInput,
  type RangeProvisionCreateResult,
  type RangeProvisionDestroyInput,
  type RangeProvisioner,
  type ResolvedProvisioningRuntimeConfig,
  type RangeProvisionStepReporter,
} from './provisioning.types';

type OpenTofuProvisionerEnv = Partial<
  Pick<
    NodeJS.ProcessEnv,
    | 'OPENSTACK_PROVIDER_ZIP_PATH'
    | 'OPENSTACK_PROVIDER_UNPACKED_MIRROR_ROOT'
    | 'TENCENTCLOUD_RANGE_NAT_EXECUTION_ENABLED'
    | 'TENCENTCLOUD_PROVIDER_ZIP_PATH'
    | 'TENCENTCLOUD_PROVIDER_UNPACKED_MIRROR_ROOT'
    | 'TENCENTCLOUD_SYSTEM_DISK_TYPE'
    | 'ALICLOUD_ACCESS_KEY'
    | 'ALICLOUD_SECRET_KEY'
    | 'ALICLOUD_REGION'
    | 'ALICLOUD_ZONE_ID'
    | 'ALICLOUD_DNS_SKIP_IMAGE_OS_CHECK'
    | 'ALICLOUD_IMAGE_ID'
    | 'ALICLOUD_IMAGE_ID_PREFERENCES'
    | 'ALICLOUD_INSTANCE_TYPE'
    | 'ALICLOUD_INSTANCE_TYPE_PREFERENCES'
    | 'ALICLOUD_PROVIDER_ZIP_PATH'
    | 'OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT'
    | 'RANGE_PROVISIONER_MODE'
    | 'OPENTOFU_BINARY'
    | 'OPENTOFU_PARALLELISM'
    | 'OPENTOFU_RANGE_PARALLELISM'
    | 'OPENTOFU_WORKSPACES_ROOT'
    | 'PATH'
    | 'TF_CLI_CONFIG_FILE'
    | 'OPENTOFU_INSTANCE_TYPE'
    | 'OPENTOFU_INSTANCE_TYPE_PREFERENCES'
    | 'OPENTOFU_IMAGE_ID'
    | 'OPENTOFU_IMAGE_ID_PREFERENCES'
    | 'OPENTOFU_ALLOWED_INGRESS_CIDR'
    | 'OPENTOFU_SYSTEM_DISK_CATEGORY'
    | 'OPENTOFU_SYSTEM_DISK_SIZE'
    | 'OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT'
    | 'OPENTOFU_PASSTHROUGH_PROXY'
    | 'HTTPS_PROXY'
    | 'HTTP_PROXY'
    | 'ALL_PROXY'
    | 'https_proxy'
    | 'http_proxy'
    | 'all_proxy'
    | 'NO_PROXY'
    | 'no_proxy'
  >
>;

type OpenTofuOutputValue<T> = {
  value: T;
};

type OpenTofuOutputs = {
  hosts?: OpenTofuOutputValue<
    Record<
      string,
      {
        instance_id?: string;
        name?: string;
        primary_private_ip?: string | null;
        private_ips?: string[];
        public_ip?: string | null;
        floating_ip_id?: string | null;
        floating_ip_address?: string | null;
        dnat_endpoints?: Array<{
          key?: string;
          port_forwarding_id?: string;
          eip_key?: string;
          floating_ip_id?: string;
          external_ip?: string;
          external_port?: number;
          internal_port_id?: string;
          internal_ip_address?: string;
          internal_port?: number;
          protocol?: string;
        }>;
      }
    >
  >;
  public_entry?: OpenTofuOutputValue<{
    host_role?: string;
    public_ip?: string | null;
    private_ip?: string | null;
    ssh?: string | null;
    url?: string;
    dnat_endpoints?: Array<{
      key?: string;
      external_ip?: string;
      external_port?: number;
      internal_port?: number;
      protocol?: string;
    }>;
  }>;
  reserved_port_ids?: OpenTofuOutputValue<Record<string, string>>;
  container_host_ports?: OpenTofuOutputValue<
    Record<
      string,
      {
        port_id?: string;
        host_slot_key?: string;
        zone_key?: string;
        network_id?: string;
        subnet_id?: string;
        mac_address?: string;
        security_group_id?: string;
        allowed_address_pairs?: string[];
      }
    >
  >;
  container_dnat_endpoints?: OpenTofuOutputValue<
    Array<{
      key?: string;
      reserved_port_key?: string;
      external_ip?: string;
      external_port?: number;
      internal_ip_address?: string;
      internal_port?: number;
      protocol?: string;
    }>
  >;
  resource_summary?: OpenTofuOutputValue<{
    vpc_id?: string;
    network_ids?: Record<string, string>;
    route_table_ids?: Record<string, string>;
    subnet_ids?: Record<string, string>;
    router_id?: string | null;
    external_router_id?: string | null;
    internal_router_id?: string | null;
    network_acl_ids?: Record<string, string>;
    security_group_ids?: Record<string, string>;
    port_ids?: Record<string, string>;
    host_ids?: Record<string, string>;
    secondary_network_interface_ids?: Record<string, string>;
    nat_gateway_ids?: Record<string, string>;
    snat_entry_ids?: Record<string, string>;
    dnat_entry_ids?: Record<string, string>;
    eip_allocation_id?: string;
    eip_allocation_ids?: Record<string, string>;
    floating_ip_ids?: Record<string, string>;
    bootstrap_host_keys?: string[];
    runtime_selections?: Record<string, unknown>;
    selected_zone_id?: string;
    attempted_zones?: Array<{
      zone_id?: string;
      can_create_all_hosts?: boolean;
      estimated_total_price?: number | null;
      reason?: string;
    }>;
    resolved_instance_type?: string;
    resolved_image_id?: string;
    resolved_image_ids?: Record<string, string>;
  }>;
};

type OpenTofuRunnerLike = {
  init(options: OpenTofuInitOptions): Promise<OpenTofuCommandResult>;
  validate(options: OpenTofuValidateOptions): Promise<OpenTofuCommandResult>;
  plan(options: OpenTofuPlanOptions): Promise<OpenTofuCommandResult>;
  apply(options: OpenTofuApplyOptions): Promise<OpenTofuCommandResult>;
  output<T>(options: OpenTofuWorkspaceCommandOptions): Promise<T>;
  destroy(options: OpenTofuDestroyOptions): Promise<OpenTofuCommandResult>;
  importResource?(options: OpenTofuImportOptions): Promise<OpenTofuCommandResult>;
  showPlan<T>(options: OpenTofuShowPlanOptions): Promise<T>;
};

type OpenTofuRangeProvisionerOptions = {
  runner?: OpenTofuRunnerLike;
  projectRootDir?: string;
  workspacesRootDir?: string;
  env?: OpenTofuProvisionerEnv;
  enableZoneScheduling?: boolean;
  availableInstanceTypeResolver?: AvailableInstanceTypeResolver;
  availableImageIdResolver?: AvailableImageIdResolver;
  containerPool?: ContainerHostPoolService;
  containerPersistence?: ContainerHostPoolPersistenceService;
};

type CreateRangeProvisionerFromEnvOptions = OpenTofuRangeProvisionerOptions;

type PreparedWorkspace = {
  workspaceDir: string;
  planFilePath: string;
  outputsFilePath: string;
  varsFilePath: string;
  runnerEnv: NodeJS.ProcessEnv;
  cleanupRunnerEnv?: () => Promise<void>;
  hasPriorState: boolean;
  priorState?: WorkspaceState;
  priorVariables?: Record<string, any>;
  renderedVariables?: Record<string, any>;
};

const DEFAULT_OPENTOFU_RANGE_PARALLELISM = 12;
const MAX_OPENTOFU_RANGE_PARALLELISM = 32;

export function resolveOpenTofuRangeParallelism(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = (message) => console.warn(message),
): number {
  const candidates: Array<{ name: 'OPENTOFU_RANGE_PARALLELISM' | 'OPENTOFU_PARALLELISM'; raw: string | undefined }> = [
    { name: 'OPENTOFU_RANGE_PARALLELISM', raw: env.OPENTOFU_RANGE_PARALLELISM },
    { name: 'OPENTOFU_PARALLELISM', raw: env.OPENTOFU_PARALLELISM },
  ];
  for (const { name, raw } of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_OPENTOFU_RANGE_PARALLELISM) {
        return parsed;
      }
    }
    warn(
      `[OpenTofuRangeProvisioner] Ignoring invalid ${name}=${JSON.stringify(trimmed)} (expected integer 1..${MAX_OPENTOFU_RANGE_PARALLELISM}).`,
    );
  }
  return DEFAULT_OPENTOFU_RANGE_PARALLELISM;
}

type AvailableInstanceTypeResolverInput = {
  accessKey: string;
  secretKey: string;
  regionId: string;
  zoneId: string;
  systemDiskCategory?: string;
  preferredInstanceTypes: string[];
  strictPreferredInstanceTypes?: boolean;
};

type AvailableInstanceTypeResolver = (
  input: AvailableInstanceTypeResolverInput,
) => Promise<string>;

type AvailableImageIdResolverInput = {
  accessKey: string;
  secretKey: string;
  regionId: string;
  requestedImageId?: string;
  preferredImageIds: string[];
};

type AvailableImageIdResolver = (input: AvailableImageIdResolverInput) => Promise<string>;

type HostInstanceResolutionHint = {
  instanceTypePolicyKey?: string;
  requestedCpu?: number;
  requestedMemoryGiB?: number;
  requestedSystemDiskGiB?: number;
  finalInstanceType?: string;
  finalImageId?: string;
  instanceTypeStrategy?: {
    mode?: string;
    instanceType?: string;
    preferredInstanceTypes: string[];
  };
};

const DEFAULT_WORKSPACES_ROOT = '.local/opentofu-workspaces';
const APPLY_STARTED_FILE = APPLY_PENDING_FILE;
const WORKSPACE_STATE_FILES = ['terraform.tfstate', 'terraform.tfstate.backup', 'errored.tfstate'];
const DESTROY_PLACEHOLDER_PASSWORD = 'DestroyOnly123!';

const DEFAULT_AUTO_INSTANCE_TYPE_PREFERENCES = [
  'ecs.u1-c1m2.large',
  'ecs.e-c1m2.large',
  'ecs.t6-c1m2.large',
  'ecs.c6t.large',
  'ecs.hfc6.large',
  'ecs.sn1ne.large',
  'ecs.sn1.medium',
  'ecs.n1.medium',
  'ecs.c7.large',
  'ecs.g7.large',
  'ecs.c6.large',
  'ecs.g6.large',
];
const DEFAULT_AUTO_IMAGE_ID_PREFERENCES = [
  'ubuntu_24_04_x64_20G_alibase_20260615.vhd',
  'ubuntu_22_04_x64_20G_alibase_20260615.vhd',
  'debian_12_14_x64_20G_alibase_20260609.vhd',
  'centos_stream_9_x64_20G_alibase_20260616.vhd',
];
const PROXY_ENV_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;
const RUNNER_ENV_KEYS = ['PATH', 'TF_CLI_CONFIG_FILE'] as const;
const ALICLOUD_RPC_FORMAT = 'JSON';
const ALICLOUD_RPC_SIGNATURE_METHOD = 'HMAC-SHA1';
const ALICLOUD_RPC_SIGNATURE_VERSION = '1.0';
const ALICLOUD_RPC_API_VERSION = '2014-05-26';

export function createRangeProvisionerFromEnv(
  options: CreateRangeProvisionerFromEnvOptions = {},
): RangeProvisioner {
  const env = options.env ?? process.env;
  const mode = env.RANGE_PROVISIONER_MODE ?? 'opentofu';

  if (mode === 'dry-run') {
    return new DryRunRangeProvisioner();
  }

  if (mode === 'opentofu') {
    return new OpenTofuRangeProvisioner(options);
  }

  throw new Error(`Unsupported RANGE_PROVISIONER_MODE: ${mode}`);
}

export class OpenTofuRangeProvisioner implements RangeProvisioner {
  readonly mode = 'opentofu' as const;
  private readonly runner: OpenTofuRunnerLike;
  private readonly projectRootDir: string;
  private readonly workspacesRootDir: string;
  private readonly env: OpenTofuProvisionerEnv;
  private readonly enableZoneScheduling: boolean;
  private readonly availableInstanceTypeResolver: AvailableInstanceTypeResolver;
  private readonly availableImageIdResolver: AvailableImageIdResolver;
  private readonly renderer: AlibabaCloudOpenTofuRenderer;
  private readonly containerPool?: ContainerHostPoolService;
  private readonly containerPersistence?: ContainerHostPoolPersistenceService;

  constructor(options: OpenTofuRangeProvisionerOptions = {}) {
    this.env = {
      ...process.env,
      ...options.env,
    };
    this.projectRootDir = options.projectRootDir ?? process.cwd();
    this.workspacesRootDir = resolveWorkspaceRootDir({
      projectRootDir: this.projectRootDir,
      workspacesRootDir: options.workspacesRootDir,
      env: this.env,
    });
    this.enableZoneScheduling = options.enableZoneScheduling ?? true;
    const rangeParallelism = resolveOpenTofuRangeParallelism(this.env);
    this.runner =
      options.runner ??
      new OpenTofuRunner({
        binaryPath: this.env.OPENTOFU_BINARY || 'tofu',
        parallelism: rangeParallelism,
      });
    this.availableInstanceTypeResolver =
      options.availableInstanceTypeResolver ?? resolveAvailableAliyunInstanceType;
    this.availableImageIdResolver =
      options.availableImageIdResolver ?? resolveAvailableAliyunImageId;
    this.renderer = new AlibabaCloudOpenTofuRenderer();
    this.containerPool = options.containerPool;
    this.containerPersistence = options.containerPersistence;
  }

  private resolveContainerHostFlavorTiers(): ContainerHostFlavorTier[] {
    const rawJson = process.env.OPENSTACK_CONTAINER_FLAVOR_TIERS_JSON?.trim();
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed as ContainerHostFlavorTier[];
        }
      } catch {
        // Fall back to default single tier.
      }
    }
    const maxCpu = Number.parseFloat(process.env.OPENSTACK_CONTAINER_HOST_MAX_VCPUS ?? '2') || 2;
    const maxMem = Number.parseInt(process.env.OPENSTACK_CONTAINER_HOST_MAX_MEMORY_MB ?? '4096', 10) || 4096;
    const maxDisk = Number.parseInt(process.env.OPENSTACK_CONTAINER_HOST_MAX_DISK_GB ?? '40', 10) || 40;
    return [
      {
        tierKey: 'default',
        flavorName: process.env.OPENSTACK_CONTAINER_FLAVOR_NAME?.trim() || 'cr.2c4g',
        vcpus: maxCpu,
        memoryMb: maxMem,
        diskGb: maxDisk,
      },
    ];
  }

  private resolveContainerRegistryAuth() {
    const username = process.env.OPENSTACK_REGISTRY_USERNAME?.trim();
    const password = process.env.OPENSTACK_REGISTRY_PASSWORD?.trim();
    const serveraddress = resolveRegistryPullHost();
    if (!username || !password || !serveraddress) return undefined;
    return { username, password, serveraddress };
  }

  private resolveCurrentWorkspaceId(billingTags?: Record<string, string>): string | null {
    const scope = getCurrentCloudWorkspaceScope();
    if (scope && !('system' in scope) && scope.cloudWorkspaceId) {
      return scope.cloudWorkspaceId;
    }
    return billingTags?.CloudWorkspaceId?.trim() || null;
  }

  private readCompiledContainers(compiledProvisionSpec?: Record<string, unknown> | null): CompiledContainerNode[] {
    const raw = compiledProvisionSpec?.containers;
    if (!Array.isArray(raw)) return [];
    return (raw as Array<CompiledContainerNode & Record<string, unknown>>).map((entry) => {
      const sanitizedPorts = Array.isArray(entry.ports)
        ? entry.ports.map((p) => ({
            containerPort: p.containerPort,
            ...(p.protocol ? { protocol: p.protocol } : {}),
          }))
        : undefined;
      return {
        ...entry,
        ...(sanitizedPorts ? { ports: sanitizedPorts } : {}),
        bindMounts: undefined,
        devices: undefined,
        hostNetwork: undefined,
        hostPid: undefined,
        hostIpc: undefined,
        capabilitiesDrop: undefined,
      } as CompiledContainerNode;
    });
  }

  async renderSingleInstanceWorkspace(input: {
    rangeInstanceId: string;
    runtimeCredentials?: RangeRuntimeCredentials;
    singleInstanceConfig: SingleInstanceConfig;
    singleNetworkProfile: SingleInstanceNetworkProfileRecord;
    billingTags?: Record<string, string>;
  }) {
    return {
      files: await this.buildSingleInstanceWorkspaceFiles({
        moduleSource: 'infra/opentofu/modules/alicloud-vpc-single-ecs',
        ...input,
      }),
    };
  }

  async create(input: RangeProvisionCreateInput): Promise<RangeProvisionCreateResult> {
    if (input.runtimeConfig?.provider === 'tencent_cloud' && input.instanceMode === 'single') throw new Error('Tencent single instances must use the frozen batch executor');
    if (input.runtimeConfig?.provider === 'openstack' && input.instanceMode === 'single') throw new Error('OpenStack single instances must use the frozen batch executor');
    const plan =
      input.instanceMode === 'single'
        ? null
        : buildEnterpriseProvisionPlan({
            rangeInstanceId: input.rangeInstanceId,
            templateModulePath: input.templateModulePath,
            topologySpec: input.topologySpec,
            compiledProvisionSpec: input.compiledProvisionSpec,
            compiledSpec: input.compiledSpec,
            allocatedCidr: input.allocatedCidr,
          });

    const workspace = await runProvisionStep(input.reportStep, 'render_template', async () => {
      const preparedWorkspace = await this.prepareWorkspace(input, {
        preserveWorkspaceState: input.preserveWorkspaceState === true,
        requireRuntimePasswords: true,
      });

      return {
        result: preparedWorkspace,
        message: `Rendered OpenTofu workspace at ${preparedWorkspace.workspaceDir}`,
      };
    });

    try {
      await runProvisionStep(input.reportStep, 'tofu_init', async () => {
        const command = await this.runner.init({
          workspaceDir: workspace.workspaceDir,
          signal: input.signal,
          env: workspace.runnerEnv,
          upgrade: true,
        });

        return {
          result: command,
          message: 'OpenTofu init completed.',
          stdoutExcerpt: command.stdout,
          stderrExcerpt: command.stderr,
        };
      });
      const isFreshCreate = !input.preserveWorkspaceState && !workspace.hasPriorState;
      const vmResourceTypes = ['alicloud_instance', 'tencentcloud_instance', 'openstack_compute_instance_v2'];
      await runProvisionStep(input.reportStep, 'tofu_plan', async () => {
        const command = await this.runner.plan({
          workspaceDir: workspace.workspaceDir,
          signal: input.signal,
          env: workspace.runnerEnv,
          planFilePath: workspace.planFilePath,
          varsFilePath: workspace.varsFilePath,
          ...(isFreshCreate ? { refresh: false } : {}),
        });

        return {
          result: command,
          message: 'OpenTofu plan completed.',
          stdoutExcerpt: command.stdout,
          stderrExcerpt: command.stderr,
        };
      });
      const compiledContainers = this.readCompiledContainers(input.compiledProvisionSpec);
      const containerCloudWorkspaceId = this.resolveCurrentWorkspaceId(input.billingTags);
      const containerRegistryPullHost =
        ((input.runtimeConfig as { providerConfig?: { containerRegistry?: { pullHost?: string } } } | undefined)
          ?.providerConfig?.containerRegistry?.pullHost?.trim()) ||
        resolveRegistryPullHost();
      const buildContainerFingerprint = (spec: {
        nodeKey?: unknown;
        zoneKey?: unknown;
        fixedIp?: unknown;
        image?: unknown;
        cpuLimit?: unknown;
        memoryLimitMb?: unknown;
        diskQuotaGb?: unknown;
        privileged?: unknown;
        capabilitiesAdd?: unknown;
        command?: unknown;
        entrypoint?: unknown;
        env?: unknown;
        ports?: unknown;
        externalAccess?: unknown;
        publicAccess?: unknown;
      }): string => {
        const normalizedImage =
          typeof spec.image === 'string' && spec.image.trim()
            ? rewritePrivateRegistryImageRef(spec.image.trim(), { pullHost: containerRegistryPullHost })
            : '';
        const caps = Array.isArray(spec.capabilitiesAdd)
          ? [...spec.capabilitiesAdd.map((c) => String(c).trim()).filter(Boolean)].sort()
          : [];
        const envEntries =
          spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)
            ? Object.entries(spec.env as Record<string, unknown>)
                .map(([k, v]) => [k, String(v ?? '')] as const)
                .sort(([a], [b]) => a.localeCompare(b))
            : [];
        const ports = Array.isArray(spec.ports)
          ? spec.ports
              .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
              .map((p) => ({
                containerPort: Number(p.containerPort ?? 0),
                protocol: String(p.protocol ?? 'tcp').toLowerCase(),
              }))
              .sort((a, b) => a.containerPort - b.containerPort || a.protocol.localeCompare(b.protocol))
          : [];
        const ext =
          spec.externalAccess && typeof spec.externalAccess === 'object'
            ? (spec.externalAccess as Record<string, unknown>)
            : undefined;
        const pub =
          spec.publicAccess && typeof spec.publicAccess === 'object'
            ? (spec.publicAccess as Record<string, unknown>)
            : undefined;
        let externalSig: { mode: string; targetPort: number } | null = null;
        if (ext?.mode === 'http_proxy') {
          externalSig = { mode: 'http_proxy', targetPort: Number(ext.targetPort ?? ports[0]?.containerPort ?? 80) };
        } else if (pub?.mode === 'http_proxy') {
          externalSig = {
            mode: 'http_proxy',
            targetPort: Number(pub.containerPort ?? ports[0]?.containerPort ?? 80),
          };
        }
        const canonical = {
          nodeKey: String(spec.nodeKey ?? ''),
          zoneKey: String(spec.zoneKey ?? ''),
          fixedIp: String(spec.fixedIp ?? ''),
          image: normalizedImage,
          cpuLimit: Number(spec.cpuLimit ?? 1),
          memoryLimitMb: Number(spec.memoryLimitMb ?? 512),
          diskQuotaGb: spec.diskQuotaGb !== undefined && spec.diskQuotaGb !== null ? Number(spec.diskQuotaGb) : null,
          privileged: spec.privileged === true,
          capabilitiesAdd: caps,
          command: Array.isArray(spec.command) ? spec.command.map((v) => String(v)) : null,
          entrypoint: Array.isArray(spec.entrypoint) ? spec.entrypoint.map((v) => String(v)) : null,
          env: envEntries,
          ports,
          externalAccess: externalSig,
        };
        return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
      };
      let shouldDeployContainers = compiledContainers.length > 0;
      let preApplyContainersCleaned = false;
      await runProvisionStep(input.reportStep, 'tofu_apply', async () => {
        let planned = await this.runner.showPlan({ workspaceDir: workspace.workspaceDir,
          signal: input.signal, env: workspace.runnerEnv, planFilePath: workspace.planFilePath });
        if (input.instanceMode !== 'single' && workspace.priorState?.instances.some(resource => vmResourceTypes.includes(resource.type))) {
          assertApprovedRangeUpdatePlan({ plan: planned, state: workspace.priorState, priorVariables: workspace.priorVariables!,
            nextVariables: workspace.renderedVariables!, approval: input.changeApproval!, account: input.runtimeConfig!, rangeInstanceId: input.rangeInstanceId, billingTags: input.billingTags, knownResourceSummary: input.knownResourceSummary });
        }
        if (input.instanceMode !== 'single' && input.expiresAt) {
          const originalState = workspace.priorState;
          const variables = workspace.renderedVariables!;
          const deployed = new Set(originalState?.instances.filter(resource => vmResourceTypes.includes(resource.type)).map(resource => resourceInstanceKey(resource.address)) ?? []);
          const added = variables.hosts.filter((host: any) => !deployed.has(host.key));
          if (added.length) {
            assertPlatformExpirationSupportsCloudDeadline(input.runtimeConfig?.provider ?? 'alibaba_cloud', input.expiresAt);
            if (Date.parse(input.expiresAt) <= Date.now()) throw new Error('Range expired before network preparation');
            if (input.runtimeConfig?.provider !== 'openstack') {
              const targets = networkPreparationTargets(planned);
              if (targets.length) {
                await runProvisionStep(input.reportStep, 'prepare_host_network', async () => {
                  const networkPlanPath = path.join(workspace.workspaceDir, 'host-network.tfplan');
                  await this.runner.plan({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv,
                    planFilePath: networkPlanPath, varsFilePath: workspace.varsFilePath, targets,
                    ...(isFreshCreate ? { refresh: false } : {}) });
                  const networkPlan = await this.runner.showPlan({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, planFilePath: networkPlanPath });
                  assertNetworkPreparationPlan(networkPlan, planned);
                  await input.onApplyStart?.();
                  const beforeState = input.onResourceCreated ? await readWorkspaceState(workspace.workspaceDir) : null;
                  await recordApplyPlan(workspace.workspaceDir, networkPlan, input.billingTags?.PlatformCreateJobId, 'targeted');
                  const command = await this.applyWithCreationReceipts(input, workspace, networkPlanPath, networkPlan, beforeState);
                  await completeApply(workspace.workspaceDir);
                  return { result: command, message: 'New host network resources are ready.', stdoutExcerpt: command.stdout, stderrExcerpt: command.stderr };
                });
              }
              const deadlines = await this.freezeHostDeadlines(input, workspace, added.map((host: any) => host.key));
              for (const host of added) {
                const deadline = deadlines[host.key];
                assertCloudReleaseDeadlineCanCreate(deadline);
                if (input.runtimeConfig?.provider === 'tencent_cloud') {
                  host.terminate_at = deadline.cloudReleaseAt;
                  const frozen = Object.fromEntries(['image_id','instance_type','private_ip','zone_key','system_disk_type','system_disk_size','terminate_at'].map(key => [key, host[key]]));
                  host.creation_intent_id = createHash('sha256').update(JSON.stringify(['tencent_cloud',input.runtimeConfig.cloudAccountContextId,input.runtimeConfig.accountUid,input.runtimeConfig.defaultRegion,input.runtimeConfig.defaultZoneId,input.rangeInstanceId,deadline.sourceProvisionJobId,host.key,frozen])).digest('hex').slice(0,32);
                } else host.auto_release_time = deadline.cloudReleaseAt;
              }
              await fs.writeFile(workspace.varsFilePath, `${JSON.stringify(variables, null, 2)}\n`, { mode: 0o600 });
              // On a fresh create, network-apply just wrote exact state seconds ago; skip redundant cloud refresh of all network resources.
              await this.runner.plan({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv,
                planFilePath: workspace.planFilePath, varsFilePath: workspace.varsFilePath,
                ...(isFreshCreate ? { refresh: false } : {}) });
              planned = await this.runner.showPlan({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, planFilePath: workspace.planFilePath });
              if (originalState?.instances.some(resource => vmResourceTypes.includes(resource.type))) {
                const preparedState = (await readWorkspaceState(workspace.workspaceDir, true))!;
                const preparedInventory = await this.inspectResources(input);
                assertApprovedRangeUpdatePlan({ plan: planned, state: preparedState,
                  priorVariables: preparedNetworkVariables(workspace.priorVariables!, variables), nextVariables: variables,
                  approval: input.changeApproval!, account: input.runtimeConfig!, rangeInstanceId: input.rangeInstanceId, billingTags: input.billingTags,
                  knownResourceSummary: { ...input.knownResourceSummary!, ...preparedInventory, executionContext: input.knownResourceSummary!.executionContext } });
              }
              for (const host of added) assertCloudReleaseDeadlineCanCreate(deadlines[host.key]);
            }
          }
        }
        if (
          input.runtimeConfig?.provider === 'openstack' &&
          input.preserveWorkspaceState === true &&
          this.containerPersistence &&
          containerCloudWorkspaceId
        ) {
          const existingLeases = (
            await this.containerPersistence
              .listLeases(containerCloudWorkspaceId, { includeReleased: false })
              .catch(() => [])
          ).filter((l) => l.instanceId === input.rangeInstanceId && l.leaseKind === 'range_hybrid');

          if (existingLeases.length > 0) {
            const desiredSignature = compiledContainers
              .map((c) => {
                const extra = c as CompiledContainerNode & {
                  publicAccess?: OpenStackContainerNodeSpec['publicAccess'];
                };
                return buildContainerFingerprint({
                  nodeKey: c.key,
                  zoneKey: c.zoneKey,
                  fixedIp: c.fixedIp,
                  image: c.image,
                  cpuLimit: c.cpuLimit,
                  memoryLimitMb: c.memoryLimitMb,
                  diskQuotaGb: c.diskQuotaGb,
                  privileged: c.privileged,
                  capabilitiesAdd: c.capabilitiesAdd,
                  command: c.command,
                  entrypoint: c.entrypoint,
                  env: c.env,
                  ports: c.ports,
                  publicAccess: extra.publicAccess,
                });
              })
              .sort()
              .join(';');
            const existingSignature = existingLeases
              .flatMap((l) =>
                Array.isArray(l.deploymentDetails.deployments)
                  ? (l.deploymentDetails.deployments as Array<Record<string, unknown>>)
                  : [],
              )
              .map((d) =>
                typeof d.specFingerprint === 'string' && d.specFingerprint.trim()
                  ? d.specFingerprint.trim()
                  : buildContainerFingerprint(d),
              )
              .sort()
              .join(';');

            if (compiledContainers.length > 0 && existingSignature && existingSignature === desiredSignature) {
              // Container topology is unchanged during range update; reuse existing active leases without touching container hosts.
              shouldDeployContainers = false;
            } else {
              // Container topology changed or all containers were removed during update:
              // detach Neutron container_host_ports and release old container leases BEFORE `tofu apply`
              // while preserving VM/DNAT port mappings (`preserveVmPortMappings: true`).
              if (typeof this.containerPersistence.hydrateLeaseIntoPool === 'function') {
                await this.containerPersistence
                  .hydrateLeaseIntoPool(containerCloudWorkspaceId, input.rangeInstanceId)
                  .catch(() => false);
              }
              const hosts =
                typeof this.containerPersistence.listHostNodes === 'function'
                  ? await this.containerPersistence.listHostNodes(containerCloudWorkspaceId).catch(() => [])
                  : [];
              const leasedHosts = hosts.filter(
                (h) =>
                  h.leasedRangeInstanceId === input.rangeInstanceId ||
                  existingLeases.some((l) => l.hostKey === h.hostKey),
              );
              const preApplyResources = leasedHosts.flatMap((h) => [
                ...h.attachedPortIds.map((portId) => ({
                  type: 'openstack_port',
                  id: portId,
                  containerPortKind: 'container_host_port',
                  containerHostPoolId: h.poolId,
                  attachedInstanceId: h.novaServerId,
                })),
                {
                  type: 'openstack_server',
                  id: h.novaServerId,
                  containerPortKind: null,
                  containerHostPoolId: h.poolId,
                  attachedInstanceId: null,
                },
              ]);
              await this.containerPersistence.cleanupRangeContainers({
                rangeInstanceId: input.rangeInstanceId,
                cloudWorkspaceId: containerCloudWorkspaceId,
                account: input.runtimeConfig as unknown as Parameters<
                  ContainerHostPoolPersistenceService['cleanupRangeContainers']
                >[0]['account'],
                preserveVmPortMappings: true,
                resources: preApplyResources,
              });
              preApplyContainersCleaned = true;
              shouldDeployContainers = compiledContainers.length > 0;
            }
          }
        }
        await input.onApplyStart?.();
        const beforeState = input.onResourceCreated ? await readWorkspaceState(workspace.workspaceDir) : null;
        await recordApplyPlan(workspace.workspaceDir, planned,input.billingTags?.PlatformCreateJobId);
        const command = await this.applyWithCreationReceipts(input, workspace, workspace.planFilePath, planned, beforeState);

        await completeApply(workspace.workspaceDir);
        return {
          result: command,
          message: 'OpenTofu apply completed.',
          stdoutExcerpt: command.stdout,
          stderrExcerpt: command.stderr,
        };
      });

      const outputs = await runProvisionStep(input.reportStep, 'collect_outputs', async () => {
        const collectedOutputs = await this.runner.output<OpenTofuOutputs>({
          workspaceDir: workspace.workspaceDir,
          signal: input.signal,
          env: workspace.runnerEnv,
        });

        const collectedResourceSummary = readOutputValue(collectedOutputs.resource_summary);
        const collectOutputTags = [
          collectedResourceSummary?.resolved_instance_type
            ? `instanceType=${collectedResourceSummary.resolved_instance_type}`
            : null,
          collectedResourceSummary?.resolved_image_id ? `imageId=${collectedResourceSummary.resolved_image_id}` : null,
          collectedResourceSummary?.snat_entry_ids
            ? `snat=${Object.keys(collectedResourceSummary.snat_entry_ids).join(',')}`
            : null,
          collectedResourceSummary?.dnat_entry_ids
            ? `dnat=${Object.keys(collectedResourceSummary.dnat_entry_ids).join(',')}`
            : null,
        ].filter((value): value is string => Boolean(value));

        await fs.writeFile(
          workspace.outputsFilePath,
          `${JSON.stringify(collectedOutputs, null, 2)}\n`,
          'utf8',
        );

        return {
          result: collectedOutputs,
          message: `Collected OpenTofu outputs into ${workspace.outputsFilePath}${collectOutputTags.length > 0 ? ` (${collectOutputTags.join(' | ')})` : ''}`,
        };
      });

      const publicEntry = readOutputValue(outputs.public_entry);
      const resourceSummary = readOutputValue(outputs.resource_summary);
      const rawHostsOutput = readOutputValue(outputs.hosts);
      const stateResources = await this.inspectResources(input);
      const mergeIds = (outputs: Record<string, string> | null | undefined, state: Record<string, string> | null | undefined) => {
        for (const [key, id] of Object.entries(state ?? {})) {
          if (outputs?.[key] && outputs[key] !== id) throw new Error('OpenTofu outputs conflict with persisted resource identity');
        }
        return outputs || state ? { ...outputs, ...state } : null;
      };
      if (resourceSummary?.vpc_id && stateResources?.vpcId && resourceSummary.vpc_id !== stateResources.vpcId && input.runtimeConfig?.provider !== 'openstack')
        throw new Error('OpenTofu outputs conflict with persisted VPC identity');
      const routeTableIds = mergeIds(resourceSummary?.route_table_ids, stateResources?.routeTableIds);

      const hostDetails: Record<string, ProvisioningHostInventoryDetail> | null = rawHostsOutput
        ? Object.fromEntries(
            Object.entries(rawHostsOutput).map(([hostKey, item]) => [
              hostKey,
              {
                instanceId: item.instance_id ?? stateResources?.hostIds?.[hostKey] ?? '',
                ...(item.name ? { name: item.name } : {}),
                privateIp: item.primary_private_ip ?? null,
                ...(Array.isArray(item.private_ips) ? { privateIps: item.private_ips } : {}),
                publicIp: item.public_ip ?? item.floating_ip_address ?? null,
                floatingIpId: item.floating_ip_id ?? null,
                dnatEndpoints: (item.dnat_endpoints ?? [])
                  .filter((ep) => Boolean(ep?.external_ip))
                  .map((ep): ProvisioningHostDnatEndpoint => ({
                    key: ep.key ?? '',
                    ...(ep.port_forwarding_id ? { portForwardingId: ep.port_forwarding_id } : {}),
                    ...(ep.eip_key ? { eipKey: ep.eip_key } : {}),
                    ...(ep.floating_ip_id ? { floatingIpId: ep.floating_ip_id } : {}),
                    externalIp: ep.external_ip ?? '',
                    externalPort: ep.external_port ?? 0,
                    ...(ep.internal_port_id ? { internalPortId: ep.internal_port_id } : {}),
                    ...(ep.internal_ip_address ? { internalIpAddress: ep.internal_ip_address } : {}),
                    internalPort: ep.internal_port ?? 0,
                    protocol: ep.protocol ?? 'tcp',
                  })),
              },
            ]),
          )
        : null;

      const containerDnatRaw = readOutputValue(outputs.container_dnat_endpoints) ?? [];
      const containerDnatEndpoints: ProvisioningHostDnatEndpoint[] = containerDnatRaw
        .filter((ep) => Boolean(ep?.external_ip))
        .map((ep) => ({
          key: ep.key ?? '',
          externalIp: ep.external_ip ?? '',
          externalPort: ep.external_port ?? 0,
          ...(ep.internal_ip_address ? { internalIpAddress: ep.internal_ip_address } : {}),
          internalPort: ep.internal_port ?? 0,
          protocol: ep.protocol ?? 'tcp',
        }));

      const combinedDnatEndpoints = [
        ...(Array.isArray(publicEntry?.dnat_endpoints)
          ? publicEntry.dnat_endpoints
              .filter((ep) => Boolean(ep?.external_ip))
              .map((ep) => ({
                key: ep.key ?? '',
                externalIp: ep.external_ip ?? '',
                externalPort: ep.external_port ?? 0,
                internalPort: ep.internal_port ?? 0,
                protocol: ep.protocol ?? 'tcp',
              }))
          : []),
        ...containerDnatEndpoints,
      ];
      const entryDnatEndpoints: ProvisioningHostDnatEndpoint[] | undefined =
        combinedDnatEndpoints.length > 0 ? combinedDnatEndpoints : undefined;

      // Deploy OpenStack hybrid container workloads onto dedicated container host(s) after OpenTofu creates
      // Neutron networks, reserved container IPAM ports, and no-fixed-IP container_host_ports.
      if (
        input.runtimeConfig?.provider === 'openstack' &&
        compiledContainers.length > 0 &&
        this.containerPool &&
        shouldDeployContainers
      ) {
        const cloudWorkspaceId = containerCloudWorkspaceId;
        const rawHostPorts = readOutputValue(outputs.container_host_ports) ?? {};
        const reservedPortIdsMap = readOutputValue(outputs.reserved_port_ids) ?? {};
        const flavorTiers = this.resolveContainerHostFlavorTiers();
        const zoneCidrByKey = new Map((plan?.networkZones ?? []).map((z) => [z.key, z.cidr]));
        const containerNodeSpecs: OpenStackContainerNodeSpec[] = compiledContainers.map((c) => {
          const extra = c as CompiledContainerNode & {
            publicAccess?: OpenStackContainerNodeSpec['publicAccess'];
          };
          return {
            nodeKey: c.key,
            name: c.name,
            image: c.image,
            zoneKey: c.zoneKey,
            subnetCidr: zoneCidrByKey.get(c.zoneKey) ?? '10.20.1.0/24',
            fixedIp: c.fixedIp,
            ports: c.ports,
            ...(extra.publicAccess ? { publicAccess: extra.publicAccess } : {}),
            env: c.env,
            cpuLimit: c.cpuLimit,
            memoryLimitMb: c.memoryLimitMb,
            diskQuotaGb: c.diskQuotaGb,
            privileged: c.privileged,
            capabilitiesAdd: c.capabilitiesAdd,
            command: c.command,
            entrypoint: c.entrypoint,
          };
        });

        // Guard against duplicate leases if pre-apply reconciliation did not run (e.g. non-update callers).
        if (!preApplyContainersCleaned && input.preserveWorkspaceState === true && this.containerPersistence && cloudWorkspaceId) {
          const existingLeases = (
            await this.containerPersistence
              .listLeases(cloudWorkspaceId, { includeReleased: false })
              .catch(() => [])
          ).filter((l) => l.instanceId === input.rangeInstanceId && l.leaseKind === 'range_hybrid');
          if (existingLeases.length > 0) {
            shouldDeployContainers = false;
          }
        }

        if (shouldDeployContainers) {
          const placement = planRangeContainerHostPlacement({
            rangeInstanceId: input.rangeInstanceId,
            nodes: containerNodeSpecs,
            flavorTiers,
          });
          const networkZones: OpenStackContainerNetworkZoneSpec[] = (plan?.networkZones ?? []).map((z) => {
            const subnetId = resourceSummary?.subnet_ids?.[z.key] ?? stateResources?.subnetIds?.[z.key] ?? '';
            const networkId = resourceSummary?.network_ids?.[z.key] ?? '';
            const firstHostIp = z.cidr.replace(/\/\d+$/, '').split('.').map(Number);
            const gateway = firstHostIp.length === 4 ? `${firstHostIp[0]}.${firstHostIp[1]}.${firstHostIp[2]}.${firstHostIp[3] + 1}` : undefined;
            return {
              zoneKey: z.key,
              networkId,
              subnetId,
              cidr: z.cidr,
              gatewayIp: gateway,
            };
          });
          const slots = placement.hostSlots.map((slot) => {
            const precreatedHostZonePorts: Record<string, PrecreatedOpenTofuHostZonePort> = {};
            for (const zp of slot.zonePorts) {
              const outPort = rawHostPorts[zp.portKey] ?? rawHostPorts[zp.zoneKey];
              if (!outPort?.port_id) {
                throw new Error(`OpenTofu output missing container_host_ports entry for "${zp.portKey}".`);
              }
              precreatedHostZonePorts[zp.zoneKey] = {
                zoneKey: zp.zoneKey,
                networkId: outPort.network_id ?? '',
                subnetId: outPort.subnet_id ?? '',
                portId: outPort.port_id,
                macAddress: outPort.mac_address ?? '',
                noFixedIp: true,
                reservedContainerPortIds: zp.nodeKeys
                  .map((nk) => reservedPortIdsMap[nk])
                  .filter((id): id is string => Boolean(id)),
              };
            }
            return {
              hostSlotKey: slot.hostSlotKey,
              flavorTier: {
                tierKey: slot.flavorTier.tierKey,
                flavorId: slot.flavorTier.flavorId,
                flavorName: slot.flavorTier.flavorName,
              },
              containerNodes: slot.nodes,
              precreatedHostZonePorts,
            };
          });

          const multiDeployment = await this.containerPool.leaseHostsForRangePlan({
            rangeInstanceId: input.rangeInstanceId,
            ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
            ownerId: input.billingTags?.PlatformUserId || 'platform',
            networkZones,
            slots,
            pullImages: true,
            // Let ContainerHostPoolService resolve per-workspace Harbor/OCI credentials first,
            // falling back to env OPENSTACK_REGISTRY_* only when workspace config is absent.
          });

          if (this.containerPersistence && cloudWorkspaceId) {
            for (const hostDep of multiDeployment.hostDeployments) {
              const hostRecord = this.containerPool.getHost(hostDep.hostKey, cloudWorkspaceId);
              if (hostRecord) {
                await this.containerPersistence.upsertHostNode(cloudWorkspaceId, hostRecord);
              }
              const hostReservedPortIds = hostDep.attachedZones.flatMap((z) => z.reservedContainerPortIds);
              const totalCpuLimit = hostDep.containers.reduce((sum, d) => sum + (d.spec.cpuLimit ?? 1), 0);
              const totalMemoryLimitMb = hostDep.containers.reduce((sum, d) => sum + (d.spec.memoryLimitMb ?? 512), 0);
              const nodeExternalAccess: Record<string, Record<string, unknown>> = {};
              const serializedDeployments = hostDep.containers.map((d) => {
                let perNodeExternal: Record<string, unknown> | undefined;
                if (d.spec.publicAccess?.mode === 'http_proxy') {
                  const targetPort = d.spec.publicAccess.containerPort ?? d.spec.ports?.[0]?.containerPort ?? 80;
                  const floatingIp = hostRecord?.managementFloatingIp?.trim();
                  const useFloatingIp =
                    Boolean(floatingIp) &&
                    (this.containerPool!.isExternalPlatformMode?.() === true ||
                      Boolean(hostRecord?.dockerEndpoint && hostRecord.dockerEndpoint.includes(floatingIp!)));
                  const hostReachableIp = useFloatingIp ? floatingIp : hostRecord?.managementIp;
                  const upstreamHost =
                    d.allocatedProxyPort && hostReachableIp
                      ? hostReachableIp
                      : d.fixedIp;
                  const hostPort = d.allocatedProxyPort ?? targetPort;
                  if (upstreamHost) {
                    perNodeExternal = {
                      nodeKey: d.nodeKey,
                      mode: 'http_proxy',
                      targetPort,
                      hostPort,
                      upstreamHost,
                      upstreamUrl: `http://${upstreamHost}:${hostPort}`,
                    };
                    nodeExternalAccess[d.nodeKey] = perNodeExternal;
                  }
                }
                const specFingerprint = buildContainerFingerprint({
                  nodeKey: d.nodeKey,
                  zoneKey: d.zoneKey,
                  fixedIp: d.fixedIp,
                  image: d.spec.image,
                  cpuLimit: d.spec.cpuLimit,
                  memoryLimitMb: d.spec.memoryLimitMb,
                  diskQuotaGb: d.spec.diskQuotaGb,
                  privileged: d.spec.privileged,
                  capabilitiesAdd: d.spec.capabilitiesAdd,
                  command: d.spec.command,
                  entrypoint: d.spec.entrypoint,
                  env: d.spec.env,
                  ports: d.spec.ports,
                  externalAccess: perNodeExternal,
                });
                return {
                  nodeKey: d.nodeKey,
                  zoneKey: d.zoneKey,
                  hostKey: d.hostKey,
                  containerId: d.containerId,
                  containerName: d.containerName,
                  fixedIp: d.fixedIp,
                  image: rewritePrivateRegistryImageRef(d.spec.image, { pullHost: containerRegistryPullHost }),
                  cpuLimit: d.spec.cpuLimit ?? 1,
                  memoryLimitMb: d.spec.memoryLimitMb ?? 512,
                  ...(d.spec.diskQuotaGb !== undefined ? { diskQuotaGb: d.spec.diskQuotaGb } : {}),
                  ...(d.spec.privileged === true ? { privileged: true } : {}),
                  ...(d.spec.capabilitiesAdd?.length ? { capabilitiesAdd: d.spec.capabilitiesAdd } : {}),
                  ...(d.spec.command?.length ? { command: d.spec.command } : {}),
                  ...(d.spec.entrypoint?.length ? { entrypoint: d.spec.entrypoint } : {}),
                  ...(d.spec.env && Object.keys(d.spec.env).length ? { env: d.spec.env } : {}),
                  ...(d.spec.ports?.length ? { ports: d.spec.ports } : {}),
                  specFingerprint,
                  dockerNetworkName: d.dockerNetworkName,
                  ...(d.allocatedProxyPort !== undefined ? { allocatedProxyPort: d.allocatedProxyPort } : {}),
                  ...(perNodeExternal ? { externalAccess: perNodeExternal } : {}),
                  status: d.status,
                };
              });
              const proxyEntries = Object.values(nodeExternalAccess);
              const topExternalAccess = proxyEntries.length === 1 ? proxyEntries[0] : {};
              await this.containerPersistence.recordLease({
                cloudWorkspaceId,
                hostKey: hostDep.hostKey,
                leaseKind: 'range_hybrid',
                instanceId: input.rangeInstanceId,
                ownerUserId: input.billingTags?.PlatformUserId || null,
                reservedPortIds: hostReservedPortIds,
                externalAccess: topExternalAccess,
                deploymentDetails: {
                  hostKey: hostDep.hostKey,
                  cpuLimit: totalCpuLimit,
                  memoryLimitMb: totalMemoryLimitMb,
                  attachedZones: hostDep.attachedZones.map((z) => ({
                    zoneKey: z.zoneKey,
                    portId: z.portId,
                    linuxInterfaceName: z.linuxInterfaceName,
                  })),
                  deployments: serializedDeployments,
                  ...(proxyEntries.length > 0 ? { nodeExternalAccess } : {}),
                  containerDnatEndpoints,
                },
              });
            }
          }
        }
      }

      const openStackRouterIds: Record<string, string> | null =
        input.runtimeConfig?.provider === 'openstack'
          ? (() => {
              const routers: Record<string, string> = {};
              if (resourceSummary?.external_router_id) routers.external = resourceSummary.external_router_id;
              if (resourceSummary?.internal_router_id) routers.internal = resourceSummary.internal_router_id;
              if (!Object.keys(routers).length && resourceSummary?.router_id) routers.primary = resourceSummary.router_id;
              return Object.keys(routers).length ? routers : null;
            })()
          : null;

      const deadlineFile = path.join(workspace.workspaceDir, 'host-cloud-release-deadlines.json');
      const persistedDeadlines: Record<string, HostCloudReleaseDeadline> = await fileExists(deadlineFile)
        ? JSON.parse(await fs.readFile(deadlineFile, 'utf8')) : input.knownResourceSummary?.cloudReleaseDeadlines ?? {};
      const cloudReleaseDeadlines = input.runtimeConfig && Object.keys(persistedDeadlines).length
        ? await verifyCloudReleaseDeadlines({ account: input.runtimeConfig, hostIds: mergeIds(resourceSummary?.host_ids, stateResources?.hostIds) ?? {}, deadlines: persistedDeadlines }) : persistedDeadlines;

      const entryHostRole = publicEntry?.host_role ?? plan?.entryHostKey ?? 'dmz';
      const entryUsername = input.runtimeCredentials?.[entryHostRole]?.username;
      const sshDisabledForWindows =
        (input.runtimeConfig?.provider === 'tencent_cloud' || input.runtimeConfig?.provider === 'openstack') &&
        entryUsername === 'Administrator';

      return {
        accessEntry: {
          hostRole: entryHostRole,
          publicIp: publicEntry?.public_ip ?? null,
          privateIp: publicEntry?.private_ip ?? null,
          ssh: sshDisabledForWindows
            ? null
            : publicEntry?.ssh
              ?? (publicEntry?.public_ip
                ? `ssh ${entryUsername ?? 'root'}@${publicEntry.public_ip}`
                : null),
          ...(publicEntry?.url ? { url: publicEntry.url } : {}),
          ...(entryDnatEndpoints ? { dnatEndpoints: entryDnatEndpoints } : {}),
        },
        resourceSummary: {
          mode: 'opentofu',
          ...(Object.keys(cloudReleaseDeadlines).length ? { cloudReleaseDeadlines } : {}),
          workspaceDir: workspace.workspaceDir,
          outputFilePath: workspace.outputsFilePath,
          vpcId: resourceSummary?.vpc_id ?? stateResources?.vpcId ?? null,
          ...(routeTableIds ? { routeTableIds } : {}),
          subnetIds: mergeIds(resourceSummary?.subnet_ids, stateResources?.subnetIds),
          networkAclIds: mergeIds(resourceSummary?.network_acl_ids, stateResources?.networkAclIds),
          securityGroupIds: mergeIds(resourceSummary?.security_group_ids, stateResources?.securityGroupIds),
          hostIds: mergeIds(resourceSummary?.host_ids, stateResources?.hostIds),
          ...(stateResources?.systemDiskIds ? { systemDiskIds: stateResources.systemDiskIds } : {}),
          ...(stateResources?.dataDiskIds ? { dataDiskIds: stateResources.dataDiskIds } : {}),
          secondaryNetworkInterfaceIds: mergeIds(resourceSummary?.secondary_network_interface_ids, stateResources?.secondaryNetworkInterfaceIds),
          natGatewayIds: mergeIds(resourceSummary?.nat_gateway_ids ?? openStackRouterIds, stateResources?.natGatewayIds),
          snatEntryIds: mergeIds(resourceSummary?.snat_entry_ids, stateResources?.snatEntryIds),
          dnatEntryIds: mergeIds(resourceSummary?.dnat_entry_ids, stateResources?.dnatEntryIds),
          eipAllocationId: resourceSummary?.eip_allocation_id ?? null,
          eipAllocationIds: mergeIds(resourceSummary?.eip_allocation_ids ?? resourceSummary?.floating_ip_ids, stateResources?.eipAllocationIds),
          ...(resourceSummary?.floating_ip_ids ? { floatingIpIds: resourceSummary.floating_ip_ids } : {}),
          ...(openStackRouterIds ? { routerIds: openStackRouterIds } : {}),
          ...(mergeIds(resourceSummary?.network_ids, (stateResources as ProvisioningResourceSummary | null)?.networkIds)
            ? { networkIds: mergeIds(resourceSummary?.network_ids, (stateResources as ProvisioningResourceSummary | null)?.networkIds) }
            : {}),
          ...(mergeIds(resourceSummary?.port_ids, (stateResources as ProvisioningResourceSummary | null)?.portIds)
            ? { portIds: mergeIds(resourceSummary?.port_ids, (stateResources as ProvisioningResourceSummary | null)?.portIds) }
            : {}),
          ...(hostDetails ? { hostDetails } : {}),
          bootstrapHostKeys: resourceSummary?.bootstrap_host_keys ?? null,
          runtimeSelections: resourceSummary?.runtime_selections ?? null,
          selectedZoneId: resourceSummary?.selected_zone_id ?? null,
          attemptedZones: resourceSummary?.attempted_zones?.map((zone) => ({
            zoneId: zone.zone_id ?? '',
            canCreateAllHosts: zone.can_create_all_hosts ?? false,
            estimatedTotalPrice: zone.estimated_total_price ?? null,
            ...(zone.reason ? { reason: zone.reason } : {}),
          })) ?? null,
          resolvedInstanceType: resourceSummary?.resolved_instance_type ?? null,
          resolvedImageId: resourceSummary?.resolved_image_id ?? null,
          resolvedImageIds: resourceSummary?.resolved_image_ids ?? null,
          ...(plan ? { topologySpec: plan.topologySummary } : {}),
        },
      };
    } finally {
      await workspace.cleanupRunnerEnv?.();
    }
  }

  private async applyWithCreationReceipts(input: RangeProvisionCreateInput, workspace: PreparedWorkspace, planFilePath: string, plan: unknown, priorState?: WorkspaceState | null) {
    const observer = input.onResourceCreated ? createRangeResourceReceiptObserver({ plan,
      priorState: priorState === undefined ? await readWorkspaceState(workspace.workspaceDir) : priorState,
      provider: input.runtimeConfig?.provider ?? 'alibaba_cloud', onCreated: input.onResourceCreated }) : null;
    try {
      return await this.runner.apply({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, planFilePath,
        ...(observer ? { onResourceApplied: observer.onResourceApplied } : {}) });
    } finally { await observer?.drain(); }
  }

  private async freezeHostDeadlines(input: RangeProvisionCreateInput, workspace: PreparedWorkspace, addedHostKeys: string[]) {
    if (!input.expiresAt || !input.billingTags?.PlatformCreateJobId || !input.runtimeConfig?.provider)
      throw new Error('Host creation requires its frozen provider, platform expiry and original source job');
    const file = path.join(workspace.workspaceDir, 'host-cloud-release-deadlines.json');
    const recorded = await fileExists(file) ? JSON.parse(await fs.readFile(file, 'utf8')) : {};
    if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) throw new Error('Persisted host release deadline is malformed');
    const records: Record<string, HostCloudReleaseDeadline> = { ...input.knownResourceSummary?.cloudReleaseDeadlines, ...recorded };
    for (const [key, known] of Object.entries(input.knownResourceSummary?.cloudReleaseDeadlines ?? {})) {
      const original = recorded[key];
      if (original && ['provider','platformExpiresAt','creationPhaseStartedAt','cloudReleaseAt','sourceProvisionJobId'].some(field => original[field] !== (known as any)[field])) {
        // The worker has checked the same-source expiry job before passing this inventory.
        if (!input.knownResourceSummary?.expiryChangeJobId || known.status !== 'verified'
          || known.platformExpiresAt !== input.expiresAt || known.instanceId !== input.knownResourceSummary.hostIds?.[key]
          || ['provider','creationPhaseStartedAt','sourceProvisionJobId'].some(field => original[field] !== (known as any)[field]))
          throw new Error('Persisted cloud release deadline conflicts with the platform inventory');
        records[key] = known;
      }
    }
    const startedAt = new Date().toISOString();
    for (const key of addedHostKeys) {
      records[key] ??= createHostCloudReleaseDeadline({ provider: input.runtimeConfig.provider, platformExpiresAt: input.expiresAt,
        creationPhaseStartedAt: startedAt, sourceProvisionJobId: input.billingTags.PlatformCreateJobId });
      if (records[key].provider !== input.runtimeConfig.provider || Date.parse(records[key].platformExpiresAt) !== Date.parse(input.expiresAt))
        throw new Error('Host cloud release deadline differs from its frozen provider or platform expiry');
      assertCloudReleaseDeadlineCanCreate(records[key]);
    }
    await fs.writeFile(file, JSON.stringify(records), { mode: 0o600 });
    await input.onHostCreationPhase?.(records);
    return records;
  }

  async destroy(input: RangeProvisionDestroyInput): Promise<void> {
    const workspace = await runProvisionStep(input.reportStep, 'render_template', async () => {
      const preparedWorkspace = await this.prepareDestroyWorkspace(input);

      return {
        result: preparedWorkspace,
        message: preparedWorkspace
          ? `Reusing persisted destroy workspace at ${preparedWorkspace.workspaceDir}`
          : 'No local state or apply attempt exists; nothing to destroy.',
      };
    });

    if (!workspace) {
      return;
    }

    try {
      await runProvisionStep(input.reportStep, 'tofu_init', async () => {
        const command = await this.runner.init({
          workspaceDir: workspace.workspaceDir,
          signal: input.signal,
          env: workspace.runnerEnv,
          upgrade: true,
        });

        return {
          result: command,
          message: 'OpenTofu init completed before destroy.',
          stdoutExcerpt: command.stdout,
          stderrExcerpt: command.stderr,
        };
      });
      const priorState = (await readWorkspaceState(workspace.workspaceDir, true))!;
      assertPendingApplyAncestor(priorState, await readPendingApplyEvidence(workspace.workspaceDir));
      const unresolvedApply = await hasUnresolvedApply(workspace.workspaceDir, priorState);
      const tencentRecovery = unresolvedApply && input.runtimeConfig?.provider === 'tencent_cloud'
        ? await this.readTencentDestroyRecoveryIntent(input, workspace.workspaceDir) : null;
      await runProvisionStep(input.reportStep, 'destroy', async () => {
        // Release OpenStack hybrid range containers, detach hot-attached container_host_ports,
        // and destroy dedicated range container host VMs BEFORE OpenTofu destroys Neutron ports/subnets.
        if (input.runtimeConfig?.provider === 'openstack') {
          const cloudWorkspaceId = this.resolveCurrentWorkspaceId(input.billingTags);
          if (this.containerPool && this.containerPersistence && cloudWorkspaceId) {
            const hasInMemory =
              typeof this.containerPool.listRangeDeployments === 'function' &&
              this.containerPool.listRangeDeployments(input.rangeInstanceId).length > 0;
            if (!hasInMemory && typeof this.containerPersistence.hydrateLeaseIntoPool === 'function') {
              await this.containerPersistence
                .hydrateLeaseIntoPool(cloudWorkspaceId, input.rangeInstanceId)
                .catch(() => false);
            }
          }
          if (this.containerPool) {
            await this.containerPool.destroyRangeContainers(input.rangeInstanceId).catch(() => undefined);
          }
          if (this.containerPersistence && cloudWorkspaceId) {
            const leases = await this.containerPersistence
              .listLeases(cloudWorkspaceId, { includeReleased: false })
              .catch(() => []);
            const rangeLeases = leases.filter((l) => l.instanceId === input.rangeInstanceId);
            const hosts = await this.containerPersistence
              .listHostNodes(cloudWorkspaceId)
              .catch(() => []);
            const leasedHosts = hosts.filter(
              (h) =>
                h.leasedRangeInstanceId === input.rangeInstanceId ||
                rangeLeases.some((l) => l.hostKey === h.hostKey),
            );
            if (rangeLeases.length > 0 || leasedHosts.length > 0) {
              const resources = leasedHosts.flatMap((h) => [
                ...h.attachedPortIds.map((portId) => ({
                  type: 'openstack_port',
                  id: portId,
                  containerPortKind: 'container_host_port',
                  containerHostPoolId: h.poolId,
                  attachedInstanceId: h.novaServerId,
                })),
                {
                  type: 'openstack_server',
                  id: h.novaServerId,
                  containerPortKind: null,
                  containerHostPoolId: h.poolId,
                  attachedInstanceId: null,
                },
              ]);
              await this.containerPersistence.cleanupRangeContainers({
                rangeInstanceId: input.rangeInstanceId,
                cloudWorkspaceId,
                account: input.runtimeConfig as unknown as Parameters<
                  ContainerHostPoolPersistenceService['cleanupRangeContainers']
                >[0]['account'],
                resources,
              });
            }
          }
        }

        const command = await this.runner.destroy({
          workspaceDir: workspace.workspaceDir,
          signal: input.signal,
          env: workspace.runnerEnv,
          varsFilePath: workspace.varsFilePath,
        });

        let absenceProof = input.runtimeConfig?.provider === 'tencent_cloud'
          ? await this.readTencentAbsenceProof(workspace.workspaceDir,input,priorState) : false;
        if (tencentRecovery) {
          if (!absenceProof && await fileExists(path.join(workspace.workspaceDir, '.tencent-apply-absence-proved.json')))
            throw new Error('Tencent previous apply outcome is unknown; recorded absence proof no longer matches its generation');
          const empty = (await readWorkspaceState(workspace.workspaceDir, true))!;
          if (empty.lineage !== priorState.lineage || empty.serial < priorState.serial || empty.instances.length)
            throw new Error('Tencent absence recovery requires a verified empty state in its original lineage');
          await this.assertTencentDestroyRecoveryIntent(input, workspace.workspaceDir, tencentRecovery);
          if (!absenceProof) {
            const originalVpcIds = [...new Set([input.knownResourceSummary?.vpcId,
              ...priorState.instances.filter(resource => resource.type === 'tencentcloud_vpc').map(resource => resource.attributes.id)]
              .filter((id): id is string => typeof id === 'string' && Boolean(id)))];
            if (originalVpcIds.length !== 1) throw new Error('Tencent absence recovery requires its original persisted VPC identity');
            await this.proveTencentUnknownApplyAbsent(input, workspace.workspaceDir, tencentRecovery.pending, empty,
              tencentRecovery.variables.tags, originalVpcIds[0], input.assertRecoveryClaim!, priorState);
            await this.assertTencentDestroyRecoveryIntent(input, workspace.workspaceDir, tencentRecovery);
            const currentState = (await readWorkspaceState(workspace.workspaceDir, true))!;
            if (currentState.lineage !== empty.lineage || currentState.serial !== empty.serial || currentState.instances.length)
              throw new Error('Tencent state generation changed during absence recovery');
            absenceProof = await this.readTencentAbsenceProof(workspace.workspaceDir, input, empty);
          }
        }
        if (unresolvedApply && input.runtimeConfig?.provider === 'alibaba_cloud' && input.verifyUnresolvedApplyAbsence) {
          const empty = await readWorkspaceState(workspace.workspaceDir, true);
          if (!empty || empty.lineage !== priorState.lineage || empty.serial < priorState.serial || empty.instances.length)
            throw new Error('Alibaba absence recovery requires a verified empty state in its original lineage');
          const pending = await readPendingApplyEvidence(workspace.workspaceDir);
          const variables = JSON.parse(await fs.readFile(workspace.varsFilePath, 'utf8'));
          const tags = variables.tags;
          if (input.instanceMode === 'single' || input.templateModulePath !== 'infra/opentofu/modules/alicloud-enterprise-range'
            || !pending?.sourceProvisionJobId || !pending.submittedAt || !Number.isFinite(Date.parse(pending.submittedAt))
            || variables.resource_name_prefix !== createResourceNamePrefix(input.rangeInstanceId) || variables.zone_id !== input.runtimeConfig.defaultZoneId
            || !tags || tags.CloudProvider !== 'alibaba_cloud' || tags.CreatedBy !== 'cyber-range-platform' || tags.PlatformManaged !== 'true'
            || tags.RangeInstanceId !== input.rangeInstanceId || tags.range_instance_id !== input.rangeInstanceId || tags.CloudAccountUid !== input.runtimeConfig.accountUid
            || tags.CloudAccountContextId !== input.runtimeConfig.cloudAccountContextId || tags.PlatformCreateJobId !== pending.sourceProvisionJobId
            || ['PlatformScope','PlatformUserId'].some(key => input.billingTags?.[key] !== undefined && tags[key] !== input.billingTags[key])
            || !Array.isArray(variables.hosts) || !variables.hosts.length || variables.hosts.some((host: any) => typeof host?.key !== 'string' || !host.key)
            || !Array.isArray(variables.eips) || variables.eips.some((eip: any) => typeof eip?.name !== 'string' || !eip.name))
            throw new Error('Alibaba absence recovery intent differs from its original frozen submission');
          const hostKeys = variables.hosts.map((host: { key: string }) => host.key) as string[];
          const newHostKeys = hostKeys.filter(key => {
            const address = aliyunRangeHostAddress(key);
            return pending.createAddresses.includes(address) && !Object.hasOwn(pending.priorIds, address);
          });
          await input.verifyUnresolvedApplyAbsence({ sourceProvisionJobId: pending.sourceProvisionJobId, submittedAt: pending.submittedAt,
            hostKeys, ...(newHostKeys.length ? { newHostKeys } : {}),
            eipNames: variables.eips.map((eip: any) => eip.name.replaceAll(' ', '-').slice(0,128)) });
          if (JSON.stringify(await readPendingApplyEvidence(workspace.workspaceDir)) !== JSON.stringify(pending))
            throw new Error('Alibaba pending apply generation changed during absence recovery');
          absenceProof = true;
        }
        await assertDestroyComplete(workspace.workspaceDir, priorState, unresolvedApply && !absenceProof);
        await fs.rm(path.join(workspace.workspaceDir,'.tencent-apply-absence-proved.json'),{force:true});
        return {
          result: command,
          message: 'OpenTofu destroy completed.',
          stdoutExcerpt: command.stdout,
          stderrExcerpt: command.stderr,
        };
      });
    } finally {
      await workspace.cleanupRunnerEnv?.();
    }
  }

  private async readTencentDestroyRecoveryIntent(input: RangeProvisionDestroyInput, dir: string) {
    if (!input.assertRecoveryClaim || !input.assertRecoverySourceJob)
      throw new Error('Tencent destroy recovery requires its active platform claim and original source job');
    await input.assertRecoveryClaim();
    const pending = await readPendingApplyEvidence(dir);
    const variables = JSON.parse(await fs.readFile(path.join(dir, 'range.auto.tfvars.json'), 'utf8'));
    const tags = variables.tags;
    const bound = input.knownResourceSummary?.executionContext;
    if (input.instanceMode === 'single' || input.templateModulePath !== 'infra/opentofu/modules/tencentcloud-enterprise-range'
      || !pending?.sourceProvisionJobId || !pending.submittedAt || !Number.isFinite(Date.parse(pending.submittedAt))
      || !bound || bound.provider !== 'tencent_cloud' || bound.cloudAccountUid !== input.runtimeConfig?.accountUid
      || bound.cloudAccountContextId !== input.runtimeConfig?.cloudAccountContextId || bound.regionId !== input.runtimeConfig?.defaultRegion
      || bound.zoneId !== input.runtimeConfig?.defaultZoneId || !input.knownResourceSummary?.vpcId
      || variables.region !== input.runtimeConfig?.defaultRegion || variables.zone_id !== input.runtimeConfig?.defaultZoneId
      || variables.range_instance_id !== input.rangeInstanceId
      || !tags || tags.CloudProvider !== 'tencent_cloud' || tags.PlatformCreateJobId !== pending.sourceProvisionJobId
      || tags.CreatedBy !== 'cyber-range-platform' || tags.PlatformManaged !== 'true'
      || !['user', 'platform'].includes(tags.PlatformScope) || tags.PlatformScope === 'user' && !tags.PlatformUserId
      || tags.PlatformScope === 'platform' && Boolean(tags.PlatformUserId)
      || ['PlatformScope', 'PlatformUserId'].some(key => input.billingTags?.[key] !== undefined && input.billingTags[key] !== tags[key])
      || tags.RangeInstanceId !== input.rangeInstanceId || tags.CloudAccountContextId !== input.runtimeConfig?.cloudAccountContextId
      || tags.CloudAccountUid !== input.runtimeConfig?.accountUid)
      throw new Error('Tencent destroy recovery intent differs from its original frozen submission');
    await input.assertRecoverySourceJob(pending.sourceProvisionJobId);
    return { pending, variables };
  }

  private async assertTencentDestroyRecoveryIntent(input: RangeProvisionDestroyInput, dir: string,
    intent: Awaited<ReturnType<OpenTofuRangeProvisioner['readTencentDestroyRecoveryIntent']>>) {
    await input.assertRecoveryClaim!();
    await this.assertTencentWorkspaceIdentity(dir, input);
    if (JSON.stringify(await readPendingApplyEvidence(dir)) !== JSON.stringify(intent.pending)
      || JSON.stringify(JSON.parse(await fs.readFile(path.join(dir, 'range.auto.tfvars.json'), 'utf8'))) !== JSON.stringify(intent.variables))
      throw new Error('Tencent pending apply generation changed during absence recovery');
    await input.assertRecoverySourceJob!(intent.pending.sourceProvisionJobId!);
  }

  async recoverUntrackedResources(input: RangeProvisionDestroyInput, assertCurrent: () => Promise<void>, persist: (summary: RangeResourceSummary, sourceProvisionJobId: string) => Promise<void>) {
    if (input.runtimeConfig?.provider !== 'tencent_cloud') return;
    const account = input.runtimeConfig as SystemCloudAccountContext;
    const dir = path.join(this.workspacesRootDir,input.rangeInstanceId);
    const pending = await readPendingApplyEvidence(dir);
    if (!pending) return;
    await this.assertTencentWorkspaceIdentity(dir,input);
    const state = await readWorkspaceState(dir,true);
    if (!state || !pending.sourceProvisionJobId || !pending.submittedAt || !Number.isFinite(Date.parse(pending.submittedAt))) throw new Error('Tencent recovery requires the original durable submission and state lineage');
    assertPendingApplyAncestor(state, pending);
    if (!input.assertRecoverySourceJob) throw new Error('Tencent recovery requires the original submitted platform source job proof');
    const verifiedSourceJobs = new Set<string>();
    const verifySourceJob = async (id: unknown) => {
      if (typeof id !== 'string' || !id) throw new Error('Tencent recovery resource has no original submitted platform source job');
      if (!verifiedSourceJobs.has(id)) { await input.assertRecoverySourceJob!(id); verifiedSourceJobs.add(id); }
    };
    await verifySourceJob(pending.sourceProvisionJobId);
    const variables = JSON.parse(await fs.readFile(path.join(dir,'range.auto.tfvars.json'),'utf8'));
    const tags = variables.tags as Record<string,string>;
    if (!tags || tags.PlatformCreateJobId !== pending.sourceProvisionJobId || tags.CloudAccountContextId !== account.cloudAccountContextId || tags.CloudAccountUid !== account.accountUid || tags.RangeInstanceId !== input.rangeInstanceId) throw new Error('Tencent recovery intent differs from its original source job');
    const vpc = state.instances.find(resource => resource.type === 'tencentcloud_vpc');
    const originalVpcId = vpc ? String(vpc.attributes.id) : input.knownResourceSummary?.vpcId;
    if (!originalVpcId) throw new Error('Tencent recovery cannot adopt a network without its original persisted VPC identity');
    const ownedVpcs = await describeTencentResourceInventory(account,'vpc',{ ids: [originalVpcId] });
    if (!ownedVpcs.length) {
      await this.proveTencentUnknownApplyAbsent(input,dir,pending,state,tags,originalVpcId,assertCurrent);
      return;
    }
    if (!vpc) throw new Error('Tencent recovery cannot adopt a network without its original persisted VPC identity');
    const tagKeys = ['CloudProvider','PlatformManaged','CreatedBy','PlatformScope','PlatformUserId','CloudAccountUid','CloudAccountContextId','RangeInstanceId','PlatformCreateJobId'];
    const owns = (actual: Record<string,string>) => tagKeys.every(key => tags[key] === undefined ? actual[key] === undefined : actual[key] === tags[key]);
    const ownsExisting = async (resource: { id: string; tags: Record<string,string> }, original: WorkspaceState['instances'][number], recordedIds: string[]) => {
      const originalTags = original.attributes.tags as Record<string,string> | undefined;
      const identityKeys = tagKeys.filter(key => key !== 'PlatformCreateJobId');
      if (!originalTags || original.module !== 'module.range' || original.attributes.id !== resource.id || !recordedIds.includes(resource.id)
        || identityKeys.some(key => originalTags[key] !== tags[key] || resource.tags[key] !== tags[key])
        || ![originalTags.PlatformCreateJobId,pending.sourceProvisionJobId].includes(resource.tags.PlatformCreateJobId))
        throw new Error('Tencent existing recovery resource differs from its frozen state and platform ownership inventory');
      await verifySourceJob(originalTags.PlatformCreateJobId); await verifySourceJob(resource.tags.PlatformCreateJobId);
    };
    if (ownedVpcs.length !== 1 || input.knownResourceSummary?.mode !== 'opentofu' || !input.knownResourceSummary.executionContext
      || input.knownResourceSummary.executionContext.provider !== 'tencent_cloud'
      || input.knownResourceSummary.executionContext.cloudAccountUid !== account.accountUid
      || input.knownResourceSummary.executionContext.cloudAccountContextId !== account.cloudAccountContextId
      || input.knownResourceSummary.executionContext.regionId !== account.defaultRegion
      || input.knownResourceSummary.executionContext.zoneId !== account.defaultZoneId)
      throw new Error('Tencent recovery VPC ownership cannot be independently verified');
    await ownsExisting(ownedVpcs[0],vpc,input.knownResourceSummary.vpcId ? [input.knownResourceSummary.vpcId] : []);
    const expected = [
      ...variables.eips.map((value: any) => ({ kind: 'eip' as const, type: 'tencentcloud_eip', name: 'range', value })),
      ...variables.nat_gateways.map((value: any) => ({ kind: 'nat' as const, type: 'tencentcloud_nat_gateway', name: 'shared', value })),
    ];
    const missing = expected.filter(entry => {
      const address = `module.range.${entry.type}.${entry.name}[${JSON.stringify(entry.value.key)}]`;
      return pending.createAddresses.includes(address) && !state.instances.some(resource => resource.address === address);
    });
    if (!missing.length) {
      // A partial first apply can be fully represented in state while outputs
      // and creation billing evidence were never persisted. Record that proven
      // birth job even when no native resource needs state import.
      await assertCurrent();
      await persist({ mode: 'opentofu' }, pending.sourceProvisionJobId);
      return;
    }
    if (!this.runner.importResource) throw new Error('Tencent recovery requires fenced OpenTofu state import support');
    // EIPs being removed can remain in partial state. They are cleanup evidence, not inputs of the new NAT.
    const allEipIds = state.instances.filter(resource => resource.type === 'tencentcloud_eip'
      && variables.eips.some((value: any) => value.key === resourceInstanceKey(resource.address))).map(resource => String(resource.attributes.id));
    const eips = allEipIds.length ? await describeTencentResourceInventory(account,'eip',{ ids: allEipIds }) : [];
    if (eips.length !== allEipIds.length || new Set(eips.map(eip => eip.id)).size !== eips.length
      || eips.some(eip => !allEipIds.includes(eip.id))) throw new Error('Tencent existing recovery EIP inventory is incomplete');
    for (const eip of eips) {
      const original = state.instances.find(resource => resource.type === 'tencentcloud_eip' && resource.attributes.id === eip.id)!;
      const allocation = variables.eips.filter((value: any) => value.key === resourceInstanceKey(original.address));
      const intent = allocation[0]?.creation_intent_id;
      await ownsExisting(eip,original,Object.values(input.knownResourceSummary.eipAllocationIds ?? {}));
      if (allocation.length !== 1 || typeof intent !== 'string' || !/^[a-f0-9]{32}$/.test(intent)
        || original.attributes.client_token !== intent || (original.attributes.tags as Record<string,string>).CreationIntentId !== intent
        || eip.tags.CreationIntentId !== intent || original.attributes.name !== `${variables.resource_name_prefix}-${intent.slice(0,16)}`
        || eip.name !== original.attributes.name || eip.bandwidth !== allocation[0].bandwidth || !eip.publicIp)
        throw new Error('Tencent existing recovery EIP differs from its frozen allocation intent');
    }
    const recovered: Array<{ address: string; id: string; field: 'eipAllocationIds'|'natGatewayIds'; key: string }> = [];
    for (const entry of missing) {
      await assertCurrent(); input.signal?.throwIfAborted();
      const intent = entry.value.creation_intent_id;
      if (typeof intent !== 'string' || !/^[a-f0-9]{32}$/.test(intent)) throw new Error('Tencent recovery has no exact atomic creation nonce');
      const candidates = await describeTencentResourceInventory(account,entry.kind,{ tags: { RangeInstanceId: input.rangeInstanceId, CreationIntentId: intent }, ...(entry.kind === 'nat' ? { vpcId: ownedVpcs[0].id } : {}) });
      const candidate = candidates[0];
      const expectedName = `${variables.resource_name_prefix}-${intent.slice(0,16)}`;
      if (candidates.length !== 1 || !candidate || !owns(candidate.tags) || candidate.tags.CreationIntentId !== intent || candidate.name !== expectedName) throw new Error('Tencent submitted resource has no unique independently proven recovery match');
      if (entry.kind === 'eip') {
        if (!candidate.publicIp || candidate.bandwidth !== entry.value.bandwidth) throw new Error('Tencent EIP recovery does not match its frozen allocation');
        eips.push(candidate);
      } else {
        const expectedAddresses = eips.map(eip => eip.publicIp).filter(Boolean);
        if (candidate.vpcId !== ownedVpcs[0].id || candidate.natProductVersion !== 2 || candidate.bandwidth !== 5000 || candidate.maxConcurrent !== 2000000 || !Array.isArray(candidate.publicIpAddresses) || !expectedAddresses.length || candidate.publicIpAddresses.length !== expectedAddresses.length || candidate.publicIpAddresses.some(ip => !expectedAddresses.includes(ip))) throw new Error('Tencent NAT recovery does not match its original VPC, EIPs and specifications');
      }
      recovered.push({ address: `module.range.${entry.type}.${entry.name}[${JSON.stringify(entry.value.key)}]`, id: candidate.id, key: entry.value.key, field: entry.kind === 'nat' ? 'natGatewayIds' : 'eipAllocationIds' });
    }
    const summary: RangeResourceSummary = { mode: 'opentofu', natGatewayIds: {}, eipAllocationIds: {} };
    for (const entry of recovered) summary[entry.field]![entry.key] = entry.id;
    await assertCurrent();
    await persist(summary,pending.sourceProvisionJobId);
    const env = await this.buildRunnerEnv(account);
    await this.runner.init({ workspaceDir: dir, env, signal: input.signal, upgrade: true });
    for (const entry of recovered) {
      await assertCurrent(); input.signal?.throwIfAborted();
      await this.runner.importResource({ workspaceDir: dir, env, signal: input.signal, varsFilePath: path.join(dir,'range.auto.tfvars.json'), address: entry.address, resourceId: entry.id });
      const imported = await readWorkspaceState(dir,true);
      if (imported?.lineage !== state.lineage || imported.instances.find(resource => resource.address === entry.address)?.attributes.id !== entry.id) throw new Error('Tencent recovery import did not persist its exact original identity');
    }
    await assertCurrent();
  }

  private async proveTencentUnknownApplyAbsent(input: RangeProvisionDestroyInput, dir: string,
    pending: NonNullable<Awaited<ReturnType<typeof readPendingApplyEvidence>>>, state: NonNullable<Awaited<ReturnType<typeof readWorkspaceState>>>,
    tags: Record<string,string>, vpcId: string, assertCurrent: () => Promise<void>, observedState = state) {
    const account = input.runtimeConfig as SystemCloudAccountContext;
    const bound = input.knownResourceSummary?.executionContext;
    if (!bound || bound.provider !== 'tencent_cloud' || bound.cloudAccountUid !== account.accountUid || bound.cloudAccountContextId !== account.cloudAccountContextId
      || bound.regionId !== account.defaultRegion || bound.zoneId !== account.defaultZoneId || input.knownResourceSummary?.vpcId !== vpcId
      || tags.CloudProvider !== 'tencent_cloud' || tags.CreatedBy !== 'cyber-range-platform' || tags.PlatformManaged !== 'true'
      || !['user','platform'].includes(tags.PlatformScope) || tags.PlatformScope === 'user' && !tags.PlatformUserId
      || tags.PlatformScope === 'platform' && Boolean(tags.PlatformUserId)
      || ['PlatformScope','PlatformUserId'].some(key => input.billingTags?.[key] !== undefined && input.billingTags[key] !== tags[key]))
      throw new Error('Tencent absence recovery requires its original frozen resource inventory and owner');
    const fields = { ecs:'hostIds',disk:'systemDiskIds',vpc:'vpcId',vswitch:'subnetIds',security_group:'securityGroupIds',network_acl:'networkAclIds',eni:'secondaryNetworkInterfaceIds',nat:'natGatewayIds',eip:'eipAllocationIds' } as const;
    const stateKinds = { ecs:'tencentcloud_instance',vpc:'tencentcloud_vpc',vswitch:'tencentcloud_subnet',security_group:'tencentcloud_security_group',network_acl:'tencentcloud_vpc_acl',eni:'tencentcloud_eni',nat:'tencentcloud_nat_gateway',eip:'tencentcloud_eip' };
    const ids = (kind: keyof typeof fields): string[] => {
      const collect = (summary: RangeResourceSummary): string[] => {
        if (!summary.executionContext || ['provider','cloudAccountUid','cloudAccountContextId','regionId','zoneId'].some(key => (summary.executionContext as any)[key] !== (bound as any)[key]))
          throw new Error('Tencent absence recovery inventory has conflicting frozen identities');
        const value = summary[fields[kind]];
        return [...(typeof value === 'string' ? [value] : Object.values(value ?? {})),
          ...(kind === 'disk' ? Object.values(summary.dataDiskIds ?? {}) : []), ...(kind === 'eip' && summary.eipAllocationId ? [summary.eipAllocationId] : []),
          ...(summary.retiredResources ? collect(summary.retiredResources) : [])];
      };
      const stateIds = kind === 'disk' ? observedState.instances.filter(entry => entry.type === 'tencentcloud_instance').map(entry => entry.attributes.system_disk_id)
        : observedState.instances.filter(entry => entry.type === stateKinds[kind]).map(entry => entry.attributes.id);
      return [...new Set([...collect(input.knownResourceSummary!), ...stateIds.filter((value): value is string => typeof value === 'string' && Boolean(value))])];
    };
    const scopeTags = Object.fromEntries(['CloudProvider','PlatformManaged','CreatedBy','PlatformScope','PlatformUserId','CloudAccountUid','CloudAccountContextId','RangeInstanceId']
      .filter(key => tags[key] !== undefined).map(key => [key,tags[key]]));
    const verifyAccountInventory = async (action:'DescribeNetworkAcls'|'DescribeRouteTables', setKey:'NetworkAclSet'|'RouteTableSet', idKey:'NetworkAclId'|'RouteTableId', known:string[]) => {
      const seen = new Set<string>(); let total: number | undefined;
      for (let page=0;page<100;page++) {
        await assertCurrent(); input.signal?.throwIfAborted();
        const response = await requestTencentCloud<Record<string,unknown>>({service:'vpc',version:'2017-03-12',action,regionId:account.defaultRegion,
          accessKeyId:account.accessKeyId,accessKeySecret:account.accessKeySecret,parameters: action === 'DescribeRouteTables' ? {Offset:String(seen.size),Limit:'100'} : {Offset:seen.size,Limit:100}});
        const rows = response[setKey];
        if (typeof response.RequestId !== 'string' || !response.RequestId.trim() || response.Error || response.NextToken
          || !Number.isSafeInteger(response.TotalCount) || Number(response.TotalCount)<0 || !Array.isArray(rows) || rows.length>100
          || total !== undefined && total !== response.TotalCount) throw new Error('Tencent account inventory is incomplete during absence recovery');
        total=Number(response.TotalCount);
        for (const raw of rows) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Tencent account inventory contains malformed resources');
          const row=raw as Record<string,unknown>; const id=row[idKey];
          if (typeof id !== 'string' || !(action === 'DescribeNetworkAcls' ? /^acl-[A-Za-z0-9]+$/ : /^rtb-[A-Za-z0-9]+$/).test(id) || seen.has(id)
            || typeof row.VpcId !== 'string' || !/^vpc-[A-Za-z0-9]+$/.test(row.VpcId)) throw new Error('Tencent account inventory identities are incomplete or duplicated');
          seen.add(id);
          const actualTags:Record<string,string>=Object.create(null);
          if (row.TagSet !== undefined && row.TagSet !== null) {
            if (!Array.isArray(row.TagSet)) throw new Error('Tencent account inventory tags are malformed');
            for (const tag of row.TagSet) {
              if (!tag || typeof tag !== 'object' || typeof tag.Key !== 'string' || !tag.Key || typeof tag.Value !== 'string' || Object.hasOwn(actualTags,tag.Key))
                throw new Error('Tencent account inventory tags are malformed');
              actualTags[tag.Key]=tag.Value;
            }
          }
          if (known.includes(id) || row.VpcId === vpcId || Object.entries(scopeTags).every(([key,value]) => actualTags[key] === value))
            throw new Error('Tencent original network resources remain in complete account inventory');
        }
        if (seen.size>total || seen.size<total && !rows.length) throw new Error('Tencent account inventory pagination is incomplete');
        if (seen.size === total) return;
      }
      throw new Error('Tencent account inventory pagination exceeded its recovery bound');
    };
    for (let round = 0; round < 2; round++) {
      await assertCurrent(); input.signal?.throwIfAborted();
      for (const kind of Object.keys(fields) as Array<keyof typeof fields>) {
        await assertCurrent(); input.signal?.throwIfAborted();
        const known = ids(kind);
        if (known.length && (await describeTencentResourceInventory(account,kind,{ids:known})).length)
          throw new Error('Tencent original tracked resources remain; preserve unknown apply recovery material');
        if (kind === 'network_acl') await verifyAccountInventory('DescribeNetworkAcls','NetworkAclSet','NetworkAclId',known);
        else if ((await describeTencentResourceInventory(account,kind,{tags:scopeTags})).length) throw new Error('Tencent original range resources remain; preserve unknown apply recovery material');
      }
      const recordedRoutes = (summary: RangeResourceSummary): string[] => [...Object.values(summary.routeTableIds ?? {}), ...(summary.retiredResources ? recordedRoutes(summary.retiredResources) : [])];
      const routeIds = [...new Set([...recordedRoutes(input.knownResourceSummary!), ...observedState.instances.filter(entry => entry.type === 'tencentcloud_route_table').map(entry => String(entry.attributes.id))])];
      await verifyAccountInventory('DescribeRouteTables','RouteTableSet','RouteTableId',routeIds);
    }
    await assertCurrent();
    const proof = { version:1, identity:this.tencentWorkspaceIdentity(input), pendingHash:createHash('sha256').update(JSON.stringify(pending)).digest('hex'),
      lineage:state.lineage, serial:state.serial, observedAt:new Date().toISOString() };
    const file = path.join(dir,'.tencent-apply-absence-proved.json');
    await fs.writeFile(`${file}.tmp`,JSON.stringify(proof),{mode:0o600});
    await assertCurrent(); await fs.rename(`${file}.tmp`,file);
  }

  private async readTencentAbsenceProof(dir: string,input: RangeProvisionDestroyInput,state: NonNullable<Awaited<ReturnType<typeof readWorkspaceState>>>) {
    const file = path.join(dir,'.tencent-apply-absence-proved.json');
    if (!await fileExists(file)) return false;
    const proof = JSON.parse(await fs.readFile(file,'utf8'));
    const pending = await readPendingApplyEvidence(dir);
    return Boolean(pending && proof.version === 1 && proof.lineage === state.lineage && proof.serial === state.serial
      && JSON.stringify(proof.identity) === JSON.stringify(this.tencentWorkspaceIdentity(input))
      && proof.pendingHash === createHash('sha256').update(JSON.stringify(pending)).digest('hex')
      && Number.isFinite(Date.parse(proof.observedAt)) && Date.now()-Date.parse(proof.observedAt) >= 0 && Date.now()-Date.parse(proof.observedAt) < 5*60_000);
  }

  async inspectResources(input: RangeProvisionDestroyInput): Promise<RangeResourceSummary | null> {
    const dir = path.join(this.workspacesRootDir, input.rangeInstanceId);
    const state = await readWorkspaceState(dir, input.requirePersistedState === true);
    if (!state) return null;
    const summary: RangeResourceSummary = { mode: 'opentofu', workspaceDir: dir };
    const tencent = input.runtimeConfig?.provider === 'tencent_cloud';
    const openstack = input.runtimeConfig?.provider === 'openstack';
    if (tencent) await this.assertTencentWorkspaceIdentity(dir, input);
    if (openstack) await this.assertOpenStackWorkspaceIdentity(dir, input);
    const fields: Record<string, keyof RangeResourceSummary> = {
      tencentcloud_route_table: 'routeTableIds',
      tencentcloud_subnet: 'subnetIds', tencentcloud_vpc_acl: 'networkAclIds', tencentcloud_security_group: 'securityGroupIds',
      tencentcloud_instance: 'hostIds', tencentcloud_eni: 'secondaryNetworkInterfaceIds',
      tencentcloud_nat_gateway: 'natGatewayIds', tencentcloud_nat_gateway_snat: 'snatEntryIds', tencentcloud_dnat: 'dnatEntryIds', tencentcloud_eip: 'eipAllocationIds',
      alicloud_vswitch: 'subnetIds', alicloud_network_acl: 'networkAclIds', alicloud_security_group: 'securityGroupIds',
      alicloud_instance: 'hostIds', alicloud_network_interface: 'secondaryNetworkInterfaceIds',
      alicloud_nat_gateway: 'natGatewayIds', alicloud_snat_entry: 'snatEntryIds', alicloud_forward_entry: 'dnatEntryIds',
      alicloud_eip_address: 'eipAllocationIds',
      openstack_networking_subnet_v2: 'subnetIds',
      openstack_networking_subnet_route_v2: 'routeTableIds',
      openstack_networking_secgroup_v2: 'securityGroupIds',
      openstack_compute_instance_v2: 'hostIds',
      openstack_networking_router_v2: 'natGatewayIds',
      openstack_networking_floatingip_v2: 'eipAllocationIds',
      openstack_networking_portforwarding_v2: 'dnatEntryIds',
      openstack_blockstorage_volume_v3: 'dataDiskIds',
    };
    const openStackAllowedTypes = new Set([
      'openstack_networking_network_v2',
      'openstack_networking_subnet_v2',
      'openstack_networking_subnet_route_v2',
      'openstack_networking_router_v2',
      'openstack_networking_router_interface_v2',
      'openstack_networking_secgroup_v2',
      'openstack_networking_secgroup_rule_v2',
      'openstack_networking_port_v2',
      'openstack_compute_instance_v2',
      'openstack_networking_floatingip_v2',
      'openstack_networking_floatingip_associate_v2',
      'openstack_networking_portforwarding_v2',
      'openstack_blockstorage_volume_v3',
    ]);
    for (const instance of state.instances) {
      if (openstack) {
        if (instance.module !== 'module.range' || !openStackAllowedTypes.has(instance.type)) {
          throw new Error('OpenStack state contains resources outside this range');
        }
        if (instance.type === 'openstack_compute_instance_v2') {
          const meta = instance.attributes.metadata as Record<string, string> | undefined;
          if (
            !meta ||
            meta.CloudProvider !== 'openstack' ||
            meta.RangeInstanceId !== input.rangeInstanceId ||
            meta.CloudAccountContextId !== input.runtimeConfig?.cloudAccountContextId ||
            meta.CloudAccountUid !== input.runtimeConfig?.accountUid ||
            meta.CreatedBy !== 'cyber-range-platform'
          ) {
            throw new Error('OpenStack range instance ownership cannot be verified');
          }
        } else if (
          [
            'openstack_networking_network_v2',
            'openstack_networking_subnet_v2',
            'openstack_networking_router_v2',
            'openstack_networking_secgroup_v2',
            'openstack_networking_port_v2',
            'openstack_networking_floatingip_v2',
          ].includes(instance.type)
        ) {
          const tags = Array.isArray(instance.attributes.tags)
            ? instance.attributes.tags.filter((entry): entry is string => typeof entry === 'string')
            : [];
          const expectedRangeTag = `RangeInstanceId=${input.rangeInstanceId}`.replace(/,/g, '_').slice(0, 60);
          if (tags.length > 0) {
            const tagSet = new Set(tags);
            if (
              !tagSet.has('CreatedBy=cyber-range-platform') ||
              !tagSet.has('CloudProvider=openstack') ||
              !tagSet.has(expectedRangeTag)
            ) {
              throw new Error('OpenStack range network resource ownership cannot be verified');
            }
          } else {
            const description = typeof instance.attributes.description === 'string' ? instance.attributes.description : '';
            if (
              !description.includes(`RangeInstanceId=${input.rangeInstanceId}`) &&
              !description.includes(`(${input.rangeInstanceId})`)
            ) {
              throw new Error('OpenStack range network resource ownership cannot be verified');
            }
          }
        }
      }
      if (tencent) {
        const tagged = new Set(['tencentcloud_vpc','tencentcloud_subnet','tencentcloud_security_group','tencentcloud_instance','tencentcloud_eni','tencentcloud_vpc_acl','tencentcloud_eip','tencentcloud_nat_gateway','tencentcloud_route_table']);
        const relations = new Set(['tencentcloud_security_group_rule_set','tencentcloud_eni_attachment','tencentcloud_eni_ipv4_address','tencentcloud_vpc_acl_attachment','tencentcloud_route_table_entry','tencentcloud_nat_gateway_snat','tencentcloud_dnat','tencentcloud_route_table_association']);
        if (instance.module !== 'module.range' || !tagged.has(instance.type) && !relations.has(instance.type)) throw new Error('Tencent state contains resources outside this range');
        const tags = instance.attributes.tags as Record<string,string> | undefined;
        if (tagged.has(instance.type) && (!tags || tags.CloudProvider !== 'tencent_cloud' || tags.RangeInstanceId !== input.rangeInstanceId || tags.CloudAccountContextId !== input.runtimeConfig?.cloudAccountContextId || tags.CloudAccountUid !== input.runtimeConfig?.accountUid || tags.CreatedBy !== 'cyber-range-platform' || !tags.PlatformCreateJobId || ['PlatformScope','PlatformUserId'].some(key => input.billingTags?.[key] && tags[key] !== input.billingTags[key]))) throw new Error('Tencent range state ownership or creation source cannot be verified');
        if (instance.type === 'tencentcloud_instance' && (typeof instance.attributes.client_token !== 'string' || instance.attributes.client_token !== tags?.CreationIntentId || typeof instance.attributes.action_timer_terminate_at !== 'string')) throw new Error('Tencent CVM state lacks a frozen idempotent creation and termination intent');
      }
      if (instance.type.startsWith('alicloud_')) {
        const tagTypes = new Set(['alicloud_vpc', 'alicloud_vswitch', 'alicloud_network_acl', 'alicloud_security_group', 'alicloud_instance', 'alicloud_network_interface', 'alicloud_nat_gateway', 'alicloud_eip_address']);
        const relationTypes = new Set(['alicloud_vpc_ipv4_cidr_block', 'alicloud_security_group_rule', 'alicloud_network_interface_attachment', 'alicloud_eip_association', 'alicloud_snat_entry', 'alicloud_forward_entry']);
        if (instance.module !== 'module.range' || (!tagTypes.has(instance.type) && !relationTypes.has(instance.type)))
          throw new Error('OpenTofu state contains resources outside this range');
        const tags = instance.attributes.tags as Record<string, unknown> | undefined;
        if (tagTypes.has(instance.type) && tags?.range_instance_id !== input.rangeInstanceId && tags?.RangeInstanceId !== input.rangeInstanceId)
          throw new Error('OpenTofu range resource ownership could not be verified');
        if (tagTypes.has(instance.type) && ['CloudAccountContextId', 'CloudAccountUid'].some(key => input.billingTags?.[key] && tags?.[key] !== input.billingTags[key]))
          throw new Error('OpenTofu range resource source account could not be verified');
      }
      if (['alicloud_vpc','tencentcloud_vpc'].includes(instance.type)) {
        if (summary.vpcId && summary.vpcId !== instance.attributes.id) throw new Error('OpenTofu state contains multiple VPCs');
        summary.vpcId = instance.attributes.id as string;
      }
      if (instance.type === 'openstack_networking_network_v2' && typeof instance.attributes.id === 'string') {
        if (!summary.vpcId) {
          summary.vpcId = instance.attributes.id;
        }
        const netValues = ((summary as ProvisioningResourceSummary).networkIds ?? Object.create(null)) as Record<string, string>;
        addResourceId(netValues, instance.address, instance.attributes.id);
        (summary as ProvisioningResourceSummary).networkIds = netValues;
      }
      if (instance.type === 'openstack_networking_router_v2' && typeof instance.attributes.id === 'string') {
        const values = (summary.natGatewayIds ?? Object.create(null)) as Record<string, string>;
        const routerKey = instance.address.includes('.external[')
          ? 'external'
          : instance.address.includes('.internal[')
            ? 'internal'
            : resourceInstanceKey(instance.address);
        values[routerKey] = instance.attributes.id;
        summary.natGatewayIds = values;
        continue;
      }
      if (instance.type === 'openstack_networking_port_v2' && typeof instance.attributes.id === 'string') {
        const portKey = resourceInstanceKey(instance.address);
        const portValues = ((summary as ProvisioningResourceSummary).portIds ?? Object.create(null)) as Record<string, string>;
        addResourceId(portValues, instance.address, instance.attributes.id);
        (summary as ProvisioningResourceSummary).portIds = portValues;
        if (!portKey.endsWith('-0') && instance.address.includes('.nics[')) {
          const values = (summary.secondaryNetworkInterfaceIds ?? Object.create(null)) as Record<string, string>;
          addResourceId(values, instance.address, instance.attributes.id);
          summary.secondaryNetworkInterfaceIds = values;
        }
      }
      const field = fields[instance.type];
      if (field) {
        const values = (summary[field] ?? Object.create(null)) as Record<string, string>;
        addResourceId(values, instance.address, instance.attributes.id as string);
        (summary as Record<string, unknown>)[field] = values;
      }
      if (['alicloud_instance','tencentcloud_instance'].includes(instance.type) && typeof instance.attributes.system_disk_id === 'string' && instance.attributes.system_disk_id)
        addResourceId(summary.systemDiskIds ??= Object.create(null), instance.address, instance.attributes.system_disk_id);
    }
    if (input.runtimeConfig?.provider === 'alibaba_cloud' && input.onExecutionZoneRecovered) {
      const variables = JSON.parse(await fs.readFile(path.join(dir, 'range.auto.tfvars.json'), 'utf8'));
      if (variables.zone_id !== input.runtimeConfig.defaultZoneId) {
        if (!state.instances.some(resource => resource.type === 'alicloud_instance')
          || !input.assertRecoveryClaim || !input.assertRecoverySourceJob)
          throw new Error('Execution zone recovery requires original native host state and its active claim');
        assertRangeStateOwnership(state, variables, input.runtimeConfig, input.rangeInstanceId, input.billingTags);
        const pending = await readPendingApplyEvidence(dir);
        assertPendingApplyAncestor(state, pending);
        const sourceJobId = variables.tags?.PlatformCreateJobId;
        if (typeof sourceJobId !== 'string' || !sourceJobId || pending && pending.sourceProvisionJobId !== sourceJobId)
          throw new Error('Execution zone recovery has no matching original apply source');
        await input.assertRecoverySourceJob(sourceJobId);
        await input.assertRecoveryClaim();
        await input.onExecutionZoneRecovered(variables.zone_id);
      }
    }
    return summary;
  }

  private async prepareDestroyWorkspace(input: RangeProvisionDestroyInput): Promise<PreparedWorkspace | null> {
    const workspaceDir = path.join(this.workspacesRootDir, input.rangeInstanceId);
    const existingState = await readWorkspaceState(workspaceDir, input.requirePersistedState === true);
    if (!existingState) {
      return null;
    }

    await this.inspectResources(input);
    const varsFileName = input.instanceMode === 'single' ? 'terraform.tfvars.json' : 'range.auto.tfvars.json';
    const varsFilePath = path.join(workspaceDir, varsFileName);
    for (const file of ['main.tf', 'variables.tf', 'outputs.tf', 'versions.tf', varsFileName]) {
      await assertFileExists(path.join(workspaceDir, file), 'Persisted OpenTofu destroy configuration is missing');
    }
    if (input.runtimeConfig?.provider === 'tencent_cloud') await this.assertTencentWorkspaceIdentity(workspaceDir, input);
    else if (input.runtimeConfig?.provider === 'openstack') await this.assertOpenStackWorkspaceIdentity(workspaceDir, input);
    else await migrateAliCloudWorkspaceProvider(workspaceDir);

    const { env: runnerEnv, cleanup: cleanupRunnerEnv } = await this.buildRunnerEnvWithCleanup(input.runtimeConfig, workspaceDir);
    return {
      workspaceDir,
      planFilePath: path.join(workspaceDir, 'range.tfplan'),
      outputsFilePath: path.join(workspaceDir, 'outputs.json'),
      varsFilePath,
      runnerEnv,
      cleanupRunnerEnv,
      hasPriorState: Boolean(existingState.instances.length),
    };
  }

  private async prepareWorkspace(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    options: {
      preserveWorkspaceState: boolean;
      requireRuntimePasswords: boolean;
    },
  ): Promise<PreparedWorkspace> {
    if (input.instanceMode === 'single') {
      return this.prepareSingleInstanceWorkspace(input, options);
    }

    const moduleDir = path.resolve(this.projectRootDir, input.templateModulePath);
    if (input.runtimeConfig?.provider === 'tencent_cloud' && input.templateModulePath !== 'infra/opentofu/modules/tencentcloud-enterprise-range') throw new Error('Tencent range module must match its cloud provider');
    if (input.runtimeConfig?.provider === 'openstack' && input.templateModulePath !== 'infra/opentofu/modules/openstack-enterprise-range') throw new Error('OpenStack range module must match its cloud provider');
    const workspaceDir = path.join(this.workspacesRootDir, input.rangeInstanceId);
    const planFilePath = path.join(workspaceDir, 'range.tfplan');
    const outputsFilePath = path.join(workspaceDir, 'outputs.json');
    const varsFilePath = path.join(workspaceDir, 'range.auto.tfvars.json');
    let priorState: WorkspaceState | null = null;
    const vmResourceTypes = ['alicloud_instance', 'tencentcloud_instance', 'openstack_compute_instance_v2'];

    await assertDirectoryExists(moduleDir, 'OpenTofu module path does not exist');
    if (options.preserveWorkspaceState) {
      priorState = await assertWorkspaceCanApply(workspaceDir, input.requirePersistedState === true);
      if (Object.keys(input.knownResourceSummary?.hostIds ?? {}).length
        && !priorState?.instances.some(resource => vmResourceTypes.includes(resource.type))) {
        throw new Error('Original host state is missing but its exact platform inventory remains; recovery is required without recreating the range');
      }
      if (input.runtimeConfig?.provider === 'tencent_cloud') await this.assertTencentWorkspaceIdentity(workspaceDir, input);
      if (input.runtimeConfig?.provider === 'openstack') await this.assertOpenStackWorkspaceIdentity(workspaceDir, input);
    } else {
      if (input.requirePersistedState) throw new Error('OpenTofu state recovery is required before proceeding; persisted workspace was preserved');
      await assertUnusedWorkspace(workspaceDir);
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
    await fs.mkdir(workspaceDir, { recursive: true });

    const wrapperFiles: Record<string,string> =
      input.runtimeConfig?.provider === 'tencent_cloud'
        ? {}
        : buildRootWrapperFiles(moduleDir, input.runtimeConfig?.provider ?? 'alibaba_cloud', {
            endpointOverrides: input.runtimeConfig?.providerConfig?.endpointOverrides,
          });

    await Promise.all(
      Object.entries(wrapperFiles).map(async ([fileName, contents]) => {
        await fs.writeFile(path.join(workspaceDir, fileName), contents, 'utf8');
      }),
    );

    let priorVariables: Record<string, any> | undefined;
    if (priorState?.instances.some(resource => vmResourceTypes.includes(resource.type))) {
      try { priorVariables = JSON.parse(await fs.readFile(varsFilePath, 'utf8')); }
      catch { throw new Error('Existing host startup data cannot be verified; persisted variables were preserved'); }
      assertRangeStateOwnership(priorState, priorVariables!, input.runtimeConfig!, input.rangeInstanceId, input.billingTags);
      if (!('changeApproval' in input) || !input.changeApproval) throw new Error('Runtime topology update requires a confirmed preview; persisted variables were preserved');
      assertRangeStateMatchesInventory(priorState, input.knownResourceSummary, input.runtimeConfig!);
    }
    let variables = await this.buildVariables(input, {
      requireRuntimePasswords: options.requireRuntimePasswords,
      ...(priorState && priorVariables ? { priorState, priorVariables } : {}),
    });
    if (priorState && priorVariables) {
      variables = preserveDeployedRangeUserData(input, priorState, priorVariables, variables);
      variables = preserveDeployedRangeHostFacts(priorState, priorVariables, variables, input.runtimeConfig!);
    }
    if ('onExecutionZoneSelected' in input && input.onExecutionZoneSelected && input.runtimeConfig?.provider !== 'openstack') {
      await input.onExecutionZoneSelected(variables.zone_id);
    }
    await fs.writeFile(
      varsFilePath,
      `${JSON.stringify(variables, null, 2)}\n`,
      input.runtimeConfig?.provider === 'openstack' ? { mode: 0o600 } : 'utf8',
    );

    if (input.runtimeConfig?.provider === 'openstack') {
      await fs.writeFile(
        path.join(workspaceDir, 'openstack-range-identity.json'),
        JSON.stringify(this.openStackWorkspaceIdentity(input)),
        { mode: 0o600 },
      );
    }

    if (input.runtimeConfig?.provider === 'tencent_cloud') {
      const values = variables as Record<string,unknown>;
      const lines = Object.keys(values).map(key => `  ${key} = var.${key}`).join('\n');
      const files = {
        'main.tf': `provider "tencentcloud" { region = var.region }\nmodule "range" {\n source = ${JSON.stringify(moduleDir)}\n${lines}\n}\n`,
        'variables.tf': Object.keys(values).map(key => key === 'host_passwords' ? `variable "${key}" {\n type = map(string)\n sensitive = true\n}` : `variable "${key}" { type = any }`).join('\n'),
        'outputs.tf': 'output "public_entry" { value = module.range.public_entry }\noutput "resource_summary" { value = module.range.resource_summary }\n',
        'versions.tf': 'terraform {\n required_providers {\n  tencentcloud = { source = "tencentcloudstack/tencentcloud", version = "= 1.83.34-range.1" }\n }\n}\n',
        'tencent-range-identity.json': JSON.stringify(this.tencentWorkspaceIdentity(input)),
      };
      await Promise.all(Object.entries(files).map(([name,contents]) => fs.writeFile(path.join(workspaceDir,name),contents,{ mode: 0o600 })));
    }
    const { env: runnerEnv, cleanup: cleanupRunnerEnv } = await this.buildRunnerEnvWithCleanup(input.runtimeConfig, workspaceDir);

    return {
      workspaceDir,
      planFilePath,
      outputsFilePath,
      varsFilePath,
      runnerEnv,
      cleanupRunnerEnv,
      hasPriorState: Boolean(priorState?.instances.length),
      renderedVariables: variables,
      ...(priorState && priorVariables ? { priorState, priorVariables, renderedVariables: variables } : {}),
    };
  }

  private async prepareSingleInstanceWorkspace(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    options: {
      preserveWorkspaceState: boolean;
      requireRuntimePasswords: boolean;
    },
  ): Promise<PreparedWorkspace> {
    const singleInstanceConfig = input.singleInstanceConfig;
    const singleNetworkProfile = input.singleNetworkProfile;

    if (!singleInstanceConfig) {
      throw new Error('Single instance config missing');
    }

    if (!singleNetworkProfile) {
      throw new Error('Single instance network profile missing');
    }

    const moduleDir = path.resolve(this.projectRootDir, input.templateModulePath);
    const workspaceDir = path.join(this.workspacesRootDir, input.rangeInstanceId);
    const planFilePath = path.join(workspaceDir, 'single-instance.tfplan');
    const outputsFilePath = path.join(workspaceDir, 'outputs.json');
    const varsFilePath = path.join(workspaceDir, 'terraform.tfvars.json');

    let priorState: WorkspaceState | null = null;
    await assertDirectoryExists(moduleDir, 'OpenTofu module path does not exist');
    if (options.preserveWorkspaceState) {
      priorState = await assertWorkspaceCanApply(workspaceDir, input.requirePersistedState === true);
    } else {
      if (input.requirePersistedState) throw new Error('OpenTofu state recovery is required before proceeding; persisted workspace was preserved');
      await assertUnusedWorkspace(workspaceDir);
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
    await fs.mkdir(workspaceDir, { recursive: true });

    const files = await this.buildSingleInstanceWorkspaceFiles({
      moduleSource: moduleDir,
      rangeInstanceId: input.rangeInstanceId,
      runtimeConfig: input.runtimeConfig,
      runtimeCredentials: input.runtimeCredentials,
      requireRuntimePasswords: options.requireRuntimePasswords,
      singleInstanceConfig,
      singleNetworkProfile,
    });

    await Promise.all(
      Object.entries(files).map(async ([fileName, contents]) => {
        await fs.writeFile(path.join(workspaceDir, fileName), contents, 'utf8');
      }),
    );

    return {
      workspaceDir,
      planFilePath,
      outputsFilePath,
      varsFilePath,
      runnerEnv: await this.buildRunnerEnv(input.runtimeConfig),
      hasPriorState: Boolean(priorState?.instances.length),
    };
  }

  private async buildVariables(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    options: { requireRuntimePasswords: boolean; priorState?: WorkspaceState; priorVariables?: Record<string, any> },
  ) {
    const plan = buildEnterpriseProvisionPlan({
      rangeInstanceId: input.rangeInstanceId,
      templateModulePath: input.templateModulePath,
      topologySpec: input.topologySpec,
      compiledProvisionSpec: input.compiledProvisionSpec,
      compiledSpec: input.compiledSpec,
      allocatedCidr: input.allocatedCidr,
    });
    const runtimeConfig = this.resolveRuntimeConfig(input.runtimeConfig);
    if (runtimeConfig.provider === 'tencent_cloud') return this.buildTencentVariables(input, plan, runtimeConfig, options);
    if (runtimeConfig.provider === 'openstack') return this.buildOpenStackVariables(input, plan, runtimeConfig, options);
    const hostProvisioningHints = buildHostInstanceResolutionHints(
      input.compiledProvisionSpec,
      input.compiledSpec,
      input.topologyGraph,
    );
    let zoneId = options.priorVariables?.zone_id ?? runtimeConfig.defaultZoneId;
    let attemptedZones: ProvisioningAttemptedZoneSummary[] = [];
    let hostInstanceTypes: Record<string, string>;
    const requestedInstanceType = normalizeOptionalEnvValue(
      this.env.OPENTOFU_INSTANCE_TYPE ?? this.env.ALICLOUD_INSTANCE_TYPE,
    );
    const systemDiskCategory = this.readSystemDiskCategory();
    const deployedKeys = new Set(options.priorState?.instances.filter(resource => resource.type === 'alicloud_instance').map(resource => resourceInstanceKey(resource.address)) ?? []);
    const newPlan = { ...plan, hostDefinitions: plan.hostDefinitions.filter(host => !deployedKeys.has(host.key)) };
    const hostInstanceTypeRequests = this.buildHostInstanceTypeRequests({
      plan: newPlan,
      hostProvisioningHints,
    });
    const requiresMultiNicCapacityScheduling = hostInstanceTypeRequests.some(
      (host) => (host.networkInterfaceCount ?? 1) > 2,
    );

    const hostImageIds = resolveFinalHostImageIds({
      hostProvisioningHints,
      hostKeys: plan.hostDefinitions.map((host) => host.key),
      preferredHostKey: plan.entryHostKey,
    });
    for (const host of options.priorVariables?.hosts ?? []) if (deployedKeys.has(host.key) && hostImageIds) hostImageIds[host.key] = host.image_id ?? options.priorVariables!.image_id;
    const preResolvedImageId =
      hostImageIds?.[plan.entryHostKey] ??
      Object.values(hostImageIds ?? {})[0] ??
      options.priorVariables?.image_id ??
      null;

    const schedulePromise = (async () => {
      if (
        hostInstanceTypeRequests.length > 0 && (requiresMultiNicCapacityScheduling ||
        hostInstanceTypeRequests.some(host => host.exactResources) ||
        (this.enableZoneScheduling &&
          (!requestedInstanceType || requestedInstanceType.toLowerCase() === 'auto')))
      ) {
        const zoneSelection = await selectZoneAndHostInstanceTypes({
          regionId: runtimeConfig.defaultRegion,
          defaultZoneId: zoneId,
          ...(systemDiskCategory ? { systemDiskCategory } : {}),
          hostRequests: hostInstanceTypeRequests,
          account: {
            accessKeyId: runtimeConfig.accessKeyId,
            accessKeySecret: runtimeConfig.accessKeySecret,
          },
        });
        if (options.priorState && zoneSelection.selectedZoneId !== zoneId) throw new Error('No compatible new-host instance type is available in the original deployed zone; existing hosts were preserved');
        return {
          zoneId: zoneSelection.selectedZoneId,
          attemptedZones: zoneSelection.attemptedZones,
          hostInstanceTypes: zoneSelection.hostInstanceTypes,
        };
      }
      return {
        zoneId,
        attemptedZones: [] as ProvisioningAttemptedZoneSummary[],
        hostInstanceTypes: await this.resolveHostInstanceTypes({
          plan: newPlan,
          hostProvisioningHints,
          runtimeConfig: { ...runtimeConfig, defaultZoneId: zoneId },
        }),
      };
    })();

    const resolveImageMetadata = async (resolvedImageId: string) => {
      const uniqueNewImageIds = options.requireRuntimePasswords
        ? [...new Set(newPlan.hostDefinitions.map((host) => hostImageIds?.[host.key] ?? resolvedImageId))]
        : [];
      const [windowsDnsImages, diskCapacities] = await Promise.all([
        options.requireRuntimePasswords
          ? resolveAliyunWindowsDnsHostImages({
              hosts: newPlan.hostDefinitions,
              hostImageIds: hostImageIds ?? {},
              fallbackImageId: resolvedImageId,
              runtimeConfig,
              skipImageOsCheck: this.env.ALICLOUD_DNS_SKIP_IMAGE_OS_CHECK === 'true',
            })
          : Promise.resolve(undefined),
        options.requireRuntimePasswords
          ? runWithBoundedConcurrency(uniqueNewImageIds, 4, async (selectedImageId) => [
              selectedImageId,
              (await readAliyunImageSystemDisk(runtimeConfig, selectedImageId)).minimumSystemDiskSize,
            ] as const)
          : Promise.resolve([] as Array<readonly [string, number]>),
      ]);
      return {
        imageId: resolvedImageId,
        windowsDnsImages,
        capacities: new Map<string, number>(diskCapacities),
      };
    };

    // When host images are explicitly frozen (all modern templates), overlap zone scheduling with image metadata checks.
    let scheduleResult: Awaited<typeof schedulePromise>;
    let imageMetadata: Awaited<ReturnType<typeof resolveImageMetadata>>;
    if (preResolvedImageId) {
      const [scheduleOutcome, imageMetadataOutcome] = await Promise.allSettled([
        schedulePromise,
        resolveImageMetadata(preResolvedImageId),
      ]);
      if (scheduleOutcome.status === 'rejected') throw scheduleOutcome.reason;
      if (imageMetadataOutcome.status === 'rejected') throw imageMetadataOutcome.reason;
      scheduleResult = scheduleOutcome.value;
      imageMetadata = imageMetadataOutcome.value;
    } else {
      scheduleResult = await schedulePromise;
      const resolvedImageId = await this.resolveImageId(runtimeConfig);
      imageMetadata = await resolveImageMetadata(resolvedImageId);
    }
    zoneId = scheduleResult.zoneId;
    attemptedZones = scheduleResult.attemptedZones;
    hostInstanceTypes = scheduleResult.hostInstanceTypes;
    for (const host of options.priorVariables?.hosts ?? []) if (deployedKeys.has(host.key)) hostInstanceTypes[host.key] = host.instance_type ?? options.priorVariables!.instance_type;

    const preferredHostInstanceType =
      hostInstanceTypes[plan.entryHostKey] ?? hostInstanceTypes[plan.hostDefinitions[0]?.key ?? ''];
    const instanceType = preferredHostInstanceType
      ? preferredHostInstanceType
      : options.priorVariables?.instance_type ?? await this.resolveInstanceType({ ...runtimeConfig, defaultZoneId: zoneId });
    const imageId = imageMetadata.imageId;
    const hostWindows = options.requireRuntimePasswords
      ? {
          ...Object.fromEntries(plan.hostDefinitions.filter(host => deployedKeys.has(host.key) && host.dns).map(host => [host.key, true])),
          ...imageMetadata.windowsDnsImages,
        }
      : undefined;
    const hostPasswords = Object.fromEntries(
      plan.hostDefinitions.map((host) => [
        host.key,
        options.requireRuntimePasswords
          ? requireRuntimePassword(input.runtimeCredentials, host.key)
          : DESTROY_PLACEHOLDER_PASSWORD,
      ]),
    );
    const passwordHostKey = plan.hostDefinitions.some((host) => host.key === plan.entryHostKey)
      ? plan.entryHostKey
      : plan.hostDefinitions[0]?.key;
    const instancePassword =
      options.requireRuntimePasswords && passwordHostKey
        ? requireRuntimePassword(input.runtimeCredentials, passwordHostKey)
        : DESTROY_PLACEHOLDER_PASSWORD;
    const hostSystemDiskSizes: Record<string, number> = {};
    if (options.requireRuntimePasswords) {
      const capacities = imageMetadata.capacities;
      const defaultSize = Number(this.env.OPENTOFU_SYSTEM_DISK_SIZE ?? 40);
      for (const host of newPlan.hostDefinitions) {
        const selectedImageId = hostImageIds?.[host.key] ?? imageId;
        if (capacities.get(selectedImageId)! > defaultSize) hostSystemDiskSizes[host.key] = capacities.get(selectedImageId)!;
      }
    }
    for (const host of plan.hostDefinitions.filter(host => deployedKeys.has(host.key))) {
      const priorHost = options.priorVariables?.hosts.find((old: any) => old.key === host.key);
      const size = priorHost?.system_disk_size ?? options.priorVariables?.system_disk_size;
      if (size !== undefined) hostSystemDiskSizes[host.key] = size;
    }
    return this.renderer.render({
      plan,
      rangeInstanceId: input.rangeInstanceId,
      zoneId,
      attemptedZones,
      instanceType,
      hostInstanceTypes,
      imageId,
      hostImageIds,
      ...(Object.keys(hostSystemDiskSizes).length ? { hostSystemDiskSizes } : {}),
      ...(hostWindows ? { hostWindows } : {}),
      hostPasswords,
      instancePassword,
      tags: {
        range_instance_id: input.rangeInstanceId,
        ...(input.billingTags ?? {}),
      },
      allowedIngressCidr: this.env.OPENTOFU_ALLOWED_INGRESS_CIDR ?? '0.0.0.0/0',
      ...(this.env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT
        ? {
            internetMaxBandwidthOut: Number(this.env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT),
          }
        : {}),
      ...(systemDiskCategory
        ? {
            systemDiskCategory,
          }
        : {}),
      ...(this.env.OPENTOFU_SYSTEM_DISK_SIZE
        ? {
            systemDiskSize: Number(this.env.OPENTOFU_SYSTEM_DISK_SIZE),
          }
        : {}),
    });
  }

  private async buildSingleInstanceWorkspaceFiles(input: {
    moduleSource: string;
    rangeInstanceId: string;
    runtimeConfig?: ResolvedProvisioningRuntimeConfig;
    runtimeCredentials?: RangeRuntimeCredentials;
    requireRuntimePasswords?: boolean;
    singleInstanceConfig: SingleInstanceConfig;
    singleNetworkProfile: SingleInstanceNetworkProfileRecord;
    billingTags?: Record<string, string>;
  }) {
    const assignedVswitchId =
      input.singleInstanceConfig.assignedVswitchId?.trim() || input.singleNetworkProfile.vswitchIds[0];
    const assignedVswitchIndex = input.singleNetworkProfile.vswitchIds.indexOf(assignedVswitchId);

    if (assignedVswitchIndex < 0) {
      throw new Error(`Assigned single-instance vSwitch not found in persisted profile: ${assignedVswitchId}`);
    }

    const instancePassword = input.requireRuntimePasswords === false
      ? DESTROY_PLACEHOLDER_PASSWORD
      : requireRuntimePassword(input.runtimeCredentials, input.singleInstanceConfig.hostKey);
    const requestedInstanceType = normalizeOptionalEnvValue(
      this.env.OPENTOFU_INSTANCE_TYPE ?? this.env.ALICLOUD_INSTANCE_TYPE,
    );
    const preferredInstanceTypes = resolvePreferredInstanceTypes(
      input.singleInstanceConfig.cpu,
      input.singleInstanceConfig.memory,
    );
    const singleRuntimeConfig = input.runtimeConfig
      ? this.resolveRuntimeConfig(input.runtimeConfig)
      : this.resolveRuntimeConfig({
          accessKeyId: this.env.ALICLOUD_ACCESS_KEY ?? '',
          accessKeySecret: this.env.ALICLOUD_SECRET_KEY ?? '',
          defaultRegion: input.singleNetworkProfile.regionId,
          defaultZoneId: input.singleNetworkProfile.zoneId,
        });
    const instanceType =
      requestedInstanceType && requestedInstanceType.toLowerCase() !== 'auto'
        ? requestedInstanceType
        : await this.resolveInstanceType(singleRuntimeConfig, preferredInstanceTypes);
    const systemDiskCategory = this.readSystemDiskCategory();

    return {
      ...buildSingleInstanceRootWrapperFiles(input.moduleSource),
      'terraform.tfvars.json': JSON.stringify({
        resource_name_prefix: input.rangeInstanceId,
        instance_name: buildSingleInstanceName(input.singleInstanceConfig),
        host_name: input.singleInstanceConfig.hostName,
        host_key: input.singleInstanceConfig.hostKey,
        zone_id: input.singleNetworkProfile.zoneId,
        vpc_cidr: input.singleNetworkProfile.vpcCidr,
        vswitch_cidr: input.singleNetworkProfile.vswitchCidrs[assignedVswitchIndex],
        existing_vpc_id: input.singleNetworkProfile.vpcId,
        existing_vswitch_id: assignedVswitchId,
        existing_security_group_id: input.singleNetworkProfile.securityGroupId,
        image_id: input.singleInstanceConfig.imageId,
        instance_type: instanceType,
        instance_password: instancePassword,
        ...(this.env.OPENTOFU_ALLOWED_INGRESS_CIDR
          ? {
              allowed_ingress_cidr: this.env.OPENTOFU_ALLOWED_INGRESS_CIDR,
            }
          : {}),
        ...(this.env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT
          ? {
              internet_max_bandwidth_out: Number(this.env.OPENTOFU_INTERNET_MAX_BANDWIDTH_OUT),
            }
          : {}),
        ...(systemDiskCategory
          ? {
              system_disk_category: systemDiskCategory,
            }
          : {}),
        system_disk_size: input.singleInstanceConfig.systemDiskSize,
        tags: {
          instance_mode: 'single',
          host_key: input.singleInstanceConfig.hostKey,
          base_name: input.singleInstanceConfig.baseName,
          ...(input.billingTags ?? {}),
        },
      }),
    };
  }

  private async resolveInstanceType(
    runtimeConfig: ResolvedProvisioningRuntimeConfig,
    preferredInstanceTypes?: readonly string[],
  ) {
    const requestedInstanceType = normalizeOptionalEnvValue(
      this.env.OPENTOFU_INSTANCE_TYPE ?? this.env.ALICLOUD_INSTANCE_TYPE,
    );

    if (requestedInstanceType && requestedInstanceType.toLowerCase() !== 'auto') {
      return requestedInstanceType;
    }
    const systemDiskCategory = this.readSystemDiskCategory();

    return this.availableInstanceTypeResolver({
      accessKey: runtimeConfig.accessKeyId,
      secretKey: runtimeConfig.accessKeySecret,
      regionId: runtimeConfig.defaultRegion,
      zoneId: runtimeConfig.defaultZoneId,
      ...(systemDiskCategory ? { systemDiskCategory } : {}),
      preferredInstanceTypes:
        preferredInstanceTypes && preferredInstanceTypes.length > 0
          ? [...preferredInstanceTypes]
          : readInstanceTypePreferences(this.env),
    });
  }

  private async resolveHostInstanceTypes(input: {
    plan: ReturnType<typeof buildEnterpriseProvisionPlan>;
    hostProvisioningHints: Map<string, HostInstanceResolutionHint>;
    runtimeConfig: ResolvedProvisioningRuntimeConfig;
  }) {
    const requestedInstanceType = normalizeOptionalEnvValue(
      this.env.OPENTOFU_INSTANCE_TYPE ?? this.env.ALICLOUD_INSTANCE_TYPE,
    );

    if (requestedInstanceType && requestedInstanceType.toLowerCase() !== 'auto') {
      return Object.fromEntries(
        input.plan.hostDefinitions.map((host) => [host.key, requestedInstanceType]),
      );
    }

    const systemDiskCategory = this.readSystemDiskCategory();
    const defaultPreferences = readInstanceTypePreferences(this.env);
    const resolutionCache = new Map<string, Promise<string>>();
    const resolvedHostInstanceTypes: Record<string, string> = {};

    for (const host of input.plan.hostDefinitions) {
      const resolutionPolicy = resolveHostInstanceTypePolicy({
        runtimeSelections: input.plan.runtimeSelections.instanceTypePolicies,
        runtimeHint: input.hostProvisioningHints.get(host.key),
      });
      if (resolutionPolicy.fixedInstanceType) {
        resolvedHostInstanceTypes[host.key] = resolutionPolicy.fixedInstanceType;
        continue;
      }

      const preferredInstanceTypes =
        resolutionPolicy.preferredInstanceTypes.length > 0
          ? resolutionPolicy.preferredInstanceTypes
          : defaultPreferences;
      const cacheKey = `${resolutionPolicy.strictPreferredInstanceTypes ? 'strict' : 'loose'}:${preferredInstanceTypes.join(',')}`;

      let resolutionPromise = resolutionCache.get(cacheKey);
      if (!resolutionPromise) {
        resolutionPromise = this.availableInstanceTypeResolver({
          accessKey: input.runtimeConfig.accessKeyId,
          secretKey: input.runtimeConfig.accessKeySecret,
          regionId: input.runtimeConfig.defaultRegion,
          zoneId: input.runtimeConfig.defaultZoneId,
          ...(systemDiskCategory ? { systemDiskCategory } : {}),
          preferredInstanceTypes,
          ...(resolutionPolicy.strictPreferredInstanceTypes
            ? { strictPreferredInstanceTypes: true }
            : {}),
        });
        resolutionCache.set(cacheKey, resolutionPromise);
      }

      resolvedHostInstanceTypes[host.key] = await resolutionPromise;
    }

    return resolvedHostInstanceTypes;
  }

  private buildHostInstanceTypeRequests(input: {
    plan: ReturnType<typeof buildEnterpriseProvisionPlan>;
    hostProvisioningHints: Map<string, HostInstanceResolutionHint>;
  }) {
    const requestedInstanceType = normalizeOptionalEnvValue(
      this.env.OPENTOFU_INSTANCE_TYPE ?? this.env.ALICLOUD_INSTANCE_TYPE,
    );
    const defaultPreferences = readInstanceTypePreferences(this.env);
    const networkInterfaceCountByHost = new Map(
      input.plan.hostNetworkInterfaces.map((hostNetworkInterfaces) => [
        hostNetworkInterfaces.hostKey,
        Math.max(1, hostNetworkInterfaces.interfaces.length),
      ]),
    );

    return input.plan.hostDefinitions.map((host) => {
      const runtimeHint = input.hostProvisioningHints.get(host.key);
      const networkInterfaceCount = networkInterfaceCountByHost.get(host.key) ?? 1;

      if (requestedInstanceType && requestedInstanceType.toLowerCase() !== 'auto') {
        return {
          hostKey: host.key,
          ...(typeof runtimeHint?.requestedCpu === 'number' ? { cpu: runtimeHint.requestedCpu } : {}),
          ...(typeof runtimeHint?.requestedMemoryGiB === 'number'
            ? { memoryGiB: runtimeHint.requestedMemoryGiB }
            : {}),
          networkInterfaceCount,
          preferredInstanceTypes: [requestedInstanceType],
          strictPreferredInstanceTypes: true,
        };
      }

      const resolutionPolicy = resolveHostInstanceTypePolicy({
        runtimeSelections: input.plan.runtimeSelections.instanceTypePolicies,
        runtimeHint,
      });

      const cpu = runtimeHint?.requestedCpu;
      const memory = runtimeHint?.requestedMemoryGiB;
      // Imported specifications outside the economy presets must never fall back to a different CPU/memory size.
      const exactResources = !resolutionPolicy.fixedInstanceType &&
        resolutionPolicy.preferredInstanceTypes.length === 0 &&
        typeof cpu === 'number' && Number.isSafeInteger(cpu) && cpu > 0 &&
        typeof memory === 'number' && Number.isSafeInteger(memory) && memory > 0;

      return {
        hostKey: host.key,
        ...(typeof runtimeHint?.requestedCpu === 'number' ? { cpu: runtimeHint.requestedCpu } : {}),
        ...(typeof runtimeHint?.requestedMemoryGiB === 'number'
          ? { memoryGiB: runtimeHint.requestedMemoryGiB }
          : {}),
        networkInterfaceCount,
        ...(exactResources ? { exactResources: true } : {}),
        ...(resolutionPolicy.strictPreferredInstanceTypes
          ? { strictPreferredInstanceTypes: true }
          : {}),
        preferredInstanceTypes: resolutionPolicy.fixedInstanceType
          ? [resolutionPolicy.fixedInstanceType]
          : resolutionPolicy.preferredInstanceTypes.length > 0
            ? resolutionPolicy.preferredInstanceTypes
            : exactResources ? [] : [...defaultPreferences],
      };
    });
  }

  private async resolveImageId(runtimeConfig: ResolvedProvisioningRuntimeConfig) {
    const requestedImageId = normalizeOptionalEnvValue(
      this.env.OPENTOFU_IMAGE_ID ?? this.env.ALICLOUD_IMAGE_ID,
    );

    if (requestedImageId && requestedImageId.toLowerCase() !== 'auto') {
      return requestedImageId;
    }

    return this.availableImageIdResolver({
      accessKey: runtimeConfig.accessKeyId,
      secretKey: runtimeConfig.accessKeySecret,
      regionId: runtimeConfig.defaultRegion,
      ...(requestedImageId && requestedImageId.toLowerCase() !== 'auto'
        ? { requestedImageId }
        : {}),
      preferredImageIds: readImageIdPreferences(this.env),
    });
  }

  private async buildRunnerEnvWithCleanup(
    runtimeConfig: ResolvedProvisioningRuntimeConfig = this.resolveRuntimeConfig(),
    workspaceDir?: string,
  ): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
    if (runtimeConfig.provider === 'openstack') {
      const targetWorkspaceDir = workspaceDir ?? this.workspacesRootDir;
      const result = await buildOpenStackRunnerEnv({
        runtimeConfig,
        workspaceDir: targetWorkspaceDir,
        workspacesRootDir: this.workspacesRootDir,
        baseEnv: this.env,
      });
      return { env: result.env, cleanup: result.cleanup };
    }
    return {
      env: await this.buildRunnerEnv(runtimeConfig),
      cleanup: async () => {},
    };
  }

  private async buildRunnerEnv(
    runtimeConfig: ResolvedProvisioningRuntimeConfig = this.resolveRuntimeConfig(),
  ): Promise<NodeJS.ProcessEnv> {
    if (runtimeConfig.provider === 'openstack') {
      const result = await buildOpenStackRunnerEnv({
        runtimeConfig,
        workspaceDir: this.workspacesRootDir,
        workspacesRootDir: this.workspacesRootDir,
        baseEnv: this.env,
      });
      return result.env;
    }
    const tencent = runtimeConfig.provider === 'tencent_cloud';
    const providerZipPath = (tencent ? this.env.TENCENTCLOUD_PROVIDER_ZIP_PATH : this.env.ALICLOUD_PROVIDER_ZIP_PATH)?.trim();

    const runnerEnv: NodeJS.ProcessEnv = {
      // ponytail: keep the runner env tiny; add keys here only for a concrete child-process need.
      ...pickEnv(process.env, RUNNER_ENV_KEYS),
      ...pickEnv(this.env, RUNNER_ENV_KEYS),
      ...(tencent ? { TENCENTCLOUD_SECRET_ID: runtimeConfig.accessKeyId, TENCENTCLOUD_SECRET_KEY: runtimeConfig.accessKeySecret, TENCENTCLOUD_REGION: runtimeConfig.defaultRegion } : { ALICLOUD_ACCESS_KEY: runtimeConfig.accessKeyId, ALICLOUD_SECRET_KEY: runtimeConfig.accessKeySecret, ALICLOUD_REGION: runtimeConfig.defaultRegion }),
    };

    if (normalizeOptionalEnvValue(this.env.OPENTOFU_PASSTHROUGH_PROXY) === '1') {
      Object.assign(runnerEnv, pickEnv(process.env, PROXY_ENV_KEYS), pickEnv(this.env, PROXY_ENV_KEYS));
    }

    return {
      ...runnerEnv,
      ...await prepareOpenTofuProviderEnv({
        provider: runtimeConfig.provider, providerZipPath,
        workspacesRootDir: this.workspacesRootDir,
        unpackedMirrorRootDir: (tencent ? this.env.TENCENTCLOUD_PROVIDER_UNPACKED_MIRROR_ROOT : this.env.OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT)?.trim(),
      }),
    };
  }

  private resolveRuntimeConfig(
    runtimeConfig?: ResolvedProvisioningRuntimeConfig,
  ): ResolvedProvisioningRuntimeConfig {
    if (runtimeConfig?.provider === 'tencent_cloud' && (!runtimeConfig.accessKeyId || !runtimeConfig.accessKeySecret || !runtimeConfig.defaultRegion || !runtimeConfig.defaultZoneId || !runtimeConfig.cloudAccountContextId || !runtimeConfig.accountUid)) throw new Error('Tencent runtime requires a complete frozen account; environment fallback is forbidden');
    if (runtimeConfig?.provider === 'openstack') {
      if (!runtimeConfig.accessKeyId || !runtimeConfig.accessKeySecret || !runtimeConfig.defaultRegion || !runtimeConfig.cloudAccountContextId || !runtimeConfig.accountUid || !runtimeConfig.providerConfig) {
        throw new Error('OpenStack runtime requires a complete frozen account and providerConfig; environment fallback is forbidden');
      }
      return {
        ...runtimeConfig,
        defaultRegion: runtimeConfig.defaultRegion.trim(),
        defaultZoneId: runtimeConfig.defaultZoneId?.trim() ?? '',
      };
    }
    return {
      ...runtimeConfig,
      accessKeyId:
        normalizeOptionalEnvValue(runtimeConfig?.accessKeyId) ??
        requireEnvValue(this.env.ALICLOUD_ACCESS_KEY, 'ALICLOUD_ACCESS_KEY'),
      accessKeySecret:
        normalizeOptionalEnvValue(runtimeConfig?.accessKeySecret) ??
        requireEnvValue(this.env.ALICLOUD_SECRET_KEY, 'ALICLOUD_SECRET_KEY'),
      defaultRegion:
        normalizeOptionalEnvValue(runtimeConfig?.defaultRegion) ??
        requireEnvValue(this.env.ALICLOUD_REGION, 'ALICLOUD_REGION'),
      defaultZoneId:
        normalizeOptionalEnvValue(runtimeConfig?.defaultZoneId) ??
        requireEnvValue(this.env.ALICLOUD_ZONE_ID, 'ALICLOUD_ZONE_ID'),
    };
  }

  private openStackWorkspaceIdentity(input: RangeProvisionCreateInput | RangeProvisionDestroyInput) {
    const account = input.runtimeConfig;
    if (account?.provider !== 'openstack' || !account.cloudAccountContextId || !account.accountUid) {
      throw new Error('OpenStack workspace requires a verified frozen account');
    }
    return {
      provider: account.provider,
      cloudAccountContextId: account.cloudAccountContextId,
      cloudAccountUid: account.accountUid,
      regionId: account.defaultRegion,
      zoneId: account.defaultZoneId ?? '',
      rangeInstanceId: input.rangeInstanceId,
    };
  }

  private async assertOpenStackWorkspaceIdentity(
    dir: string,
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
  ) {
    const actual = JSON.parse(await fs.readFile(path.join(dir, 'openstack-range-identity.json'), 'utf8'));
    if (JSON.stringify(actual) !== JSON.stringify(this.openStackWorkspaceIdentity(input))) {
      throw new Error('OpenStack workspace differs from frozen provider/account/region identity');
    }
  }

  private async buildOpenStackVariables(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    plan: ReturnType<typeof buildEnterpriseProvisionPlan>,
    account: ResolvedProvisioningRuntimeConfig,
    options: { requireRuntimePasswords: boolean; priorState?: WorkspaceState; priorVariables?: Record<string, any> },
  ) {
    const hints = buildHostInstanceResolutionHints(input.compiledProvisionSpec, input.compiledSpec, input.topologyGraph);
    const deployedKeys = new Set(
      options.priorState?.instances
        .filter((resource) => resource.type === 'openstack_compute_instance_v2')
        .map((resource) => resourceInstanceKey(resource.address)) ?? [],
    );
    const addedHosts = plan.hostDefinitions.filter((host) => !deployedKeys.has(host.key));
    const images: Record<string, string> = Object.fromEntries(
      plan.hostDefinitions.map((host) => [host.key, hints.get(host.key)?.finalImageId ?? '']),
    );
    const bootFromVolume = account.providerConfig?.bootFromVolume === true;
    const defaultDiskSize = Number(this.env.OPENTOFU_SYSTEM_DISK_SIZE ?? 40);

    const openStackClient =
      options.requireRuntimePasswords || addedHosts.length > 0 || plan.dnatEntries.length > 0
        ? createOpenStackClientForProvisioning(account)
        : null;

    const [imageMetaResult, portForwardingSupportedResult, neutronTagsSupportedResult, cinderAvailableResult] = await Promise.allSettled([
      addedHosts.length > 0 && openStackClient
        ? assertOpenStackImagesAvailable(
            account,
            addedHosts.map((host) => images[host.key]),
            { client: openStackClient },
          )
        : Promise.resolve({} as Record<string, { minimumSystemDiskSize: number; isWindows: boolean }>),
      plan.dnatEntries.length > 0 && openStackClient
        ? openStackClient.hasExtension('floating-ip-port-forwarding', account.defaultRegion)
        : Promise.resolve(true),
      openStackClient
        ? openStackClient.hasExtension('tag', account.defaultRegion).catch(() => true)
        : Promise.resolve(options.priorVariables?.enable_neutron_tags !== false),
      addedHosts.length > 0 && openStackClient
        ? probeOpenStackCinderAvailability(openStackClient, account.defaultRegion)
        : Promise.resolve(undefined),
    ]);
    if (imageMetaResult.status === 'rejected') throw imageMetaResult.reason;
    if (portForwardingSupportedResult.status === 'rejected') throw portForwardingSupportedResult.reason;
    const imageMeta = imageMetaResult.value;
    const portForwardingSupported = portForwardingSupportedResult.value;
    const neutronTagsSupported =
      neutronTagsSupportedResult.status === 'fulfilled' ? neutronTagsSupportedResult.value : true;
    const cinderAvailable =
      cinderAvailableResult.status === 'fulfilled' ? cinderAvailableResult.value : undefined;

    const hostSystemDiskSizes: Record<string, number> = Object.fromEntries(
      plan.hostDefinitions.map((host) => {
        if (deployedKeys.has(host.key)) {
          const priorHost = options.priorVariables?.hosts?.find((old: any) => old.key === host.key);
          return [host.key, priorHost?.system_disk_size ?? defaultDiskSize];
        }
        const minDisk = imageMeta[images[host.key]]?.minimumSystemDiskSize ?? 0;
        const requestedDisk = hints.get(host.key)?.requestedSystemDiskGiB;
        if (requestedDisk !== undefined) {
          return [host.key, Math.max(requestedDisk, minDisk)];
        }
        return [host.key, Math.max(defaultDiskSize, minDisk)];
      }),
    );

    const hostFlavors: Record<string, { flavorId?: string; flavorName?: string; instanceType?: string; vcpus?: number }> = {};
    const hostBootFromVolume: Record<string, boolean> = {};
    if (addedHosts.length > 0 && openStackClient) {
      const selected = await selectOpenStackHostFlavors(
        account,
        addedHosts.map((host) => {
          const hint = hints.get(host.key);
          const policy = resolveHostInstanceTypePolicy({
            runtimeHint: hint,
            runtimeSelections: plan.runtimeSelections.instanceTypePolicies,
          });
          const explicitFlavor = policy.fixedInstanceType ?? hint?.finalInstanceType;
          const requestedDisk = hint?.requestedSystemDiskGiB;
          const minDisk = imageMeta[images[host.key]]?.minimumSystemDiskSize ?? 0;
          return {
            key: host.key,
            vcpus: hint?.requestedCpu,
            memoryGiB: hint?.requestedMemoryGiB,
            systemDiskGiB:
              requestedDisk !== undefined
                ? hostSystemDiskSizes[host.key]
                : bootFromVolume
                  ? hostSystemDiskSizes[host.key]
                  : undefined,
            ...(requestedDisk === undefined && !bootFromVolume && minDisk > 0
              ? { minimumDiskGiB: minDisk }
              : {}),
            ...(bootFromVolume ? { bootFromVolume: true } : {}),
            ...(explicitFlavor
              ? isOpenStackIdentifier(explicitFlavor)
                ? { flavorId: explicitFlavor }
                : { flavorName: explicitFlavor }
              : {}),
          };
        }),
        { client: openStackClient, cinderAvailable },
      );
      for (const [hostKey, flavor] of Object.entries(selected)) {
        hostFlavors[hostKey] = {
          flavorId: flavor.flavorId,
          flavorName: flavor.flavorName,
          vcpus: flavor.vcpus,
        };
        hostBootFromVolume[hostKey] = flavor.bootFromVolume === true;
        if (
          !hostBootFromVolume[hostKey] &&
          hints.get(hostKey)?.requestedSystemDiskGiB === undefined &&
          flavor.diskGiB > 0
        ) {
          hostSystemDiskSizes[hostKey] = flavor.diskGiB;
        }
      }
    }

    for (const old of options.priorVariables?.hosts ?? []) {
      if (deployedKeys.has(old.key) && plan.hostDefinitions.some((host) => host.key === old.key)) {
        images[old.key] = old.image_id;
        hostFlavors[old.key] = {
          flavorId: old.flavor_id || undefined,
          flavorName: old.flavor_name || undefined,
          instanceType: old.instance_type || undefined,
        };
        if (typeof old.boot_from_volume === 'boolean') {
          hostBootFromVolume[old.key] = old.boot_from_volume;
        }
      }
    }

    const hostPasswords = Object.fromEntries(
      plan.hostDefinitions.map((host) => [
        host.key,
        options.requireRuntimePasswords
          ? requireRuntimePassword(input.runtimeCredentials, host.key)
          : DESTROY_PLACEHOLDER_PASSWORD,
      ]),
    );
    const hostUsernames = Object.fromEntries(
      plan.hostDefinitions
        .map((host) => [host.key, input.runtimeCredentials?.[host.key]?.username ?? ''])
        .filter(([, username]) => Boolean(username)),
    );
    const hostWindows = Object.fromEntries(
      plan.hostDefinitions.map((host) => [
        host.key,
        deployedKeys.has(host.key)
          ? input.runtimeCredentials?.[host.key]?.username === 'Administrator'
          : Boolean(
              imageMeta[images[host.key]]?.isWindows ||
                input.runtimeCredentials?.[host.key]?.username === 'Administrator',
            ),
      ]),
    );

    const { hostPortSecurityEnabled, hostAllowedAddressPairs } = extractOpenStackHostNicExtras({
      compiledProvisionSpec: input.compiledProvisionSpec,
      compiledSpec: input.compiledSpec,
      topologyGraph: input.topologyGraph,
    });

    const rendered = renderOpenStackRangeVariables({
      plan,
      rangeInstanceId: input.rangeInstanceId,
      account,
      hostFlavors,
      hostImageIds: images,
      hostPasswords,
      hostUsernames,
      hostWindows,
      hostSystemDiskSizes,
      hostBootFromVolume,
      hostPortSecurityEnabled,
      hostAllowedAddressPairs,
      tags: input.billingTags ?? {},
      externalNetworkId: account.providerConfig?.externalNetworkId,
      externalNetworkName: account.providerConfig?.externalNetworkName,
      bootFromVolume,
      defaultDnsNameservers: account.providerConfig?.dnsNameservers,
      systemDiskSize: defaultDiskSize,
      portForwardingSupported,
      neutronTagsSupported,
      compiledContainers: this.readCompiledContainers(input.compiledProvisionSpec),
      containerHostFlavorTiers: this.resolveContainerHostFlavorTiers(),
    });

    // Requirement #16: preflight Neutron network & Cinder storage quotas before tofu apply.
    if (options.requireRuntimePasswords && openStackClient) {
      const fullDemand = estimateOpenStackRangeQuotaDemand(rendered);
      const priorDemand = options.priorVariables
        ? estimateOpenStackRangeQuotaDemand({
            network_zones: options.priorVariables.network_zones ?? [],
            non_snat_zone_mode: options.priorVariables.non_snat_zone_mode,
            hosts: options.priorVariables.hosts ?? [],
            network_interfaces: options.priorVariables.network_interfaces ?? [],
            reserved_ports: options.priorVariables.reserved_ports ?? [],
            security_group_rules: options.priorVariables.security_group_rules ?? [],
            default_egress_allow_all: options.priorVariables.default_egress_allow_all,
            eips: options.priorVariables.eips ?? [],
            dnat_entries: options.priorVariables.dnat_entries ?? [],
          })
        : null;
      const delta = (nextVal: number | undefined, prevVal: number | undefined) =>
        Math.max(0, (nextVal ?? 0) - (prevVal ?? 0));
      await assertOpenStackNetworkAndVolumeQuotas(
        account,
        {
          network: {
            router: delta(fullDemand.network.router, priorDemand?.network.router),
            network: delta(fullDemand.network.network, priorDemand?.network.network),
            subnet: delta(fullDemand.network.subnet, priorDemand?.network.subnet),
            port: delta(fullDemand.network.port, priorDemand?.network.port),
            floatingip: delta(fullDemand.network.floatingip, priorDemand?.network.floatingip),
            securityGroup: delta(fullDemand.network.securityGroup, priorDemand?.network.securityGroup),
            securityGroupRule: delta(fullDemand.network.securityGroupRule, priorDemand?.network.securityGroupRule),
          },
          volume: {
            volumes: delta(fullDemand.volume.volumes, priorDemand?.volume.volumes),
            gigabytes: delta(fullDemand.volume.gigabytes, priorDemand?.volume.gigabytes),
          },
        },
        { client: openStackClient },
      );
    }

    return rendered;
  }

  private tencentWorkspaceIdentity(input: RangeProvisionCreateInput | RangeProvisionDestroyInput) {
    const account = input.runtimeConfig;
    if (account?.provider !== 'tencent_cloud' || !account.cloudAccountContextId || !account.accountUid) throw new Error('Tencent workspace requires a verified frozen account');
    return { provider: account.provider, cloudAccountContextId: account.cloudAccountContextId, cloudAccountUid: account.accountUid, regionId: account.defaultRegion, zoneId: account.defaultZoneId, rangeInstanceId: input.rangeInstanceId };
  }

  private async assertTencentWorkspaceIdentity(dir: string, input: RangeProvisionCreateInput | RangeProvisionDestroyInput) {
    const actual = JSON.parse(await fs.readFile(path.join(dir,'tencent-range-identity.json'),'utf8'));
    if (JSON.stringify(actual) !== JSON.stringify(this.tencentWorkspaceIdentity(input))) throw new Error('Tencent workspace differs from frozen provider/account/region/zone identity');
  }

  private async buildTencentVariables(input: RangeProvisionCreateInput | RangeProvisionDestroyInput, plan: ReturnType<typeof buildEnterpriseProvisionPlan>, account: ResolvedProvisioningRuntimeConfig, options: { requireRuntimePasswords: boolean; priorState?: WorkspaceState; priorVariables?: Record<string, any> }) {
    if (plan.natGateways.length && this.env.TENCENTCLOUD_RANGE_NAT_EXECUTION_ENABLED !== '1') throw new Error('Tencent NAT execution is disabled until controlled recovery validation is complete');
    const hints = buildHostInstanceResolutionHints(input.compiledProvisionSpec,input.compiledSpec,input.topologyGraph);
    const deployedKeys = new Set(options.priorState?.instances.filter(resource => resource.type === 'tencentcloud_instance').map(resource => resourceInstanceKey(resource.address)) ?? []);
    const addedHosts = plan.hostDefinitions.filter(host => !deployedKeys.has(host.key));
    const images = Object.fromEntries(plan.hostDefinitions.map(host => [host.key,hints.get(host.key)?.finalImageId ?? '']));
    const [typesResult, imageMetadataResult] = addedHosts.length
      ? await Promise.allSettled([
          selectTencentHostInstanceTypes(account, addedHosts.map(host => {
            const hint = hints.get(host.key);
            const policy = resolveHostInstanceTypePolicy({ runtimeHint: hint, runtimeSelections: plan.runtimeSelections.instanceTypePolicies });
            return { key: host.key, cpu: hint?.requestedCpu, memory: hint?.requestedMemoryGiB, instanceType: policy.fixedInstanceType, preferredInstanceTypes: policy.preferredInstanceTypes, strictPreferredInstanceTypes: policy.strictPreferredInstanceTypes };
          })),
          assertTencentImagesAvailable(account, addedHosts.map(host => images[host.key])),
        ])
      : [{ status: 'fulfilled' as const, value: {} }, { status: 'fulfilled' as const, value: {} }];
    if (typesResult.status === 'rejected') throw typesResult.reason;
    if (imageMetadataResult.status === 'rejected') throw imageMetadataResult.reason;
    const types = typesResult.value as Record<string, { instanceType: string; cpu: number }>;
    const imageMetadata = imageMetadataResult.value as Record<string, { minimumSystemDiskSize: number; architecture: string; isWindows?: boolean; windowsUserDataSupported?: boolean }>;
    for (const old of options.priorVariables?.hosts ?? []) if (deployedKeys.has(old.key) && plan.hostDefinitions.some(host => host.key === old.key)) {
      images[old.key] = old.image_id;
      const cpu = hints.get(old.key)?.requestedCpu;
      if (typeof cpu !== 'number' || !Number.isSafeInteger(cpu) || cpu < 1) throw new Error('Original Tencent host CPU capacity cannot be verified');
      types[old.key] = { instanceType: old.instance_type, cpu };
    }
    for (const host of addedHosts) {
      if (host.dns && options.requireRuntimePasswords && (imageMetadata[images[host.key]]?.isWindows !== true || imageMetadata[images[host.key]]?.windowsUserDataSupported !== true)) throw new Error('Tencent host DNS requires an officially identified Windows Server 2012 R2 or newer image');
    }
    const rendered = renderTencentRangeVariables({ plan, rangeInstanceId: input.rangeInstanceId, account, hostInstanceTypes: types, hostImageIds: images,
      hostPasswords: Object.fromEntries(plan.hostDefinitions.map(host => [host.key,options.requireRuntimePasswords ? requireRuntimePassword(input.runtimeCredentials,host.key) : DESTROY_PLACEHOLDER_PASSWORD])),
      // Preserve the existing non-DNS login validation when legacy image metadata omits its OS.
      hostWindows: Object.fromEntries(plan.hostDefinitions.map(host => [host.key,deployedKeys.has(host.key) ? Boolean(host.dns || input.runtimeCredentials?.[host.key]?.username === 'Administrator') : imageMetadata[images[host.key]]?.isWindows ?? (!host.dns && input.runtimeCredentials?.[host.key]?.username === 'Administrator')])),
      expiresAt: input.expiresAt ?? '', tags: input.billingTags ?? {}, systemDiskType: this.env.TENCENTCLOUD_SYSTEM_DISK_TYPE,
      systemDiskSize: 50,
      hostSystemDiskSizes: Object.fromEntries(plan.hostDefinitions.map(host => [host.key, deployedKeys.has(host.key) ? options.priorVariables!.hosts.find((old: any) => old.key === host.key)?.system_disk_size : Math.max(50, imageMetadata[images[host.key]]?.minimumSystemDiskSize ?? 50)])) });
    const oldState = options.priorState ?? await readWorkspaceState(path.join(this.workspacesRootDir,input.rangeInstanceId));
    for (const entry of [...rendered.eips,...rendered.nat_gateways]) {
      const isEip = 'nat_key' in entry;
      const kind = isEip ? 'tencentcloud_eip' : 'tencentcloud_nat_gateway';
      const prior = oldState?.instances.find(resource => resource.type === kind && resourceInstanceKey(resource.address) === entry.key);
      if (!prior) continue;
      const original = options.priorVariables?.[isEip ? 'eips' : 'nat_gateways']?.filter((value: any) => value.key === entry.key);
      const priorIntent = original?.[0]?.creation_intent_id;
      const recordedId = input.knownResourceSummary?.[isEip ? 'eipAllocationIds' : 'natGatewayIds']?.[entry.key];
      if (original?.length !== 1 || typeof priorIntent !== 'string' || !/^[a-f0-9]{32}$/.test(priorIntent)
        || prior.module !== 'module.range' || prior.address !== `module.range.${kind}.${isEip ? 'range' : 'shared'}[${JSON.stringify(entry.key)}]`
        || prior.attributes.id !== recordedId || (prior.attributes.tags as Record<string,string> | undefined)?.CreationIntentId !== priorIntent
        || isEip && prior.attributes.client_token !== priorIntent
        || prior.attributes.name !== `${options.priorVariables!.resource_name_prefix}-${priorIntent.slice(0,16)}`)
        throw new Error('Existing Tencent NAT or EIP creation intent conflicts with frozen variables, state or platform inventory; cloud changes were not submitted');
      entry.creation_intent_id = priorIntent;
    }
    return rendered;

  }

  private readSystemDiskCategory() {
    return normalizeOptionalEnvValue(this.env.OPENTOFU_SYSTEM_DISK_CATEGORY);
  }
}

// Provider user-data changes can replace a live VM even when only our script generator changed.
export function preserveDeployedRangeUserData<T extends Record<string, any>>(
  input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
  state: WorkspaceState,
  priorVariables: unknown,
  nextVariables: T,
) {
  const fail = (): never => { throw new Error('Existing host startup data or frozen ownership cannot be verified; persisted variables were preserved'); };
  const next = nextVariables as Record<string, any>;
  const account = input.runtimeConfig;
  const prior = readObjectRecord(priorVariables);
  const provider = account?.provider;
  const type =
    provider === 'openstack'
      ? 'openstack_compute_instance_v2'
      : provider === 'tencent_cloud'
        ? 'tencentcloud_instance'
        : 'alicloud_instance';
  const resources = state.instances.filter(resource => ['alicloud_instance', 'tencentcloud_instance', 'openstack_compute_instance_v2'].includes(resource.type));
  if (!resources.length) return nextVariables;
  if (!account?.accountUid || !account.cloudAccountContextId || !['alibaba_cloud', 'tencent_cloud', 'openstack'].includes(provider ?? '') || !prior || !Array.isArray(prior.hosts) || !Array.isArray(next.hosts)) fail();
  const owns = (tags: any) => tags && tags.CloudProvider === provider && tags.CloudAccountUid === account!.accountUid && tags.CloudAccountContextId === account!.cloudAccountContextId && (tags.RangeInstanceId === input.rangeInstanceId || tags.range_instance_id === input.rangeInstanceId) && ['RangeInstanceId', 'range_instance_id'].every(key => tags[key] === undefined || tags[key] === input.rangeInstanceId) && tags.CreatedBy === 'cyber-range-platform' && ['PlatformScope', 'PlatformUserId'].every(key => input.billingTags?.[key] === undefined || tags[key] === input.billingTags[key]);
  if (!owns(prior!.tags) || (provider === 'tencent_cloud' || provider === 'openstack') && prior!.region !== account!.defaultRegion) fail();
  const deployed = new Set<string>();
  for (const resource of resources) {
    const key = resourceInstanceKey(resource.address);
    if (provider === 'openstack') {
      if (
        resource.type !== type ||
        resource.module !== 'module.range' ||
        resource.tainted ||
        !resource.address.startsWith(`module.range.${type}.hosts[`) ||
        deployed.has(key) ||
        !owns(resource.attributes.metadata) ||
        typeof resource.attributes.id !== 'string' ||
        !isOpenStackIdentifier(resource.attributes.id)
      ) {
        fail();
      }
      const oldHosts = (prior!.hosts as any[]).filter(host => host?.key === key);
      if (oldHosts.length !== 1) fail();
      deployed.add(key);
      continue;
    }
    if (resource.type !== type || resource.module !== 'module.range' || resource.tainted || !resource.address.startsWith(`module.range.${type}.hosts[`) || deployed.has(key) || !owns(resource.attributes.tags)
      || typeof resource.attributes.availability_zone !== 'string' || !resource.attributes.availability_zone.startsWith(`${account!.defaultRegion}-`) || resource.attributes.availability_zone !== prior!.zone_id
      || typeof resource.attributes.id !== 'string' || !(provider === 'tencent_cloud' ? /^ins-[a-z0-9]+$/ : /^i-[a-z0-9]+$/).test(resource.attributes.id)) fail();
    const oldHosts = (prior!.hosts as any[]).filter(host => host?.key === key);
    if (oldHosts.length !== 1) fail();
    deployed.add(key);
  }
  if (provider === 'openstack') {
    return preserveOpenStackHostUserData(deployed, prior as any, next) as T;
  }
  if (provider === 'tencent_cloud') {
    next.hosts = next.hosts.map((host: any) => {
      if (!deployed.has(host.key)) return host;
      const old = (prior!.hosts as any[]).find(value => value.key === host.key);
      if (typeof old.user_data !== 'string') fail();
      return { ...host, user_data: old.user_data };
    });
  } else {
    const scripts = prior!.bootstrap_scripts as any[];
    if (!Array.isArray(scripts) || !Array.isArray(next.bootstrap_scripts) || scripts.some(script => !script || typeof script.key !== 'string' || typeof script.name !== 'string' || !['shell', 'powershell', 'cloud-init'].includes(script.type) || typeof script.content !== 'string' || !Array.isArray(script.target_host_keys) || script.target_host_keys.some((key: unknown) => typeof key !== 'string') || new Set(script.target_host_keys).size !== script.target_host_keys.length)) fail();
    const remaining = new Set(next.hosts.map((host: any) => host.key));
    next.bootstrap_scripts = [
      ...next.bootstrap_scripts.flatMap((script: any) => { const keys = script.target_host_keys.filter((key: string) => !deployed.has(key)); return keys.length ? [{ ...script, target_host_keys: keys }] : []; }),
      ...scripts.flatMap(script => { const keys = script.target_host_keys.filter((key: string) => deployed.has(key) && remaining.has(key)); return keys.length ? [{ ...script, target_host_keys: keys }] : []; }),
    ];
  }
  return nextVariables;
}

export async function resolveAliyunWindowsDnsHostImages(input: {
  hosts: Array<{ key: string; dns?: unknown }>;
  hostImageIds: Record<string, string>;
  fallbackImageId: string;
  runtimeConfig: ResolvedProvisioningRuntimeConfig;
  skipImageOsCheck?: boolean;
}): Promise<Record<string, boolean> | undefined> {
  const hosts = input.hosts.filter(host => host.dns);
  if (!hosts.length) return undefined;
  const uniqueImageIds = [...new Set(hosts.map(host => input.hostImageIds[host.key] ?? input.fallbackImageId))];
  await runWithBoundedConcurrency(uniqueImageIds, 4, async (imageId) => {
    const payload = await performAliyunRpcRequest({ accessKeyId: input.runtimeConfig.accessKeyId, accessKeySecret: input.runtimeConfig.accessKeySecret, regionId: input.runtimeConfig.defaultRegion, action: 'DescribeImages', parameters: { ImageId: imageId, PageSize: '100', PageNumber: '1' } }) as { TotalCount?: unknown; Images?: { Image?: Array<{ ImageId?: unknown; Status?: unknown; OSType?: unknown; Platform?: unknown }> } };
    const images = payload?.Images?.Image;
    if (payload?.TotalCount !== 1 || !Array.isArray(images) || images.length !== 1 || images[0]?.ImageId !== imageId || images[0]?.Status !== 'Available')
      throw new Error(input.skipImageOsCheck ? 'Alibaba host DNS requires an available image' : 'Alibaba host DNS requires an available officially identified Windows image');
    // Temporary compatibility for Windows images imported with incorrect Alibaba OS metadata.
    if (!input.skipImageOsCheck && (images[0].OSType !== 'windows' || (images[0].Platform !== undefined && (typeof images[0].Platform !== 'string' || !/^(?:Microsoft\s+)?Windows\b/i.test(images[0].Platform)))))
      throw new Error('Alibaba host DNS requires an available officially identified Windows image');
  });
  return Object.fromEntries(hosts.map(host => [host.key, true]));
}

async function assertDirectoryExists(targetPath: string, message: string) {
  const stat = await fs.stat(targetPath).catch(() => null);

  if (!stat?.isDirectory()) {
    throw new Error(`${message}: ${targetPath}`);
  }
}

async function assertFileExists(targetPath: string, message: string) {
  const stat = await fs.stat(targetPath).catch(() => null);

  if (!stat?.isFile()) {
    throw new Error(`${message}: ${targetPath}`);
  }
}

async function pathExists(targetPath: string) {
  try {
    await fs.stat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

async function assertUnusedWorkspace(workspaceDir: string) {
  for (const file of [...WORKSPACE_STATE_FILES, APPLY_STARTED_FILE, '.range-apply-complete.json']) {
    if (await pathExists(path.join(workspaceDir, file))) {
      throw new Error('Cannot replace an OpenTofu workspace with persisted state or an apply attempt');
    }
  }
}

function requireEnvValue(value: string | null | undefined, name: string): string {
  const trimmed = normalizeOptionalEnvValue(value);

  if (!trimmed) {
    throw new Error(`Missing required OpenTofu setting: ${name}`);
  }

  return trimmed;
}

function requireRuntimePassword(runtimeCredentials: RangeRuntimeCredentials | undefined, hostKey: string): string {
  const password = normalizeOptionalEnvValue(runtimeCredentials?.[hostKey]?.password);

  if (!password) {
    throw new Error(`Missing persisted runtime password for host: ${hostKey}`);
  }

  return password;
}

function normalizeOptionalEnvValue(value: string | null | undefined) {
  const trimmed = value?.trim();

  return trimmed ? trimmed : null;
}

function buildSingleInstanceName(config: SingleInstanceConfig) {
  return config.quantityIndex <= 1
    ? config.baseName
    : `${config.baseName}-${String(config.quantityIndex).padStart(2, '0')}`;
}

function readInstanceTypePreferences(env: OpenTofuProvisionerEnv) {
  const configuredPreferences = normalizeOptionalEnvValue(
    env.OPENTOFU_INSTANCE_TYPE_PREFERENCES ?? env.ALICLOUD_INSTANCE_TYPE_PREFERENCES,
  );

  if (!configuredPreferences) {
    return DEFAULT_AUTO_INSTANCE_TYPE_PREFERENCES;
  }

  const preferences = configuredPreferences
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return preferences.length > 0 ? preferences : DEFAULT_AUTO_INSTANCE_TYPE_PREFERENCES;
}

function deriveInstanceTypePreferencesForResources(
  cpu: number | undefined,
  memoryGiB: number | undefined,
) {
  return resolvePreferredInstanceTypes(cpu, memoryGiB);
}

function buildHostInstanceResolutionHints(
  compiledProvisionSpec: Record<string, unknown> | null | undefined,
  compiledSpec: RangeTemplateCompiledSpec | null | undefined,
  topologyGraph: Record<string, unknown> | null | undefined,
) {
  const hints = new Map<string, HostInstanceResolutionHint>();

  const compiledProvisionHosts = Array.isArray(compiledProvisionSpec?.hosts) ? compiledProvisionSpec.hosts : [];
  for (const hostValue of compiledProvisionHosts) {
    const hostRecord = readObjectRecord(hostValue);
    if (!hostRecord || typeof hostRecord.key !== 'string') {
      continue;
    }

    const existing = hints.get(hostRecord.key) ?? {};
    const finalImageId = resolveFinalImageIdFromRecord(hostRecord);
    hints.set(hostRecord.key, {
      ...existing,
      ...(typeof hostRecord.instanceTypePolicyKey === 'string'
        ? { instanceTypePolicyKey: hostRecord.instanceTypePolicyKey }
        : {}),
      ...(typeof hostRecord.instanceType === 'string'
        ? { finalInstanceType: hostRecord.instanceType }
        : {}),
      ...(typeof hostRecord.systemDiskSize === 'number' && Number.isFinite(hostRecord.systemDiskSize) && hostRecord.systemDiskSize > 0
        ? { requestedSystemDiskGiB: Math.ceil(hostRecord.systemDiskSize) }
        : {}),
      ...(finalImageId ? { finalImageId } : {}),
    });
  }

  const compiledResources = compiledSpec?.resources ?? [];
  for (const resource of compiledResources) {
    if (resource.type !== 'host') {
      continue;
    }

    const instanceTypeStrategy = normalizeHostInstanceTypeStrategy(resource.config.instanceTypeStrategy);
    const existing = hints.get(resource.id) ?? {};
    const finalImageId = resolveFinalImageIdFromRecord(resource.config);
    hints.set(resource.id, {
      ...existing,
      ...(typeof resource.config.cpu === 'number' ? { requestedCpu: resource.config.cpu } : {}),
      ...(typeof resource.config.memory === 'number' ? { requestedMemoryGiB: resource.config.memory } : {}),
      ...(typeof resource.config.systemDiskSize === 'number' && Number.isFinite(resource.config.systemDiskSize) && resource.config.systemDiskSize > 0
        ? { requestedSystemDiskGiB: Math.ceil(resource.config.systemDiskSize) }
        : {}),
      ...(typeof resource.config.instanceType === 'string'
        ? { finalInstanceType: resource.config.instanceType }
        : {}),
      ...(finalImageId ? { finalImageId } : {}),
      ...(instanceTypeStrategy ? { instanceTypeStrategy } : {}),
    });
  }

  const topologyNodes = Array.isArray(topologyGraph?.nodes) ? topologyGraph.nodes : [];
  for (const nodeValue of topologyNodes) {
    const node = readObjectRecord(nodeValue);
    const nodeData = readObjectRecord(node?.data) ?? node;

    if (!node || !nodeData || node.kind !== 'ecs' || typeof node.id !== 'string') {
      continue;
    }

    const existing = hints.get(node.id) ?? {};
    const finalImageId = resolveFinalImageIdFromRecord(nodeData);
    hints.set(node.id, {
      ...existing,
      ...(typeof nodeData.systemDiskSize === 'number' && Number.isFinite(nodeData.systemDiskSize) && nodeData.systemDiskSize > 0
        ? { requestedSystemDiskGiB: Math.ceil(nodeData.systemDiskSize) }
        : {}),
      ...(finalImageId ? { finalImageId } : {}),
    });
  }

  return hints;
}

function normalizeHostInstanceTypeStrategy(value: unknown) {
  const record = readObjectRecord(value);
  if (!record) {
    return undefined;
  }

  const preferredInstanceTypes = readStringArrayValue(record.preferredInstanceTypes);

  return {
    ...(typeof record.mode === 'string' ? { mode: record.mode } : {}),
    ...(typeof record.instanceType === 'string' ? { instanceType: record.instanceType } : {}),
    preferredInstanceTypes,
  };
}

function normalizeHostImageStrategy(value: unknown) {
  const record = readObjectRecord(value);
  if (!record) {
    return undefined;
  }

  return {
    ...(typeof record.mode === 'string' ? { mode: record.mode } : {}),
    ...(typeof record.imageId === 'string' ? { imageId: record.imageId } : {}),
  };
}

function resolveFinalImageIdFromRecord(record: Record<string, unknown>) {
  const fixedImageId = normalizeExplicitFinalImageId(
    typeof record.imageId === 'string' ? record.imageId : undefined,
  );
  if (fixedImageId) {
    return fixedImageId;
  }

  const imageStrategy = normalizeHostImageStrategy(record.imageStrategy);
  if (imageStrategy?.mode === 'fixed' && imageStrategy.imageId) {
    return normalizeExplicitFinalImageId(imageStrategy.imageId);
  }

  return undefined;
}

function normalizeExplicitFinalImageId(value: string | null | undefined) {
  const normalizedValue = normalizeOptionalEnvValue(value);
  if (!normalizedValue) {
    return undefined;
  }

  if (/\.vhd$/i.test(normalizedValue)) {
    return normalizedValue;
  }

  if (/^(?:m|img)-[a-z0-9]+$/i.test(normalizedValue)) {
    return normalizedValue;
  }

  if (isOpenStackIdentifier(normalizedValue)) {
    return normalizedValue;
  }

  return undefined;
}

function resolveHostInstanceTypePolicy(input: {
  runtimeSelections: Record<string, unknown>;
  runtimeHint: HostInstanceResolutionHint | undefined;
}) {
  const runtimeSelectionRecord =
    input.runtimeHint?.instanceTypePolicyKey
      ? readObjectRecord(input.runtimeSelections[input.runtimeHint.instanceTypePolicyKey])
      : null;
  const strategy = input.runtimeHint?.instanceTypeStrategy;
  const mode =
    (typeof runtimeSelectionRecord?.mode === 'string' ? runtimeSelectionRecord.mode : undefined) ??
    strategy?.mode ??
    'auto';
  const explicitInstanceType = normalizeOptionalEnvValue(
    (typeof runtimeSelectionRecord?.instanceType === 'string' ? runtimeSelectionRecord.instanceType : undefined) ??
      strategy?.instanceType,
  );
  const preferredInstanceTypes = [
    ...readStringArrayValue(runtimeSelectionRecord?.preferredInstanceTypes),
    ...(strategy?.preferredInstanceTypes ?? []),
  ].filter((value, index, items) => items.indexOf(value) === index);

  if (mode === 'fixed' && explicitInstanceType) {
    return {
      fixedInstanceType: explicitInstanceType,
      preferredInstanceTypes: [] as string[],
      strictPreferredInstanceTypes: true,
    };
  }

  if (preferredInstanceTypes.length > 0) {
    return {
      preferredInstanceTypes,
      strictPreferredInstanceTypes: mode === 'fixed',
    };
  }

  if (input.runtimeHint?.finalInstanceType) {
    return {
      fixedInstanceType: input.runtimeHint.finalInstanceType,
      preferredInstanceTypes: [] as string[],
      strictPreferredInstanceTypes: true,
    };
  }

  const derivedPreferences = deriveInstanceTypePreferencesForResources(
    input.runtimeHint?.requestedCpu,
    input.runtimeHint?.requestedMemoryGiB,
  );

  if (derivedPreferences.length > 0) {
    return {
      preferredInstanceTypes: [...derivedPreferences],
      strictPreferredInstanceTypes: false,
    };
  }

  return {
    preferredInstanceTypes: [] as string[],
    strictPreferredInstanceTypes: false,
  };
}

function resolveFinalHostImageIds(input: {
  hostProvisioningHints: Map<string, HostInstanceResolutionHint>;
  hostKeys: string[];
  preferredHostKey: string;
}) {
  const resolvedHostImageIds: Record<string, string> = {};

  for (const hostKey of input.hostKeys) {
    const imageId = input.hostProvisioningHints.get(hostKey)?.finalImageId;
    if (imageId) {
      resolvedHostImageIds[hostKey] = imageId;
    }
  }

  if (Object.keys(resolvedHostImageIds).length === 0) {
    return undefined;
  }

  const preferredImageId = resolvedHostImageIds[input.preferredHostKey];
  if (!preferredImageId) {
    return resolvedHostImageIds;
  }

  return {
    [input.preferredHostKey]: preferredImageId,
    ...resolvedHostImageIds,
  };
}

function readImageIdPreferences(env: OpenTofuProvisionerEnv) {
  const configuredPreferences = normalizeOptionalEnvValue(
    env.OPENTOFU_IMAGE_ID_PREFERENCES ?? env.ALICLOUD_IMAGE_ID_PREFERENCES,
  );

  if (!configuredPreferences) {
    return DEFAULT_AUTO_IMAGE_ID_PREFERENCES;
  }

  const preferences = configuredPreferences
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return preferences.length > 0 ? preferences : DEFAULT_AUTO_IMAGE_ID_PREFERENCES;
}

async function resolveAvailableAliyunInstanceType(
  input: AvailableInstanceTypeResolverInput,
): Promise<string> {
  const payload = await performAliyunRpcRequest({
    accessKeyId: input.accessKey,
    accessKeySecret: input.secretKey,
    regionId: input.regionId,
    action: 'DescribeAvailableResource',
    parameters: {
      ZoneId: input.zoneId,
      DestinationResource: 'InstanceType',
      ResourceType: 'instance',
      InstanceChargeType: 'PostPaid',
      IoOptimized: 'optimized',
      NetworkCategory: 'vpc',
      ...(input.systemDiskCategory ? { SystemDiskCategory: input.systemDiskCategory } : {}),
    },
  });
  const availableInstanceTypes = extractAvailableInstanceTypes(
    payload,
  );
  const selectedInstanceType =
    input.preferredInstanceTypes.find((candidate) =>
      availableInstanceTypes.includes(candidate),
    ) ?? availableInstanceTypes[0];

  if (!selectedInstanceType) {
    throw new Error(
      `No saleable ECS instance type found for zone ${input.zoneId} in region ${input.regionId}`,
    );
  }

  if (
    input.strictPreferredInstanceTypes &&
    input.preferredInstanceTypes.length > 0 &&
    !input.preferredInstanceTypes.includes(selectedInstanceType)
  ) {
    throw new Error(
      `No saleable ECS instance type matched requested preferences for zone ${input.zoneId} in region ${input.regionId}`,
    );
  }

  return selectedInstanceType;
}

async function resolveAvailableAliyunImageId(
  input: AvailableImageIdResolverInput,
): Promise<string> {
  const payload = await performAliyunRpcRequest({
    accessKeyId: input.accessKey,
    accessKeySecret: input.secretKey,
    regionId: input.regionId,
    action: 'DescribeImages',
    parameters: {
      ImageOwnerAlias: 'system',
      Status: 'Available',
      OSType: 'linux',
      Architecture: 'x86_64',
      PageSize: '100',
    },
  });
  const availableImageIds = extractAvailableImageIds(payload);

  if (input.requestedImageId) {
    if (!availableImageIds.includes(input.requestedImageId)) {
      throw new Error(
        `Configured image ID is not available in region ${input.regionId}: ${input.requestedImageId}`,
      );
    }

    return input.requestedImageId;
  }

  const selectedImageId =
    input.preferredImageIds.find((candidate) => availableImageIds.includes(candidate)) ??
    availableImageIds[0];

  if (!selectedImageId) {
    throw new Error(`No saleable ECS system image found in region ${input.regionId}`);
  }

  return selectedImageId;
}

class RetryableProvisionerReadError extends Error {
  constructor(message: string) {
    super(message);
  }
}

async function performAliyunRpcRequest(input: {
  accessKeyId: string;
  accessKeySecret: string;
  regionId: string;
  action: string;
  parameters?: Record<string, string>;
}) {
  const execute = async () => {
    const endpoint = `https://ecs.${input.regionId}.aliyuncs.com/`;
    const query = signAliyunRpcQuery(
      {
        Action: input.action,
        AccessKeyId: input.accessKeyId,
        Format: ALICLOUD_RPC_FORMAT,
        RegionId: input.regionId,
        SignatureMethod: ALICLOUD_RPC_SIGNATURE_METHOD,
        SignatureNonce: randomUUID(),
        SignatureVersion: ALICLOUD_RPC_SIGNATURE_VERSION,
        Timestamp: formatAliyunTimestamp(new Date()),
        Version: ALICLOUD_RPC_API_VERSION,
        ...(input.parameters ?? {}),
      },
      input.accessKeySecret,
    );

    let response: Response;
    try {
      response = await fetch(`${endpoint}?${query}`, {
        method: 'GET',
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
        headers: {
          Accept: 'application/json',
        },
      });
    } catch (error) {
      throw new Error(`Aliyun ${input.action} ${isAliyunRequestTimeout(error) ? 'request timed out' : 'request failed: NETWORK_OR_TIMEOUT'}`);
    }

    let payload: unknown = null;

    try {
      payload = await response.json();
    } catch (error) {
      if (isAliyunRequestTimeout(error)) throw new Error(`Aliyun ${input.action} request timed out`);
      payload = null;
    }

    if (!response.ok) {
      const code = sanitizeAliyunErrorCode((payload as { Code?: unknown } | null)?.Code, [input.accessKeyId, input.accessKeySecret]);
      const message = `${input.action} failed: ${code ?? `HTTP_${response.status}`} (status ${response.status})`;
      if (input.action.startsWith('Describe') && isAliyunReadThrottlingCode(code, response.status)) {
        throw new RetryableProvisionerReadError(message);
      }
      throw new Error(message);
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error(`Aliyun ${input.action} returned an invalid response`);
    if ('Code' in payload && (payload as { Code?: unknown }).Code !== 'Success') {
      const code = sanitizeAliyunErrorCode((payload as { Code?: unknown }).Code, [input.accessKeyId, input.accessKeySecret]);
      const message = `${input.action} failed: ${code ?? 'UNCLASSIFIED'}`;
      if (input.action.startsWith('Describe') && isAliyunReadThrottlingCode(code)) {
        throw new RetryableProvisionerReadError(message);
      }
      throw new Error(message);
    }

    return payload;
  };
  if (!input.action.startsWith('Describe')) return execute();
  return retryReadOnlyCloudRequest(execute, {
    isRetryable: (error) => error instanceof RetryableProvisionerReadError,
  });
}

function signAliyunRpcQuery(parameters: Record<string, string>, accessKeySecret: string) {
  const canonicalizedQuery = Object.entries(parameters)
    .sort(([leftKey], [rightKey]) => compareAliyunRpcKeys(leftKey, rightKey))
    .map(([key, value]) => `${percentEncodeAliyunRpc(key)}=${percentEncodeAliyunRpc(value)}`)
    .join('&');
  const stringToSign = `GET&${percentEncodeAliyunRpc('/')}&${percentEncodeAliyunRpc(canonicalizedQuery)}`;
  const signature = createHmac('sha1', `${accessKeySecret}&`).update(stringToSign).digest('base64');

  return `${canonicalizedQuery}&Signature=${percentEncodeAliyunRpc(signature)}`;
}

function percentEncodeAliyunRpc(value: string) {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%7E/g, '~');
}

function compareAliyunRpcKeys(leftKey: string, rightKey: string) {
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

function formatAliyunTimestamp(value: Date) {
  return value.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function extractAvailableInstanceTypes(payload: unknown) {
  const availableZones = normalizeAliyunRpcArray(
    (payload as {
      AvailableZones?: {
        AvailableZone?:
          | {
              AvailableResources?: {
                AvailableResource?:
                  | {
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }
                  | Array<{
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }>;
              };
            }
          | Array<{
              AvailableResources?: {
                AvailableResource?:
                  | {
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }
                  | Array<{
                      Type?: string;
                      SupportedResources?: {
                        SupportedResource?:
                          | {
                              Status?: string;
                              Value?: string;
                            }
                          | Array<{
                              Status?: string;
                              Value?: string;
                            }>;
                      };
                    }>;
              };
            }>;
      };
    })?.AvailableZones?.AvailableZone,
  );

  return [
    ...new Set(
      availableZones.flatMap((zone) =>
        normalizeAliyunRpcArray(zone.AvailableResources?.AvailableResource)
          .filter((resource) => resource.Type === 'InstanceType')
          .flatMap((resource) => normalizeAliyunRpcArray(resource.SupportedResources?.SupportedResource))
          .filter((resource) => resource.Status === 'Available' && typeof resource.Value === 'string')
          .map((resource) => resource.Value!.trim())
          .filter(Boolean),
      ),
    ),
  ];
}

function extractAvailableImageIds(payload: unknown) {
  const images = normalizeAliyunRpcArray(
    (payload as {
      Images?: {
        Image?:
          | {
              ImageId?: string;
              Status?: string;
            }
          | Array<{
              ImageId?: string;
              Status?: string;
            }>;
      };
    })?.Images?.Image,
  );

  return images
    .filter((image) => image.Status === 'Available' && typeof image.ImageId === 'string')
    .map((image) => image.ImageId!.trim())
    .filter(Boolean);
}

function normalizeAliyunRpcArray<T>(value: T | T[] | null | undefined) {
  if (!value) {
    return [] as T[];
  }

  return Array.isArray(value) ? value : [value];
}

function readObjectRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  return value as Record<string, unknown>;
}

function readStringArrayValue(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function pickEnv<K extends keyof NodeJS.ProcessEnv>(
  env: Partial<Pick<NodeJS.ProcessEnv, K>>,
  keys: readonly K[],
): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {};

  for (const key of keys) {
    const value = env[key];

    if (value) {
      picked[key] = value;
    }
  }

  return picked;
}

function resolveWorkspaceRootDir(options: {
  projectRootDir: string;
  workspacesRootDir?: string;
  env: OpenTofuProvisionerEnv;
}) {
  const candidate =
    options.workspacesRootDir ?? options.env.OPENTOFU_WORKSPACES_ROOT ?? DEFAULT_WORKSPACES_ROOT;

  return path.isAbsolute(candidate)
    ? candidate
    : path.resolve(options.projectRootDir, candidate);
}

function readOutputValue<T>(output: OpenTofuOutputValue<T> | undefined): T | null {
  return output?.value ?? null;
}

async function runProvisionStep<T>(
  reportStep: RangeProvisionStepReporter | undefined,
  stepName: string,
  action: () => Promise<{
    result: T;
    message?: string | null;
    stdoutExcerpt?: string | null;
    stderrExcerpt?: string | null;
  }>,
): Promise<T> {
  await reportStep?.({
    stepName,
    status: 'running',
  });

  try {
    const outcome = await action();

    await reportStep?.({
      stepName,
      status: 'succeeded',
      message: outcome.message ?? null,
      stdoutExcerpt: trimExcerpt(outcome.stdoutExcerpt),
      stderrExcerpt: trimExcerpt(outcome.stderrExcerpt),
    });

    return outcome.result;
  } catch (error) {
    const failure = readStepFailure(error);

    await reportStep?.({
      stepName,
      status: 'failed',
      message: failure.message,
      stdoutExcerpt: trimExcerpt(failure.stdoutExcerpt),
      stderrExcerpt: trimExcerpt(failure.stderrExcerpt),
    });

    throw error;
  }
}

function readStepFailure(error: unknown) {
  if (error instanceof Error) {
    const failure = error as Error & {
      stdout?: string;
      stderr?: string;
    };

    return {
      message: failure.message,
      stdoutExcerpt: failure.stdout ?? null,
      stderrExcerpt: failure.stderr ?? null,
    };
  }

  return {
    message: 'Unknown OpenTofu step failure',
    stdoutExcerpt: null,
    stderrExcerpt: null,
  };
}

function trimExcerpt(value: string | null | undefined, limit = 4000) {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  return trimmed.length <= limit ? trimmed : trimmed.slice(trimmed.length - limit);
}

function resourceInstanceKey(address: string) {
  const indexed = address.match(/\[("(?:[^"\\]|\\.)*"|\d+)\]$/);
  return indexed ? String(JSON.parse(indexed[1])) : address;
}

function extractOpenStackHostNicExtras(input: {
  compiledProvisionSpec?: Record<string, unknown> | null;
  compiledSpec?: { resources?: Array<{ id?: string; type?: string; config?: Record<string, unknown> }> } | null;
  topologyGraph?: Record<string, unknown> | null;
}): {
  hostPortSecurityEnabled: Record<string, Record<number, boolean>>;
  hostAllowedAddressPairs: Record<string, Record<number, string[]>>;
} {
  const hostPortSecurityEnabled: Record<string, Record<number, boolean>> = {};
  const hostAllowedAddressPairs: Record<string, Record<number, string[]>> = {};

  const recordNic = (hostKey: string, deviceIndex: number, nic: Record<string, unknown>) => {
    if (!hostKey || !Number.isInteger(deviceIndex) || deviceIndex < 0) return;
    const rawPortSec = nic.portSecurityEnabled ?? nic.port_security_enabled;
    if (typeof rawPortSec === 'boolean') {
      (hostPortSecurityEnabled[hostKey] ??= {})[deviceIndex] = rawPortSec;
    }
    const rawPairs = nic.allowedAddressPairs ?? nic.allowed_address_pairs;
    if (Array.isArray(rawPairs)) {
      const pairs = rawPairs
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map((entry) => entry.trim());
      if (pairs.length > 0) {
        const existing = (hostAllowedAddressPairs[hostKey] ??= {})[deviceIndex] ?? [];
        hostAllowedAddressPairs[hostKey][deviceIndex] = [...new Set([...existing, ...pairs])];
      }
    }
  };

  // 1. topologyGraph nodes
  const graphNodes = Array.isArray(input.topologyGraph?.nodes) ? input.topologyGraph.nodes : [];
  for (const node of graphNodes) {
    if (!node || typeof node !== 'object') continue;
    const rec = node as Record<string, unknown>;
    const hostKey = typeof rec.hostKey === 'string' ? rec.hostKey : typeof rec.key === 'string' ? rec.key : typeof rec.id === 'string' ? rec.id : '';
    if (!hostKey || !Array.isArray(rec.nics)) continue;
    rec.nics.forEach((nic, idx) => {
      if (!nic || typeof nic !== 'object') return;
      const nicRec = nic as Record<string, unknown>;
      const devIdx = typeof nicRec.deviceIndex === 'number' ? nicRec.deviceIndex : typeof nicRec.device_index === 'number' ? nicRec.device_index : idx;
      recordNic(hostKey, devIdx, nicRec);
    });
  }

  // 2. compiledSpec resources
  const compiledResources = Array.isArray(input.compiledSpec?.resources) ? input.compiledSpec.resources : [];
  for (const resource of compiledResources) {
    if (!resource || resource.type !== 'host' || !resource.config || typeof resource.config !== 'object') continue;
    const hostKey = typeof resource.id === 'string' ? resource.id : '';
    const nics = Array.isArray(resource.config.nics) ? resource.config.nics : [];
    nics.forEach((nic, idx) => {
      if (!nic || typeof nic !== 'object') return;
      const nicRec = nic as Record<string, unknown>;
      const devIdx = typeof nicRec.deviceIndex === 'number' ? nicRec.deviceIndex : typeof nicRec.device_index === 'number' ? nicRec.device_index : idx;
      recordNic(hostKey, devIdx, nicRec);
    });
  }

  // 3. compiledProvisionSpec (highest precedence)
  const spec = input.compiledProvisionSpec;
  const specNics = Array.isArray(spec?.networkInterfaces)
    ? spec.networkInterfaces
    : Array.isArray(spec?.network_interfaces)
      ? spec.network_interfaces
      : [];
  for (const nic of specNics) {
    if (!nic || typeof nic !== 'object') continue;
    const nicRec = nic as Record<string, unknown>;
    const hostKey = typeof nicRec.hostKey === 'string' ? nicRec.hostKey : typeof nicRec.host_key === 'string' ? nicRec.host_key : '';
    const devIdx = typeof nicRec.deviceIndex === 'number' ? nicRec.deviceIndex : typeof nicRec.device_index === 'number' ? nicRec.device_index : 0;
    recordNic(hostKey, devIdx, nicRec);
  }
  const hostNicGroups = Array.isArray(spec?.hostNetworkInterfaces) ? spec.hostNetworkInterfaces : [];
  for (const group of hostNicGroups) {
    if (!group || typeof group !== 'object') continue;
    const groupRec = group as Record<string, unknown>;
    const hostKey = typeof groupRec.hostKey === 'string' ? groupRec.hostKey : typeof groupRec.host_key === 'string' ? groupRec.host_key : '';
    const interfaces = Array.isArray(groupRec.interfaces) ? groupRec.interfaces : [];
    interfaces.forEach((nic, idx) => {
      if (!nic || typeof nic !== 'object') return;
      const nicRec = nic as Record<string, unknown>;
      const devIdx = typeof nicRec.deviceIndex === 'number' ? nicRec.deviceIndex : typeof nicRec.device_index === 'number' ? nicRec.device_index : idx;
      recordNic(hostKey, devIdx, nicRec);
    });
  }

  return { hostPortSecurityEnabled, hostAllowedAddressPairs };
}

function addResourceId(values: Record<string, string>, address: string, id: string) {
  let key = resourceInstanceKey(address);
  let suffix = 1;
  while (values[key] && values[key] !== id) key = `${address}#${suffix++}`;
  values[key] = id;
}

const HOST_NETWORK_PREPARATION_TYPES = new Set([
  'alicloud_vpc','alicloud_vpc_ipv4_cidr_block','alicloud_vswitch','alicloud_security_group','alicloud_security_group_rule',
  'alicloud_network_acl','alicloud_network_interface','alicloud_eip_address',
  'tencentcloud_vpc','tencentcloud_subnet','tencentcloud_security_group','tencentcloud_security_group_rule_set',
  'tencentcloud_vpc_acl','tencentcloud_vpc_acl_attachment','tencentcloud_eni','tencentcloud_nat_gateway','tencentcloud_eip',
  'tencentcloud_route_table','tencentcloud_route_table_association',
  'openstack_networking_network_v2','openstack_networking_subnet_v2','openstack_networking_subnet_route_v2',
  'openstack_networking_router_v2','openstack_networking_router_interface_v2','openstack_networking_secgroup_v2',
  'openstack_networking_secgroup_rule_v2','openstack_networking_port_v2','openstack_networking_floatingip_v2',
]);

export function networkPreparationTargets(plan: unknown): string[] {
  const changes = (plan as any)?.resource_changes;
  if (!Array.isArray(changes)) throw new Error('Host network preparation requires a complete resource plan');
  return changes.filter(resource => resource.mode === 'managed' && HOST_NETWORK_PREPARATION_TYPES.has(resource.type)
    && resource.change?.actions?.length === 1 && resource.change.actions[0] === 'create')
    .map(resource => { if (typeof resource.address !== 'string' || !resource.address.startsWith('module.range.')) throw new Error('Host network preparation has a foreign resource address'); return resource.address; });
}

export function assertNetworkPreparationPlan(plan: unknown, fullPlan: unknown) {
  const changes = (plan as any)?.resource_changes;
  const approved = new Map<string, any>(((fullPlan as any)?.resource_changes ?? []).map((resource: any) => [resource.address, resource]));
  if (!Array.isArray(changes) || (plan as any).errored || (plan as any).complete === false) throw new Error('Host network preparation plan is incomplete');
  for (const resource of changes) {
    if (resource.mode === 'data' || resource.change?.actions?.length === 1 && resource.change.actions[0] === 'no-op') continue;
    const original = approved.get(resource.address);
    if (resource.mode !== 'managed' || !HOST_NETWORK_PREPARATION_TYPES.has(resource.type) || !original || resource.type !== original.type
      || resource.change?.actions?.length !== 1 || !['create','update'].includes(resource.change.actions[0])
      || JSON.stringify(resource.change.actions) !== JSON.stringify(original.change?.actions)
      || resource.change.actions[0] === 'update' && JSON.stringify(resource.change.before) !== JSON.stringify(original.change.before))
      throw new Error('Host network preparation attempted a host, delete, replacement or unapproved change');
  }
}

// The second full plan treats only the already-created network additions as its new baseline.
function preparedNetworkVariables(prior: Record<string, any>, next: Record<string, any>) {
  const combined = structuredClone(prior);
  for (const [key, value] of Object.entries(next)) if (Array.isArray(value) && Array.isArray(combined[key])) {
    const identity = (entry: any) => entry?.key ?? entry?.host_key;
    const seen = new Set(combined[key].map(identity));
    for (const entry of value) if (!seen.has(identity(entry))) { combined[key].push(structuredClone(entry)); seen.add(identity(entry)); }
  }
  combined.host_passwords = { ...next.host_passwords, ...prior.host_passwords };
  return combined;
}
