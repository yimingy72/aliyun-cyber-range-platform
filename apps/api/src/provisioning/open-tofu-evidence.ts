import fs from 'node:fs/promises';
import path from 'node:path';
import type { HostCloudReleaseDeadline, RangeResourceSummary, RangeRuntimeCredentials } from '../admin/admin-record.types';
import { isOpenStackIdentifier } from '../admin/openstack-types';
import { readOptionalString, readRecord } from '../common/value-parsers';
import { assertCloudReleaseDeadlineCanCreate, createHostCloudReleaseDeadline } from './cloud-release-deadlines';
import { createResourceNamePrefix } from './enterprise-provision-plan';
import { preserveOpenStackHostUserData } from './openstack-user-data';
import {
  APPLY_PENDING_FILE,
  assertPendingApplyAncestor,
  fileExists,
  readPendingApplyEvidence,
  readWorkspaceState,
  type WorkspaceState,
} from './opentofu-state-evidence';
import type {
  ProvisioningResourceSummary,
  RangeProvisionCreateInput,
  RangeProvisionDestroyInput,
  RangeProvisionStepReporter,
} from './provisioning.types';
import { aliyunRangeHostAddress } from './range-resource-creation-receipts';
import { assertRangeStateOwnership } from './range-update-plan-safety';

export const WORKSPACE_STATE_FILES = ['terraform.tfstate', 'terraform.tfstate.backup', 'errored.tfstate'];
export const DESTROY_PLACEHOLDER_PASSWORD = 'DestroyOnly123!';

const OPENSTACK_ALLOWED_TYPES = new Set([
  'openstack_networking_network_v2', 'openstack_networking_subnet_v2', 'openstack_networking_subnet_route_v2',
  'openstack_networking_router_v2', 'openstack_networking_router_interface_v2', 'openstack_networking_secgroup_v2',
  'openstack_networking_secgroup_rule_v2', 'openstack_networking_port_v2', 'openstack_compute_instance_v2',
  'openstack_networking_floatingip_v2', 'openstack_networking_floatingip_associate_v2',
  'openstack_networking_portforwarding_v2', 'openstack_blockstorage_volume_v3',
]);
const OPENSTACK_TAGGED_NETWORK_TYPES = new Set([
  'openstack_networking_network_v2', 'openstack_networking_subnet_v2', 'openstack_networking_router_v2',
  'openstack_networking_secgroup_v2', 'openstack_networking_port_v2', 'openstack_networking_floatingip_v2',
]);
const ALICLOUD_TAG_TYPES = new Set([
  'alicloud_vpc', 'alicloud_vswitch', 'alicloud_network_acl', 'alicloud_security_group',
  'alicloud_instance', 'alicloud_network_interface', 'alicloud_nat_gateway', 'alicloud_eip_address',
]);
const ALICLOUD_RELATION_TYPES = new Set([
  'alicloud_vpc_ipv4_cidr_block', 'alicloud_security_group_rule', 'alicloud_network_interface_attachment',
  'alicloud_eip_association', 'alicloud_snat_entry', 'alicloud_forward_entry',
]);
const SUMMARY_FIELDS: Record<string, keyof RangeResourceSummary> = {
  alicloud_vswitch: 'subnetIds', alicloud_network_acl: 'networkAclIds', alicloud_security_group: 'securityGroupIds',
  alicloud_instance: 'hostIds', alicloud_network_interface: 'secondaryNetworkInterfaceIds',
  alicloud_nat_gateway: 'natGatewayIds', alicloud_snat_entry: 'snatEntryIds', alicloud_forward_entry: 'dnatEntryIds',
  alicloud_eip_address: 'eipAllocationIds', openstack_networking_subnet_v2: 'subnetIds',
  openstack_networking_subnet_route_v2: 'routeTableIds', openstack_networking_secgroup_v2: 'securityGroupIds',
  openstack_compute_instance_v2: 'hostIds', openstack_networking_router_v2: 'natGatewayIds',
  openstack_networking_floatingip_v2: 'eipAllocationIds', openstack_networking_portforwarding_v2: 'dnatEntryIds',
  openstack_blockstorage_volume_v3: 'dataDiskIds',
};
const HOST_NETWORK_PREPARATION_TYPES = new Set([
  'alicloud_vpc', 'alicloud_vpc_ipv4_cidr_block', 'alicloud_vswitch', 'alicloud_security_group',
  'alicloud_security_group_rule', 'alicloud_network_acl', 'alicloud_network_interface', 'alicloud_eip_address',
  'tencentcloud_vpc', 'tencentcloud_subnet', 'tencentcloud_security_group', 'tencentcloud_security_group_rule_set',
  'tencentcloud_vpc_acl', 'tencentcloud_vpc_acl_attachment', 'tencentcloud_eni', 'tencentcloud_nat_gateway',
  'tencentcloud_eip', 'tencentcloud_route_table', 'tencentcloud_route_table_association',
  'openstack_networking_network_v2', 'openstack_networking_subnet_v2', 'openstack_networking_subnet_route_v2',
  'openstack_networking_router_v2', 'openstack_networking_router_interface_v2', 'openstack_networking_secgroup_v2',
  'openstack_networking_secgroup_rule_v2', 'openstack_networking_port_v2', 'openstack_networking_floatingip_v2',
]);

