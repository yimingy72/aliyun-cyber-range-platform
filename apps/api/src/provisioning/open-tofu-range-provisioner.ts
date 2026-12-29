import fs from 'node:fs/promises';
import path from 'node:path';
import {
  OpenTofuRunner,
  type OpenTofuApplyOptions,
  type OpenTofuCommandResult,
  type OpenTofuDestroyOptions,
  type OpenTofuImportOptions,
  type OpenTofuInitOptions,
  type OpenTofuPlanOptions,
  type OpenTofuShowPlanOptions,
  type OpenTofuValidateOptions,
  type OpenTofuWorkspaceCommandOptions,
} from '@aliyun-cyber-range/iac-runner';
import type { RangeResourceSummary, RangeRuntimeCredentials, SingleInstanceConfig, SingleInstanceNetworkProfileRecord } from '../admin/admin-record.types';
import { readOptionalString } from '../common/value-parsers';
import type { ContainerHostPoolPersistenceService } from '../container-runtime/container-host-pool-persistence.service';
import type { ContainerHostPoolService } from '../container-runtime/container-host-pool.service';
import { assertCloudReleaseDeadlineCanCreate, assertPlatformExpirationSupportsCloudDeadline } from './cloud-release-deadlines';
import { DryRunRangeProvisioner } from './dry-run-range-provisioner';
import { buildEnterpriseProvisionPlan } from './enterprise-provision-plan';
import {
  buildAliyunRangeVariables, buildSingleInstanceWorkspaceFiles, resolveAliyunWindowsDnsHostImages,
  resolveAvailableAliyunImageId, resolveAvailableAliyunInstanceType,
  type AvailableImageIdResolver, type AvailableInstanceTypeResolver, type OpenTofuProvisionerEnv,
} from './open-tofu-aliyun-plan';
import {
  cleanupOpenStackRangeContainersOnDestroy, readCompiledContainers, reconcileRangeContainersBeforeApply,
  resolveContainerHostFlavorTiers, resolveContainerRegistryPullHost, resolveCurrentWorkspaceId,
} from './open-tofu-container-hybrid';
import {
  assertDirectoryExists, assertFileExists, assertNetworkPreparationPlan, assertUnusedWorkspace,
  freezeHostDeadlines, inspectWorkspaceResources, networkPreparationTargets, preparedNetworkVariables,
  preserveDeployedRangeUserData, requireEnvValue, resourceInstanceKey, runProvisionStep, verifyAliyunUnresolvedApplyAbsence,
} from './open-tofu-evidence';
import { assertOpenStackWorkspaceIdentity, buildOpenStackRangeVariables, buildOpenStackWorkspaceIdentity } from './open-tofu-openstack-plan';
import { buildOpenStackRunnerEnv } from './openstack-runner-env';
import {
  assertDestroyComplete, assertPendingApplyAncestor, assertWorkspaceCanApply, completeApply,
  hasUnresolvedApply, readPendingApplyEvidence, readWorkspaceState, recordApplyPlan, type WorkspaceState,
} from './opentofu-state-evidence';
import { migrateAliCloudWorkspaceProvider, prepareOpenTofuProviderEnv } from './provider-mirror-publication';
import { buildOpenTofuCreateResult, type OpenTofuOutputs } from './open-tofu-outputs';
import { createRangeResourceReceiptObserver } from './range-resource-creation-receipts';
import {
  assertApprovedRangeUpdatePlan, assertRangeStateMatchesInventory, assertRangeStateOwnership, preserveDeployedRangeHostFacts,
} from './range-update-plan-safety';
import { AlibabaCloudOpenTofuRenderer } from './renderers/alibaba-cloud-opentofu-renderer';
import { buildRootWrapperFiles } from './root-wrapper-template';
import type { RangeProvisionCreateInput, RangeProvisionCreateResult, RangeProvisionDestroyInput, RangeProvisioner, ResolvedProvisioningRuntimeConfig } from './provisioning.types';