export function resourceInstanceKey(address: string): string {
  const indexed = address.match(/\[("(?:[^"\\]|\\.)*"|\d+)\]$/);
  return indexed ? String(JSON.parse(indexed[1])) : address;
}

export function addResourceId(values: Record<string, string>, address: string, id: string): void {
  let key = resourceInstanceKey(address);
  let suffix = 1;
  while (values[key] && values[key] !== id) key = `${address}#${suffix++}`;
  values[key] = id;
}

export function requireEnvValue(value: string | null | undefined, name: string): string {
  const trimmed = readOptionalString(value);
  if (!trimmed) throw new Error(`Missing required OpenTofu setting: ${name}`);
  return trimmed;
}

export function requireRuntimePassword(runtimeCredentials: RangeRuntimeCredentials | undefined, hostKey: string): string {
  const password = readOptionalString(runtimeCredentials?.[hostKey]?.password);
  if (!password) throw new Error(`Missing persisted runtime password for host: ${hostKey}`);
  return password;
}

export async function assertDirectoryExists(targetPath: string, message: string): Promise<void> {
  if (!(await fs.stat(targetPath).catch(() => null))?.isDirectory()) throw new Error(`${message}: ${targetPath}`);
}

export async function assertFileExists(targetPath: string, message: string): Promise<void> {
  if (!(await fs.stat(targetPath).catch(() => null))?.isFile()) throw new Error(`${message}: ${targetPath}`);
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function assertUnusedWorkspace(workspaceDir: string): Promise<void> {
  for (const file of [...WORKSPACE_STATE_FILES, APPLY_PENDING_FILE, '.range-apply-complete.json']) {
    if (await pathExists(path.join(workspaceDir, file))) {
      throw new Error('Cannot replace an OpenTofu workspace with persisted state or an apply attempt');
    }
  }
}

export function trimExcerpt(value: string | null | undefined, limit = 4000): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length <= limit ? trimmed : trimmed.slice(trimmed.length - limit);
}

export async function runProvisionStep<T>(
  reportStep: RangeProvisionStepReporter | undefined,
  stepName: string,
  action: () => Promise<{ result: T; message?: string | null; stdoutExcerpt?: string | null; stderrExcerpt?: string | null }>,
): Promise<T> {
  await reportStep?.({ stepName, status: 'running' });
  try {
    const outcome = await action();
    await reportStep?.({
      stepName, status: 'succeeded', message: outcome.message ?? null,
      stdoutExcerpt: trimExcerpt(outcome.stdoutExcerpt), stderrExcerpt: trimExcerpt(outcome.stderrExcerpt),
    });
    return outcome.result;
  } catch (error) {
    const err = error instanceof Error ? (error as Error & { stdout?: string; stderr?: string }) : null;
    await reportStep?.({
      stepName, status: 'failed', message: err?.message ?? 'Unknown OpenTofu step failure',
      stdoutExcerpt: trimExcerpt(err?.stdout), stderrExcerpt: trimExcerpt(err?.stderr),
    });
    throw error;
  }
}

export function preserveDeployedRangeUserData<T extends Record<string, any>>(
  input: RangeProvisionCreateInput | RangeProvisionDestroyInput,
  state: WorkspaceState,
  priorVariables: unknown,
  nextVariables: T,
): T {
  const fail = (): never => {
    throw new Error('Existing host startup data or frozen ownership cannot be verified; persisted variables were preserved');
  };
  const next = nextVariables as Record<string, any>;
  const account = input.runtimeConfig;
  const prior = readRecord(priorVariables);
  const provider = account?.provider;
  const type = provider === 'openstack' ? 'openstack_compute_instance_v2' : 'alicloud_instance';
  const resources = state.instances.filter((r) => ['alicloud_instance', 'openstack_compute_instance_v2'].includes(r.type));
  if (!resources.length) return nextVariables;
  if (
    !account?.accountUid || !account.cloudAccountContextId || !['alibaba_cloud', 'openstack'].includes(provider ?? '') ||
    !prior || !Array.isArray(prior.hosts) || !Array.isArray(next.hosts)
  ) fail();

  const owns = (tags: any) =>
    tags &&
    tags.CloudProvider === provider &&
    tags.CloudAccountUid === account!.accountUid &&
    tags.CloudAccountContextId === account!.cloudAccountContextId &&
    (tags.RangeInstanceId === input.rangeInstanceId || tags.range_instance_id === input.rangeInstanceId) &&
    ['RangeInstanceId', 'range_instance_id'].every((k) => tags[k] === undefined || tags[k] === input.rangeInstanceId) &&
    tags.CreatedBy === 'cyber-range-platform' &&
    ['PlatformScope', 'PlatformUserId'].every((k) => input.billingTags?.[k] === undefined || tags[k] === input.billingTags[k]);
  if (!owns(prior!.tags) || (provider === 'openstack' && prior!.region !== account!.defaultRegion)) fail();

  const deployed = new Set<string>();
  for (const resource of resources) {
    const key = resourceInstanceKey(resource.address);
    const commonInvalid =
      resource.type !== type || resource.module !== 'module.range' || resource.tainted ||
      !resource.address.startsWith(`module.range.${type}.hosts[`) || deployed.has(key);
    if (provider === 'openstack') {
      if (commonInvalid || !owns(resource.attributes.metadata) || typeof resource.attributes.id !== 'string' || !isOpenStackIdentifier(resource.attributes.id)) fail();
    } else if (
      commonInvalid || !owns(resource.attributes.tags) ||
      typeof resource.attributes.availability_zone !== 'string' ||
      !resource.attributes.availability_zone.startsWith(`${account!.defaultRegion}-`) ||
      resource.attributes.availability_zone !== prior!.zone_id ||
      typeof resource.attributes.id !== 'string' || !/^i-[a-z0-9]+$/.test(resource.attributes.id)
    ) fail();
    if ((prior!.hosts as any[]).filter((h) => h?.key === key).length !== 1) fail();
    deployed.add(key);
  }
  if (provider === 'openstack') return preserveOpenStackHostUserData(deployed, prior as any, next) as T;

  const scripts = prior!.bootstrap_scripts as any[];
  if (
    !Array.isArray(scripts) || !Array.isArray(next.bootstrap_scripts) ||
    scripts.some((s) =>
      !s || typeof s.key !== 'string' || typeof s.name !== 'string' ||
      !['shell', 'powershell', 'cloud-init'].includes(s.type) || typeof s.content !== 'string' ||
      !Array.isArray(s.target_host_keys) || s.target_host_keys.some((k: unknown) => typeof k !== 'string') ||
      new Set(s.target_host_keys).size !== s.target_host_keys.length,
    )
  ) fail();

  const remaining = new Set(next.hosts.map((h: any) => h.key));
  const filterScripts = (list: any[], keep: (key: string) => boolean) =>
    list.flatMap((s) => {
      const keys = s.target_host_keys.filter(keep);
      return keys.length ? [{ ...s, target_host_keys: keys }] : [];
    });
  next.bootstrap_scripts = [
    ...filterScripts(next.bootstrap_scripts, (k) => !deployed.has(k)),
    ...filterScripts(scripts, (k) => deployed.has(k) && remaining.has(k)),
  ];
  return nextVariables;
}

export function networkPreparationTargets(plan: unknown): string[] {
  const changes = (plan as any)?.resource_changes;
  if (!Array.isArray(changes)) throw new Error('Host network preparation requires a complete resource plan');
  return changes
    .filter((r) => r.mode === 'managed' && HOST_NETWORK_PREPARATION_TYPES.has(r.type) && r.change?.actions?.length === 1 && r.change.actions[0] === 'create')
    .map((r) => {
      if (typeof r.address !== 'string' || !r.address.startsWith('module.range.')) {
        throw new Error('Host network preparation has a foreign resource address');
      }
      return r.address;
    });
}

export function assertNetworkPreparationPlan(plan: unknown, fullPlan: unknown): void {
  const changes = (plan as any)?.resource_changes;
  const approved = new Map<string, any>(((fullPlan as any)?.resource_changes ?? []).map((r: any) => [r.address, r]));
  if (!Array.isArray(changes) || (plan as any).errored || (plan as any).complete === false) {
    throw new Error('Host network preparation plan is incomplete');
  }
  for (const r of changes) {
    if (r.mode === 'data' || (r.change?.actions?.length === 1 && r.change.actions[0] === 'no-op')) continue;
    const original = approved.get(r.address);
    if (
      r.mode !== 'managed' || !HOST_NETWORK_PREPARATION_TYPES.has(r.type) || !original || r.type !== original.type ||
      r.change?.actions?.length !== 1 || !['create', 'update'].includes(r.change.actions[0]) ||
      JSON.stringify(r.change.actions) !== JSON.stringify(original.change?.actions) ||
      (r.change.actions[0] === 'update' && JSON.stringify(r.change.before) !== JSON.stringify(original.change.before))
    ) {
      throw new Error('Host network preparation attempted a host, delete, replacement or unapproved change');
    }
  }
}

export function preparedNetworkVariables(prior: Record<string, any>, next: Record<string, any>): Record<string, any> {
  const combined = structuredClone(prior);
  for (const [key, value] of Object.entries(next)) {
    if (Array.isArray(value) && Array.isArray(combined[key])) {
      const identity = (entry: any) => entry?.key ?? entry?.host_key;
      const seen = new Set(combined[key].map(identity));
      for (const entry of value) {
        if (!seen.has(identity(entry))) {
          combined[key].push(structuredClone(entry));
          seen.add(identity(entry));
        }
      }
    }
  }
  combined.host_passwords = { ...next.host_passwords, ...prior.host_passwords };
  return combined;
}

export async function freezeHostDeadlines(
  input: RangeProvisionCreateInput,
  workspaceDir: string,
  addedHostKeys: string[],
): Promise<Record<string, HostCloudReleaseDeadline>> {
  if (!input.expiresAt || !input.billingTags?.PlatformCreateJobId || !input.runtimeConfig?.provider) {
    throw new Error('Host creation requires its frozen provider, platform expiry and original source job');
  }
  const file = path.join(workspaceDir, 'host-cloud-release-deadlines.json');
  const recorded = (await fileExists(file)) ? JSON.parse(await fs.readFile(file, 'utf8')) : {};
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) {
    throw new Error('Persisted host release deadline is malformed');
  }
  const records: Record<string, HostCloudReleaseDeadline> = { ...input.knownResourceSummary?.cloudReleaseDeadlines, ...recorded };
  for (const [key, known] of Object.entries(input.knownResourceSummary?.cloudReleaseDeadlines ?? {})) {
    const original = recorded[key];
    if (original && ['provider', 'platformExpiresAt', 'creationPhaseStartedAt', 'cloudReleaseAt', 'sourceProvisionJobId'].some((f) => original[f] !== (known as any)[f])) {
      if (
        !input.knownResourceSummary?.expiryChangeJobId || known.status !== 'verified' ||
        known.platformExpiresAt !== input.expiresAt || known.instanceId !== input.knownResourceSummary.hostIds?.[key] ||
        ['provider', 'creationPhaseStartedAt', 'sourceProvisionJobId'].some((f) => original[f] !== (known as any)[f])
      ) {
        throw new Error('Persisted cloud release deadline conflicts with the platform inventory');
      }
      records[key] = known;
    }
  }
  const startedAt = new Date().toISOString();
  for (const key of addedHostKeys) {
    records[key] ??= createHostCloudReleaseDeadline({
      provider: input.runtimeConfig.provider,
      platformExpiresAt: input.expiresAt,
      creationPhaseStartedAt: startedAt,
      sourceProvisionJobId: input.billingTags.PlatformCreateJobId,
    });
    if (records[key].provider !== input.runtimeConfig.provider || Date.parse(records[key].platformExpiresAt) !== Date.parse(input.expiresAt)) {
      throw new Error('Host cloud release deadline differs from its frozen provider or platform expiry');
    }
    assertCloudReleaseDeadlineCanCreate(records[key]);
  }
  await fs.writeFile(file, JSON.stringify(records), { mode: 0o600 });
  await input.onHostCreationPhase?.(records);
  return records;
}

export async function verifyAliyunUnresolvedApplyAbsence(params: {
  input: RangeProvisionDestroyInput;
  workspaceDir: string;
  varsFilePath: string;
  priorState: WorkspaceState;
}): Promise<boolean> {
  const { input, workspaceDir, varsFilePath, priorState } = params;
  if (input.runtimeConfig?.provider !== 'alibaba_cloud' || !input.verifyUnresolvedApplyAbsence) return false;
  const empty = await readWorkspaceState(workspaceDir, true);
  if (!empty || empty.lineage !== priorState.lineage || empty.serial < priorState.serial || empty.instances.length) {
    throw new Error('Alibaba absence recovery requires a verified empty state in its original lineage');
  }
  const pending = await readPendingApplyEvidence(workspaceDir);
  const variables = JSON.parse(await fs.readFile(varsFilePath, 'utf8'));
  const tags = variables.tags;
  if (
    input.instanceMode === 'single' || input.templateModulePath !== 'infra/opentofu/modules/alicloud-enterprise-range' ||
    !pending?.sourceProvisionJobId || !pending.submittedAt || !Number.isFinite(Date.parse(pending.submittedAt)) ||
    variables.resource_name_prefix !== createResourceNamePrefix(input.rangeInstanceId) ||
    variables.zone_id !== input.runtimeConfig.defaultZoneId ||
    !tags || tags.CloudProvider !== 'alibaba_cloud' || tags.CreatedBy !== 'cyber-range-platform' ||
    tags.PlatformManaged !== 'true' || tags.RangeInstanceId !== input.rangeInstanceId ||
    tags.range_instance_id !== input.rangeInstanceId || tags.CloudAccountUid !== input.runtimeConfig.accountUid ||
    tags.CloudAccountContextId !== input.runtimeConfig.cloudAccountContextId ||
    tags.PlatformCreateJobId !== pending.sourceProvisionJobId ||
    ['PlatformScope', 'PlatformUserId'].some((k) => input.billingTags?.[k] !== undefined && tags[k] !== input.billingTags[k]) ||
    !Array.isArray(variables.hosts) || !variables.hosts.length ||
    variables.hosts.some((h: any) => typeof h?.key !== 'string' || !h.key) ||
    !Array.isArray(variables.eips) || variables.eips.some((e: any) => typeof e?.name !== 'string' || !e.name)
  ) {
    throw new Error('Alibaba absence recovery intent differs from its original frozen submission');
  }
  const hostKeys = variables.hosts.map((h: { key: string }) => h.key) as string[];
  const newHostKeys = hostKeys.filter((key) => {
    const address = aliyunRangeHostAddress(key);
    return pending.createAddresses.includes(address) && !Object.hasOwn(pending.priorIds, address);
  });
  await input.verifyUnresolvedApplyAbsence({
    sourceProvisionJobId: pending.sourceProvisionJobId, submittedAt: pending.submittedAt, hostKeys,
    ...(newHostKeys.length ? { newHostKeys } : {}),
    eipNames: variables.eips.map((e: any) => e.name.replaceAll(' ', '-').slice(0, 128)),
  });
  if (JSON.stringify(await readPendingApplyEvidence(workspaceDir)) !== JSON.stringify(pending)) {
    throw new Error('Alibaba pending apply generation changed during absence recovery');
  }
  return true;
}