export { assertNetworkPreparationPlan, networkPreparationTargets, preserveDeployedRangeUserData, resolveAliyunWindowsDnsHostImages };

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
const DEFAULT_WORKSPACES_ROOT = '.local/opentofu-workspaces';
const VM_RESOURCE_TYPES = ['alicloud_instance', 'openstack_compute_instance_v2'];
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy'] as const;
const RUNNER_ENV_KEYS = ['PATH', 'TF_CLI_CONFIG_FILE'] as const;

export function resolveOpenTofuRangeParallelism(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = (message) => console.warn(message),
): number {
  for (const name of ['OPENTOFU_RANGE_PARALLELISM', 'OPENTOFU_PARALLELISM'] as const) {
    const trimmed = env[name]?.trim();
    if (!trimmed) continue;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_OPENTOFU_RANGE_PARALLELISM) return parsed;
    }
    warn(`[OpenTofuRangeProvisioner] Ignoring invalid ${name}=${JSON.stringify(trimmed)} (expected integer 1..${MAX_OPENTOFU_RANGE_PARALLELISM}).`);
  }
  return DEFAULT_OPENTOFU_RANGE_PARALLELISM;
}

export function createRangeProvisionerFromEnv(options: OpenTofuRangeProvisionerOptions = {}): RangeProvisioner {
  const mode = (options.env ?? process.env).RANGE_PROVISIONER_MODE ?? 'opentofu';
  if (mode === 'dry-run') return new DryRunRangeProvisioner();
  if (mode === 'opentofu') return new OpenTofuRangeProvisioner(options);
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
  private readonly renderer = new AlibabaCloudOpenTofuRenderer();
  private readonly containerPool?: ContainerHostPoolService;
  private readonly containerPersistence?: ContainerHostPoolPersistenceService;

  constructor(options: OpenTofuRangeProvisionerOptions = {}) {
    this.env = { ...process.env, ...options.env };
    this.projectRootDir = options.projectRootDir ?? process.cwd();
    const candidateRoot = options.workspacesRootDir ?? this.env.OPENTOFU_WORKSPACES_ROOT ?? DEFAULT_WORKSPACES_ROOT;
    this.workspacesRootDir = path.isAbsolute(candidateRoot) ? candidateRoot : path.resolve(this.projectRootDir, candidateRoot);
    this.enableZoneScheduling = options.enableZoneScheduling ?? true;
    this.runner = options.runner ?? new OpenTofuRunner({ binaryPath: this.env.OPENTOFU_BINARY || 'tofu', parallelism: resolveOpenTofuRangeParallelism(this.env) });
    this.availableInstanceTypeResolver = options.availableInstanceTypeResolver ?? resolveAvailableAliyunInstanceType;
    this.availableImageIdResolver = options.availableImageIdResolver ?? resolveAvailableAliyunImageId;
    this.containerPool = options.containerPool;
    this.containerPersistence = options.containerPersistence;
  }

  async renderSingleInstanceWorkspace(input: {
    rangeInstanceId: string; runtimeCredentials?: RangeRuntimeCredentials;
    singleInstanceConfig: SingleInstanceConfig; singleNetworkProfile: SingleInstanceNetworkProfileRecord;
    billingTags?: Record<string, string>;
  }) {
    return {
      files: await buildSingleInstanceWorkspaceFiles({
        env: this.env, resolveRuntimeConfig: (c) => this.resolveRuntimeConfig(c),
        availableInstanceTypeResolver: this.availableInstanceTypeResolver,
        moduleSource: 'infra/opentofu/modules/alicloud-vpc-single-ecs', ...input,
      }),
    };
  }

  async create(input: RangeProvisionCreateInput): Promise<RangeProvisionCreateResult> {
    if (input.runtimeConfig?.provider === 'openstack' && input.instanceMode === 'single') {
      throw new Error('OpenStack single instances must use the frozen batch executor');
    }
    const plan = input.instanceMode === 'single' ? null : buildEnterpriseProvisionPlan({
      rangeInstanceId: input.rangeInstanceId, templateModulePath: input.templateModulePath,
      topologySpec: input.topologySpec, compiledProvisionSpec: input.compiledProvisionSpec,
      compiledSpec: input.compiledSpec, allocatedCidr: input.allocatedCidr,
    });

    const workspace = await runProvisionStep(input.reportStep, 'render_template', async () => {
      const prepared = await this.prepareWorkspace(input, { preserveWorkspaceState: input.preserveWorkspaceState === true, requireRuntimePasswords: true });
      return { result: prepared, message: `Rendered OpenTofu workspace at ${prepared.workspaceDir}` };
    });

    try {
      await runProvisionStep(input.reportStep, 'tofu_init', async () => {
        const command = await this.runner.init({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, upgrade: true });
        return { result: command, message: 'OpenTofu init completed.', stdoutExcerpt: command.stdout, stderrExcerpt: command.stderr };
      });
      const isFreshCreate = !input.preserveWorkspaceState && !workspace.hasPriorState;
      await runProvisionStep(input.reportStep, 'tofu_plan', async () => {
        const command = await this.runner.plan({
          workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv,
          planFilePath: workspace.planFilePath, varsFilePath: workspace.varsFilePath,
          ...(isFreshCreate ? { refresh: false } : {}),
        });
        return { result: command, message: 'OpenTofu plan completed.', stdoutExcerpt: command.stdout, stderrExcerpt: command.stderr };
      });

      const compiledContainers = readCompiledContainers(input.compiledProvisionSpec);
      const containerCloudWorkspaceId = resolveCurrentWorkspaceId(input.billingTags);
      const pullHost = resolveContainerRegistryPullHost(input.runtimeConfig);
      let shouldDeployContainers = compiledContainers.length > 0;
      let preApplyContainersCleaned = false;

      await runProvisionStep(input.reportStep, 'tofu_apply', async () => {
        let planned = await this.runner.showPlan({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, planFilePath: workspace.planFilePath });
        if (input.instanceMode !== 'single' && workspace.priorState?.instances.some((r) => VM_RESOURCE_TYPES.includes(r.type))) {
          assertApprovedRangeUpdatePlan({
            plan: planned, state: workspace.priorState, priorVariables: workspace.priorVariables!,
            nextVariables: workspace.renderedVariables!, approval: input.changeApproval!,
            account: input.runtimeConfig!, rangeInstanceId: input.rangeInstanceId,
            billingTags: input.billingTags, knownResourceSummary: input.knownResourceSummary,
          });
        }
        planned = await this.prepareAliyunHostDeadlinesIfNeeded(input, workspace, planned, isFreshCreate);
        const reconciled = await reconcileRangeContainersBeforeApply({
          input, compiledContainers, cloudWorkspaceId: containerCloudWorkspaceId, pullHost, containerPersistence: this.containerPersistence,
        });
        shouldDeployContainers = reconciled.shouldDeployContainers;
        preApplyContainersCleaned = reconciled.preApplyContainersCleaned;

        await input.onApplyStart?.();
        const beforeState = input.onResourceCreated ? await readWorkspaceState(workspace.workspaceDir) : null;
        await recordApplyPlan(workspace.workspaceDir, planned, input.billingTags?.PlatformCreateJobId);
        const command = await this.applyWithCreationReceipts(input, workspace, workspace.planFilePath, planned, beforeState);
        await completeApply(workspace.workspaceDir);
        return { result: command, message: 'OpenTofu apply completed.', stdoutExcerpt: command.stdout, stderrExcerpt: command.stderr };
      });

      const outputs = await runProvisionStep(input.reportStep, 'collect_outputs', async () => {
        const collected = await this.runner.output<OpenTofuOutputs>({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv });
        const summaryOut = collected.resource_summary?.value ?? null;
        const tags = [
          summaryOut?.resolved_instance_type ? `instanceType=${summaryOut.resolved_instance_type}` : null,
          summaryOut?.resolved_image_id ? `imageId=${summaryOut.resolved_image_id}` : null,
          summaryOut?.snat_entry_ids ? `snat=${Object.keys(summaryOut.snat_entry_ids).join(',')}` : null,
          summaryOut?.dnat_entry_ids ? `dnat=${Object.keys(summaryOut.dnat_entry_ids).join(',')}` : null,
        ].filter((v): v is string => Boolean(v));
        await fs.writeFile(workspace.outputsFilePath, `${JSON.stringify(collected, null, 2)}\n`, 'utf8');
        return { result: collected, message: `Collected OpenTofu outputs into ${workspace.outputsFilePath}${tags.length ? ` (${tags.join(' | ')})` : ''}` };
      });

      return buildOpenTofuCreateResult({
        input, plan, workspaceDir: workspace.workspaceDir, outputsFilePath: workspace.outputsFilePath, outputs,
        stateResources: await this.inspectResources(input), compiledContainers, containerCloudWorkspaceId, pullHost,
        shouldDeployContainers, preApplyContainersCleaned, containerPool: this.containerPool, containerPersistence: this.containerPersistence,
      });
    } finally {
      await workspace.cleanupRunnerEnv?.();
    }
  }

  private async prepareAliyunHostDeadlinesIfNeeded(
    input: RangeProvisionCreateInput, workspace: PreparedWorkspace, planned: unknown, isFreshCreate: boolean,
  ): Promise<unknown> {
    if (input.instanceMode === 'single' || !input.expiresAt) return planned;
    const originalState = workspace.priorState;
    const variables = workspace.renderedVariables!;
    const deployed = new Set(originalState?.instances.filter((r) => VM_RESOURCE_TYPES.includes(r.type)).map((r) => resourceInstanceKey(r.address)) ?? []);
    const added = variables.hosts.filter((host: any) => !deployed.has(host.key));
    if (!added.length) return planned;

    assertPlatformExpirationSupportsCloudDeadline(input.runtimeConfig?.provider ?? 'alibaba_cloud', input.expiresAt);
    if (Date.parse(input.expiresAt) <= Date.now()) throw new Error('Range expired before network preparation');
    if (input.runtimeConfig?.provider === 'openstack') return planned;

    const targets = networkPreparationTargets(planned);
    if (targets.length) {
      await runProvisionStep(input.reportStep, 'prepare_host_network', async () => {
        const networkPlanPath = path.join(workspace.workspaceDir, 'host-network.tfplan');
        await this.runner.plan({
          workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv,
          planFilePath: networkPlanPath, varsFilePath: workspace.varsFilePath, targets,
          ...(isFreshCreate ? { refresh: false } : {}),
        });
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

    const deadlines = await this.freezeHostDeadlines(input, workspace, added.map((h: any) => h.key));
    for (const host of added) {
      assertCloudReleaseDeadlineCanCreate(deadlines[host.key]);
      host.auto_release_time = deadlines[host.key].cloudReleaseAt;
    }
    await fs.writeFile(workspace.varsFilePath, `${JSON.stringify(variables, null, 2)}\n`, { mode: 0o600 });
    await this.runner.plan({
      workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv,
      planFilePath: workspace.planFilePath, varsFilePath: workspace.varsFilePath,
      ...(isFreshCreate ? { refresh: false } : {}),
    });
    const nextPlanned = await this.runner.showPlan({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, planFilePath: workspace.planFilePath });
    if (originalState?.instances.some((r) => VM_RESOURCE_TYPES.includes(r.type))) {
      const preparedState = (await readWorkspaceState(workspace.workspaceDir, true))!;
      const preparedInventory = await this.inspectResources(input);
      assertApprovedRangeUpdatePlan({
        plan: nextPlanned, state: preparedState, priorVariables: preparedNetworkVariables(workspace.priorVariables!, variables),
        nextVariables: variables, approval: input.changeApproval!, account: input.runtimeConfig!,
        rangeInstanceId: input.rangeInstanceId, billingTags: input.billingTags,
        knownResourceSummary: { ...input.knownResourceSummary!, ...preparedInventory, executionContext: input.knownResourceSummary!.executionContext },
      });
    }
    for (const host of added) assertCloudReleaseDeadlineCanCreate(deadlines[host.key]);
    return nextPlanned;
  }

  private async applyWithCreationReceipts(
    input: RangeProvisionCreateInput, workspace: PreparedWorkspace, planFilePath: string, plan: unknown, priorState?: WorkspaceState | null,
  ) {
    const observer = input.onResourceCreated
      ? createRangeResourceReceiptObserver({
          plan, priorState: priorState === undefined ? await readWorkspaceState(workspace.workspaceDir) : priorState,
          provider: input.runtimeConfig?.provider ?? 'alibaba_cloud', onCreated: input.onResourceCreated,
        })
      : null;
    try {
      return await this.runner.apply({
        workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, planFilePath,
        ...(observer ? { onResourceApplied: observer.onResourceApplied } : {}),
      });
    } finally {
      await observer?.drain();
    }
  }

  async destroy(input: RangeProvisionDestroyInput): Promise<void> {
    const workspace = await runProvisionStep(input.reportStep, 'render_template', async () => {
      const prepared = await this.prepareDestroyWorkspace(input);
      return {
        result: prepared,
        message: prepared ? `Reusing persisted destroy workspace at ${prepared.workspaceDir}` : 'No local state or apply attempt exists; nothing to destroy.',
      };
    });
    if (!workspace) return;

    try {
      await runProvisionStep(input.reportStep, 'tofu_init', async () => {
        const command = await this.runner.init({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, upgrade: true });
        return { result: command, message: 'OpenTofu init completed before destroy.', stdoutExcerpt: command.stdout, stderrExcerpt: command.stderr };
      });
      const priorState = (await readWorkspaceState(workspace.workspaceDir, true))!;
      assertPendingApplyAncestor(priorState, await readPendingApplyEvidence(workspace.workspaceDir));
      const unresolvedApply = await hasUnresolvedApply(workspace.workspaceDir, priorState);
      await runProvisionStep(input.reportStep, 'destroy', async () => {
        await cleanupOpenStackRangeContainersOnDestroy({ input, containerPool: this.containerPool, containerPersistence: this.containerPersistence });
        const command = await this.runner.destroy({ workspaceDir: workspace.workspaceDir, signal: input.signal, env: workspace.runnerEnv, varsFilePath: workspace.varsFilePath });
        const absenceProof = unresolvedApply
          ? await verifyAliyunUnresolvedApplyAbsence({
              input,
              workspaceDir: workspace.workspaceDir,
              varsFilePath: workspace.varsFilePath,
              priorState,
            })
          : false;
        await assertDestroyComplete(workspace.workspaceDir, priorState, unresolvedApply && !absenceProof);
        return { result: command, message: 'OpenTofu destroy completed.', stdoutExcerpt: command.stdout, stderrExcerpt: command.stderr };
      });
    } finally {
      await workspace.cleanupRunnerEnv?.();
    }
  }

  async inspectResources(input: RangeProvisionDestroyInput): Promise<RangeResourceSummary | null> {
    return inspectWorkspaceResources({ dir: path.join(this.workspacesRootDir, input.rangeInstanceId), input, assertOpenStackIdentity: assertOpenStackWorkspaceIdentity });
  }

  private async prepareDestroyWorkspace(input: RangeProvisionDestroyInput): Promise<PreparedWorkspace | null> {
    const workspaceDir = path.join(this.workspacesRootDir, input.rangeInstanceId);
    const existingState = await readWorkspaceState(workspaceDir, input.requirePersistedState === true);
    if (!existingState) return null;

    await this.inspectResources(input);
    const varsFileName = input.instanceMode === 'single' ? 'terraform.tfvars.json' : 'range.auto.tfvars.json';
    const varsFilePath = path.join(workspaceDir, varsFileName);
    for (const file of ['main.tf', 'variables.tf', 'outputs.tf', 'versions.tf', varsFileName]) {
      await assertFileExists(path.join(workspaceDir, file), 'Persisted OpenTofu destroy configuration is missing');
    }
    if (input.runtimeConfig?.provider === 'openstack') await assertOpenStackWorkspaceIdentity(workspaceDir, input);
    else await migrateAliCloudWorkspaceProvider(workspaceDir);

    const { env: runnerEnv, cleanup: cleanupRunnerEnv } = await this.buildRunnerEnvWithCleanup(input.runtimeConfig, workspaceDir);
    return {
      workspaceDir, planFilePath: path.join(workspaceDir, 'range.tfplan'),
      outputsFilePath: path.join(workspaceDir, 'outputs.json'), varsFilePath, runnerEnv, cleanupRunnerEnv,
      hasPriorState: Boolean(existingState.instances.length),
    };
  }

  private async prepareWorkspaceDir(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    preserveWorkspaceState: boolean,
  ): Promise<{ moduleDir: string; workspaceDir: string; priorState: WorkspaceState | null }> {
    const moduleDir = path.resolve(this.projectRootDir, input.templateModulePath);
    const workspaceDir = path.join(this.workspacesRootDir, input.rangeInstanceId);
    await assertDirectoryExists(moduleDir, 'OpenTofu module path does not exist');
    let priorState: WorkspaceState | null = null;
    if (preserveWorkspaceState) {
      priorState = await assertWorkspaceCanApply(workspaceDir, input.requirePersistedState === true);
    } else {
      if (input.requirePersistedState) throw new Error('OpenTofu state recovery is required before proceeding; persisted workspace was preserved');
      await assertUnusedWorkspace(workspaceDir);
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
    await fs.mkdir(workspaceDir, { recursive: true });
    return { moduleDir, workspaceDir, priorState };
  }

  private async prepareWorkspace(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    options: { preserveWorkspaceState: boolean; requireRuntimePasswords: boolean },
  ): Promise<PreparedWorkspace> {
    if (input.instanceMode === 'single') return this.prepareSingleInstanceWorkspace(input, options);
    if (input.runtimeConfig?.provider === 'openstack' && input.templateModulePath !== 'infra/opentofu/modules/openstack-enterprise-range') {
      throw new Error('OpenStack range module must match its cloud provider');
    }
    const { moduleDir, workspaceDir, priorState } = await this.prepareWorkspaceDir(input, options.preserveWorkspaceState);
    if (options.preserveWorkspaceState) {
      if (Object.keys(input.knownResourceSummary?.hostIds ?? {}).length && !priorState?.instances.some((r) => VM_RESOURCE_TYPES.includes(r.type))) {
        throw new Error('Original host state is missing but its exact platform inventory remains; recovery is required without recreating the range');
      }
      if (input.runtimeConfig?.provider === 'openstack') await assertOpenStackWorkspaceIdentity(workspaceDir, input);
    }

    const varsFilePath = path.join(workspaceDir, 'range.auto.tfvars.json');
    const wrapperFiles = buildRootWrapperFiles(moduleDir, input.runtimeConfig?.provider ?? 'alibaba_cloud', {
      endpointOverrides: input.runtimeConfig?.providerConfig?.endpointOverrides,
    });
    await Promise.all(Object.entries(wrapperFiles).map(([f, c]) => fs.writeFile(path.join(workspaceDir, f), c, 'utf8')));

    let priorVariables: Record<string, any> | undefined;
    if (priorState?.instances.some((r) => VM_RESOURCE_TYPES.includes(r.type))) {
      try {
        priorVariables = JSON.parse(await fs.readFile(varsFilePath, 'utf8'));
      } catch {
        throw new Error('Existing host startup data cannot be verified; persisted variables were preserved');
      }
      assertRangeStateOwnership(priorState, priorVariables!, input.runtimeConfig!, input.rangeInstanceId, input.billingTags);
      if (!('changeApproval' in input) || !input.changeApproval) {
        throw new Error('Runtime topology update requires a confirmed preview; persisted variables were preserved');
      }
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
    await fs.writeFile(varsFilePath, `${JSON.stringify(variables, null, 2)}\n`, input.runtimeConfig?.provider === 'openstack' ? { mode: 0o600 } : 'utf8');
    if (input.runtimeConfig?.provider === 'openstack') {
      await fs.writeFile(path.join(workspaceDir, 'openstack-range-identity.json'), JSON.stringify(buildOpenStackWorkspaceIdentity(input)), { mode: 0o600 });
    }

    const { env: runnerEnv, cleanup: cleanupRunnerEnv } = await this.buildRunnerEnvWithCleanup(input.runtimeConfig, workspaceDir);
    return {
      workspaceDir, planFilePath: path.join(workspaceDir, 'range.tfplan'), outputsFilePath: path.join(workspaceDir, 'outputs.json'),
      varsFilePath, runnerEnv, cleanupRunnerEnv, hasPriorState: Boolean(priorState?.instances.length), renderedVariables: variables,
      ...(priorState && priorVariables ? { priorState, priorVariables } : {}),
    };
  }

  private async prepareSingleInstanceWorkspace(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    options: { preserveWorkspaceState: boolean; requireRuntimePasswords: boolean },
  ): Promise<PreparedWorkspace> {
    if (!input.singleInstanceConfig) throw new Error('Single instance config missing');
    if (!input.singleNetworkProfile) throw new Error('Single instance network profile missing');
    const { moduleDir, workspaceDir, priorState } = await this.prepareWorkspaceDir(input, options.preserveWorkspaceState);
    const files = await buildSingleInstanceWorkspaceFiles({
      env: this.env, resolveRuntimeConfig: (c) => this.resolveRuntimeConfig(c),
      availableInstanceTypeResolver: this.availableInstanceTypeResolver, moduleSource: moduleDir,
      rangeInstanceId: input.rangeInstanceId, runtimeConfig: input.runtimeConfig,
      runtimeCredentials: input.runtimeCredentials, requireRuntimePasswords: options.requireRuntimePasswords,
      singleInstanceConfig: input.singleInstanceConfig, singleNetworkProfile: input.singleNetworkProfile,
    });
    await Promise.all(Object.entries(files).map(([f, c]) => fs.writeFile(path.join(workspaceDir, f), c, 'utf8')));
    return {
      workspaceDir, planFilePath: path.join(workspaceDir, 'single-instance.tfplan'),
      outputsFilePath: path.join(workspaceDir, 'outputs.json'), varsFilePath: path.join(workspaceDir, 'terraform.tfvars.json'),
      runnerEnv: await this.buildRunnerEnv(input.runtimeConfig), hasPriorState: Boolean(priorState?.instances.length),
    };
  }

  private async freezeHostDeadlines(input: RangeProvisionCreateInput, workspace: PreparedWorkspace, addedHostKeys: string[]) {
    return freezeHostDeadlines(input, workspace.workspaceDir, addedHostKeys);
  }

  private async buildVariables(
    input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
    options: { requireRuntimePasswords: boolean; priorState?: WorkspaceState; priorVariables?: Record<string, any> },
  ) {
    const plan = buildEnterpriseProvisionPlan({
      rangeInstanceId: input.rangeInstanceId, templateModulePath: input.templateModulePath,
      topologySpec: input.topologySpec, compiledProvisionSpec: input.compiledProvisionSpec,
      compiledSpec: input.compiledSpec, allocatedCidr: input.allocatedCidr,
    });
    const runtimeConfig = this.resolveRuntimeConfig(input.runtimeConfig);
    const prior = options.priorState && options.priorVariables ? { priorState: options.priorState, priorVariables: options.priorVariables } : {};
    if (runtimeConfig.provider === 'openstack') {
      return buildOpenStackRangeVariables({
        input, plan, account: runtimeConfig, env: this.env, requireRuntimePasswords: options.requireRuntimePasswords,
        ...prior, compiledContainers: readCompiledContainers(input.compiledProvisionSpec), containerHostFlavorTiers: resolveContainerHostFlavorTiers(),
      });
    }
    return buildAliyunRangeVariables({
      input, plan, runtimeConfig, env: this.env, enableZoneScheduling: this.enableZoneScheduling, renderer: this.renderer,
      availableInstanceTypeResolver: this.availableInstanceTypeResolver, availableImageIdResolver: this.availableImageIdResolver,
      requireRuntimePasswords: options.requireRuntimePasswords, ...prior,
    });
  }

  private async buildRunnerEnvWithCleanup(
    runtimeConfig: ResolvedProvisioningRuntimeConfig = this.resolveRuntimeConfig(),
    workspaceDir?: string,
  ): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
    if (runtimeConfig.provider === 'openstack') {
      const result = await buildOpenStackRunnerEnv({
        runtimeConfig,
        workspaceDir: workspaceDir ?? this.workspacesRootDir,
        workspacesRootDir: this.workspacesRootDir,
        baseEnv: this.env,
      });
      return { env: result.env, cleanup: result.cleanup };
    }
    return { env: await this.buildRunnerEnv(runtimeConfig), cleanup: async () => {} };
  }

  private async buildRunnerEnv(runtimeConfig: ResolvedProvisioningRuntimeConfig = this.resolveRuntimeConfig()): Promise<NodeJS.ProcessEnv> {
    if (runtimeConfig.provider === 'openstack') {
      return (await buildOpenStackRunnerEnv({ runtimeConfig, workspaceDir: this.workspacesRootDir, workspacesRootDir: this.workspacesRootDir, baseEnv: this.env })).env;
    }
    const runnerEnv: NodeJS.ProcessEnv = {
      ...pickEnv(process.env, RUNNER_ENV_KEYS), ...pickEnv(this.env, RUNNER_ENV_KEYS),
      ALICLOUD_ACCESS_KEY: runtimeConfig.accessKeyId, ALICLOUD_SECRET_KEY: runtimeConfig.accessKeySecret, ALICLOUD_REGION: runtimeConfig.defaultRegion,
    };
    if (readOptionalString(this.env.OPENTOFU_PASSTHROUGH_PROXY) === '1') {
      Object.assign(runnerEnv, pickEnv(process.env, PROXY_ENV_KEYS), pickEnv(this.env, PROXY_ENV_KEYS));
    }
    return {
      ...runnerEnv,
      ...(await prepareOpenTofuProviderEnv({
        provider: runtimeConfig.provider, providerZipPath: this.env.ALICLOUD_PROVIDER_ZIP_PATH?.trim(),
        workspacesRootDir: this.workspacesRootDir, unpackedMirrorRootDir: this.env.OPENTOFU_PROVIDER_UNPACKED_MIRROR_ROOT?.trim(),
      })),
    };
  }

  private resolveRuntimeConfig(runtimeConfig?: ResolvedProvisioningRuntimeConfig): ResolvedProvisioningRuntimeConfig {
    if (runtimeConfig?.provider === 'openstack') {
      if (!runtimeConfig.accessKeyId || !runtimeConfig.accessKeySecret || !runtimeConfig.defaultRegion || !runtimeConfig.cloudAccountContextId || !runtimeConfig.accountUid || !runtimeConfig.providerConfig) {
        throw new Error('OpenStack runtime requires a complete frozen account and providerConfig; environment fallback is forbidden');
      }
      return { ...runtimeConfig, defaultRegion: runtimeConfig.defaultRegion.trim(), defaultZoneId: runtimeConfig.defaultZoneId?.trim() ?? '' };
    }
    return {
      ...runtimeConfig,
      accessKeyId: readOptionalString(runtimeConfig?.accessKeyId) ?? requireEnvValue(this.env.ALICLOUD_ACCESS_KEY, 'ALICLOUD_ACCESS_KEY'),
      accessKeySecret: readOptionalString(runtimeConfig?.accessKeySecret) ?? requireEnvValue(this.env.ALICLOUD_SECRET_KEY, 'ALICLOUD_SECRET_KEY'),
      defaultRegion: readOptionalString(runtimeConfig?.defaultRegion) ?? requireEnvValue(this.env.ALICLOUD_REGION, 'ALICLOUD_REGION'),
      defaultZoneId: readOptionalString(runtimeConfig?.defaultZoneId) ?? requireEnvValue(this.env.ALICLOUD_ZONE_ID, 'ALICLOUD_ZONE_ID'),
    };
  }
}

function pickEnv<K extends keyof NodeJS.ProcessEnv>(env: Partial<Pick<NodeJS.ProcessEnv, K>>, keys: readonly K[]): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {};
  for (const key of keys) if (env[key]) picked[key] = env[key];
  return picked;
}