export async function inspectWorkspaceResources(params: {
  dir: string;
  input: RangeProvisionDestroyInput;
  assertOpenStackIdentity: (dir: string, input: RangeProvisionDestroyInput) => Promise<void>;
}): Promise<RangeResourceSummary | null> {
  const { dir, input } = params;
  const state = await readWorkspaceState(dir, input.requirePersistedState === true);
  if (!state) return null;
  const summary: RangeResourceSummary = { mode: 'opentofu', workspaceDir: dir };
  const openstack = input.runtimeConfig?.provider === 'openstack';
  if (openstack) await params.assertOpenStackIdentity(dir, input);
  const expectedRangeTag = `RangeInstanceId=${input.rangeInstanceId}`.replace(/,/g, '_').slice(0, 60);

  for (const instance of state.instances) {
    if (openstack) {
      if (instance.module !== 'module.range' || !OPENSTACK_ALLOWED_TYPES.has(instance.type)) {
        throw new Error('OpenStack state contains resources outside this range');
      }
      if (instance.type === 'openstack_compute_instance_v2') {
        const meta = instance.attributes.metadata as Record<string, string> | undefined;
        if (
          !meta || meta.CloudProvider !== 'openstack' || meta.RangeInstanceId !== input.rangeInstanceId ||
          meta.CloudAccountContextId !== input.runtimeConfig?.cloudAccountContextId ||
          meta.CloudAccountUid !== input.runtimeConfig?.accountUid || meta.CreatedBy !== 'cyber-range-platform'
        ) throw new Error('OpenStack range instance ownership cannot be verified');
      } else if (OPENSTACK_TAGGED_NETWORK_TYPES.has(instance.type)) {
        const tags = Array.isArray(instance.attributes.tags) ? instance.attributes.tags.filter((e): e is string => typeof e === 'string') : [];
        if (tags.length > 0) {
          const tagSet = new Set(tags);
          if (!tagSet.has('CreatedBy=cyber-range-platform') || !tagSet.has('CloudProvider=openstack') || !tagSet.has(expectedRangeTag)) {
            throw new Error('OpenStack range network resource ownership cannot be verified');
          }
        } else {
          const description = typeof instance.attributes.description === 'string' ? instance.attributes.description : '';
          if (!description.includes(`RangeInstanceId=${input.rangeInstanceId}`) && !description.includes(`(${input.rangeInstanceId})`)) {
            throw new Error('OpenStack range network resource ownership cannot be verified');
          }
        }
      }
    }
    if (instance.type.startsWith('alicloud_')) {
      if (instance.module !== 'module.range' || (!ALICLOUD_TAG_TYPES.has(instance.type) && !ALICLOUD_RELATION_TYPES.has(instance.type))) {
        throw new Error('OpenTofu state contains resources outside this range');
      }
      const tags = instance.attributes.tags as Record<string, unknown> | undefined;
      if (ALICLOUD_TAG_TYPES.has(instance.type) && tags?.range_instance_id !== input.rangeInstanceId && tags?.RangeInstanceId !== input.rangeInstanceId) {
        throw new Error('OpenTofu range resource ownership could not be verified');
      }
      if (ALICLOUD_TAG_TYPES.has(instance.type) && ['CloudAccountContextId', 'CloudAccountUid'].some((k) => input.billingTags?.[k] && tags?.[k] !== input.billingTags[k])) {
        throw new Error('OpenTofu range resource source account could not be verified');
      }
    }
    if (instance.type === 'alicloud_vpc') {
      if (summary.vpcId && summary.vpcId !== instance.attributes.id) throw new Error('OpenTofu state contains multiple VPCs');
      summary.vpcId = instance.attributes.id as string;
    }
    if (instance.type === 'openstack_networking_network_v2' && typeof instance.attributes.id === 'string') {
      summary.vpcId ??= instance.attributes.id;
      const netValues = ((summary as ProvisioningResourceSummary).networkIds ?? Object.create(null)) as Record<string, string>;
      addResourceId(netValues, instance.address, instance.attributes.id);
      (summary as ProvisioningResourceSummary).networkIds = netValues;
    }
    if (instance.type === 'openstack_networking_router_v2' && typeof instance.attributes.id === 'string') {
      const values = (summary.natGatewayIds ?? Object.create(null)) as Record<string, string>;
      const routerKey = instance.address.includes('.external[') ? 'external' : instance.address.includes('.internal[') ? 'internal' : resourceInstanceKey(instance.address);
      values[routerKey] = instance.attributes.id;
      summary.natGatewayIds = values;
      continue;
    }
    if (instance.type === 'openstack_networking_port_v2' && typeof instance.attributes.id === 'string') {
      const portValues = ((summary as ProvisioningResourceSummary).portIds ?? Object.create(null)) as Record<string, string>;
      addResourceId(portValues, instance.address, instance.attributes.id);
      (summary as ProvisioningResourceSummary).portIds = portValues;
      if (!resourceInstanceKey(instance.address).endsWith('-0') && instance.address.includes('.nics[')) {
        const values = (summary.secondaryNetworkInterfaceIds ?? Object.create(null)) as Record<string, string>;
        addResourceId(values, instance.address, instance.attributes.id);
        summary.secondaryNetworkInterfaceIds = values;
      }
    }
    const field = SUMMARY_FIELDS[instance.type];
    if (field) {
      const values = (summary[field] ?? Object.create(null)) as Record<string, string>;
      addResourceId(values, instance.address, instance.attributes.id as string);
      (summary as Record<string, unknown>)[field] = values;
    }
    if (instance.type === 'alicloud_instance' && typeof instance.attributes.system_disk_id === 'string' && instance.attributes.system_disk_id) {
      addResourceId((summary.systemDiskIds ??= Object.create(null)), instance.address, instance.attributes.system_disk_id);
    }
  }

  if (input.runtimeConfig?.provider === 'alibaba_cloud' && input.onExecutionZoneRecovered) {
    const variables = JSON.parse(await fs.readFile(path.join(dir, 'range.auto.tfvars.json'), 'utf8'));
    if (variables.zone_id !== input.runtimeConfig.defaultZoneId) {
      if (!state.instances.some((r) => r.type === 'alicloud_instance') || !input.assertRecoveryClaim || !input.assertRecoverySourceJob) {
        throw new Error('Execution zone recovery requires original native host state and its active claim');
      }
      assertRangeStateOwnership(state, variables, input.runtimeConfig, input.rangeInstanceId, input.billingTags);
      const pending = await readPendingApplyEvidence(dir);
      assertPendingApplyAncestor(state, pending);
      const sourceJobId = variables.tags?.PlatformCreateJobId;
      if (typeof sourceJobId !== 'string' || !sourceJobId || (pending && pending.sourceProvisionJobId !== sourceJobId)) {
        throw new Error('Execution zone recovery has no matching original apply source');
      }
      await input.assertRecoverySourceJob(sourceJobId);
      await input.assertRecoveryClaim();
      await input.onExecutionZoneRecovered(variables.zone_id);
    }
  }
  return summary;
}
