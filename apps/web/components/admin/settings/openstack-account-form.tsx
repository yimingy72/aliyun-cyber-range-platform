'use client';

import { useState, type RefObject } from 'react';
import { ChevronDown, ExternalLink, PlugZap } from 'lucide-react';
import {
  discoverOpenStackResources,
  testOpenStackConnection,
  testOpenStackRegistryConnection,
} from '@/lib/admin-api';
import type {
  CloudAccountContext,
  OpenStackConnectionTestResult,
  OpenStackContainerHostPoolConfig,
  OpenStackContainerRegistryConfig,
  OpenStackContainerRegistryType,
  OpenStackDiscoveryPayload,
  OpenStackEndpointOverrideKey,
  OpenStackProviderConfig,
  OpenStackRegistryTestResult,
  OpenStackTargetAccessMode,
  SaveCloudAccountInput,
} from '@/lib/admin-types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AdminNotice } from '../shared/admin-notice';
import { AdminSelectField } from '../shared/admin-select-field';

export type OpenStackFormState = {
  displayName: string;
  authUrl: string;
  authType: 'application_credential' | 'password';
  accessKeyId: string;
  accessKeySecret: string;
  projectId: string;
  projectName: string;
  userDomainName: string;
  projectDomainName: string;
  regionId: string;
  zoneId: string;
  externalNetworkId: string;
  externalNetworkName: string;
  endpointInterface: 'public' | 'internal';
  powerStopMode: 'os-stop' | 'shelve';
  targetAccessMode: OpenStackTargetAccessMode;
  platformIngressHost: string;
  bootFromVolume: boolean;
  insecure: boolean;
  caCert: string;
  novncPublicBaseUrl: string;
  novncUpstreamUrl: string;
  swiftPublicBaseUrl: string;
  swiftForceStreamProxy: boolean;
  dnsNameservers: string;
  endpointOverrides: Record<OpenStackEndpointOverrideKey, string>;
  containerHostPool: {
    managementNetworkId: string;
    managementSubnetId: string;
    managementSecurityGroupId: string;
    goldenImageId: string;
    registryPullHost: string;
    bootstrapEndpointUrl: string;
    platformSourceCidrs: string;
    externalPlatformMode: boolean;
    externalPlatformModeExplicit?: boolean;
  };
  containerRegistry: {
    type: OpenStackContainerRegistryType;
    url: string;
    pullHost: string;
    project: string;
    username: string;
    password: string;
    hasPassword: boolean;
    caCertPem: string;
    insecureSkipVerify: boolean;
  };
};

const ENDPOINT_OVERRIDE_FIELDS: Array<{ key: OpenStackEndpointOverrideKey; label: string; placeholder: string }> = [
  { key: 'identity', label: 'Identity (Keystone)', placeholder: 'https://keystone.internal:5000/v3' },
  { key: 'compute', label: 'Compute (Nova)', placeholder: 'https://nova.internal:8774/v2.1' },
  { key: 'network', label: 'Network (Neutron)', placeholder: 'https://neutron.internal:9696' },
  { key: 'image', label: 'Image (Glance)', placeholder: 'https://glance.internal:9292' },
  { key: 'volumev3', label: 'Volume v3 (Cinder)', placeholder: 'https://cinder.internal:8776/v3' },
  { key: 'objectStore', label: 'Object Store (Swift)', placeholder: 'https://swift.internal:8080/v1' },
];

const OPENSTACK_UUID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i;

function isOpenStackUuid(value: string) {
  return OPENSTACK_UUID_RE.test(value.trim());
}

function toSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function createEmptyOpenStackForm(context?: CloudAccountContext | null, displayName = ''): OpenStackFormState {
  const cfg = context?.providerConfig;
  const overrides = cfg?.endpointOverrides ?? {};
  const poolCfg = cfg?.containerHostPool;
  const regCfg = cfg?.containerRegistry;
  return {
    displayName: displayName || context?.displayName || '',
    authUrl: cfg?.authUrl ?? '',
    authType: cfg?.authType ?? 'application_credential',
    accessKeyId: '',
    accessKeySecret: '',
    projectId: cfg?.projectId ?? '',
    projectName: cfg?.projectName ?? '',
    userDomainName: cfg?.userDomainName ?? 'Default',
    projectDomainName: cfg?.projectDomainName ?? 'Default',
    regionId: context?.regionId ?? '',
    zoneId: context?.zoneId ?? '',
    externalNetworkId: cfg?.externalNetworkId ?? '',
    externalNetworkName: cfg?.externalNetworkName ?? '',
    endpointInterface: cfg?.endpointInterface ?? 'public',
    powerStopMode: cfg?.powerStopMode ?? 'os-stop',
    targetAccessMode: cfg?.targetAccessMode === 'platform_port_mapping' ? 'platform_port_mapping' : 'direct_fip',
    platformIngressHost: cfg?.platformIngressHost ?? '',
    bootFromVolume: Boolean(cfg?.bootFromVolume),
    insecure: Boolean(cfg?.insecure),
    caCert: cfg?.caCert ?? '',
    novncPublicBaseUrl: cfg?.novncPublicBaseUrl ?? '',
    novncUpstreamUrl: cfg?.novncUpstreamUrl ?? '',
    swiftPublicBaseUrl: cfg?.swiftPublicBaseUrl ?? '',
    swiftForceStreamProxy: cfg?.swiftBrowserDirect === false,
    dnsNameservers: (cfg?.dnsNameservers ?? []).join(', '),
    endpointOverrides: {
      identity: overrides.identity ?? '',
      compute: overrides.compute ?? '',
      network: overrides.network ?? '',
      image: overrides.image ?? '',
      volumev3: overrides.volumev3 ?? '',
      objectStore: overrides.objectStore ?? '',
    },
    containerHostPool: {
      managementNetworkId: poolCfg?.managementNetworkId ?? '',
      managementSubnetId: poolCfg?.managementSubnetId ?? '',
      managementSecurityGroupId: poolCfg?.managementSecurityGroupId ?? '',
      goldenImageId: poolCfg?.goldenImageId ?? '',
      registryPullHost: poolCfg?.registryPullHost ?? '',
      bootstrapEndpointUrl: poolCfg?.bootstrapEndpointUrl ?? '',
      platformSourceCidrs: (poolCfg?.platformSourceCidrs ?? []).join(', '),
      externalPlatformMode: Boolean(poolCfg?.externalPlatformMode),
      externalPlatformModeExplicit: poolCfg?.externalPlatformMode !== undefined,
    },
    containerRegistry: {
      type: regCfg?.type === 'oci_registry' ? 'oci_registry' : 'harbor',
      url: regCfg?.url ?? '',
      pullHost: regCfg?.pullHost ?? '',
      project: regCfg?.project ?? (regCfg?.url && regCfg?.type !== 'oci_registry' ? 'cyber-range' : ''),
      username: regCfg?.username ?? '',
      password: '',
      hasPassword: Boolean(regCfg?.hasPassword),
      caCertPem: regCfg?.caCertPem ?? '',
      insecureSkipVerify: Boolean(regCfg?.insecureSkipVerify),
    },
  };
}

export function buildOpenStackContainerRegistryPayload(
  reg: OpenStackFormState['containerRegistry'],
): OpenStackContainerRegistryConfig | undefined {
  const url = reg.url.trim();
  if (!url) return undefined;
  return {
    type: reg.type,
    url,
    ...(reg.pullHost.trim() ? { pullHost: reg.pullHost.trim() } : {}),
    ...(reg.project.trim() ? { project: reg.project.trim() } : {}),
    ...(reg.username.trim() ? { username: reg.username.trim() } : {}),
    ...(reg.password ? { password: reg.password } : {}),
    ...(reg.caCertPem.trim() ? { caCertPem: reg.caCertPem.trim() } : {}),
    insecureSkipVerify: reg.insecureSkipVerify,
  };
}

export function buildOpenStackProviderConfig(state: OpenStackFormState): OpenStackProviderConfig {
  const endpointOverrides: Partial<Record<OpenStackEndpointOverrideKey, string>> = {};
  for (const { key } of ENDPOINT_OVERRIDE_FIELDS) {
    const value = state.endpointOverrides[key]?.trim();
    if (value) endpointOverrides[key] = value;
  }
  const dnsNameservers = state.dnsNameservers
    .split(/[\n,，\s]+/)
    .map(item => item.trim())
    .filter(Boolean);
  const platformSourceCidrs = state.containerHostPool.platformSourceCidrs
    .split(/[\n,，\s]+/)
    .map(item => item.trim())
    .filter(Boolean);
  const containerHostPool: OpenStackContainerHostPoolConfig = {
    ...(state.containerHostPool.managementNetworkId.trim()
      ? { managementNetworkId: state.containerHostPool.managementNetworkId.trim() }
      : {}),
    ...(state.containerHostPool.managementSubnetId.trim()
      ? { managementSubnetId: state.containerHostPool.managementSubnetId.trim() }
      : {}),
    ...(state.containerHostPool.managementSecurityGroupId.trim()
      ? { managementSecurityGroupId: state.containerHostPool.managementSecurityGroupId.trim() }
      : {}),
    ...(state.containerHostPool.goldenImageId.trim()
      ? { goldenImageId: state.containerHostPool.goldenImageId.trim() }
      : {}),
    ...(state.containerHostPool.registryPullHost.trim()
      ? { registryPullHost: state.containerHostPool.registryPullHost.trim() }
      : {}),
    ...(state.containerHostPool.bootstrapEndpointUrl.trim()
      ? { bootstrapEndpointUrl: state.containerHostPool.bootstrapEndpointUrl.trim() }
      : {}),
    ...(platformSourceCidrs.length > 0 ? { platformSourceCidrs } : {}),
    ...(state.containerHostPool.externalPlatformMode || state.containerHostPool.externalPlatformModeExplicit
      ? { externalPlatformMode: state.containerHostPool.externalPlatformMode }
      : {}),
  };
  const containerRegistry = buildOpenStackContainerRegistryPayload(state.containerRegistry);
  return {
    authUrl: state.authUrl.trim(),
    authType: state.authType,
    ...(state.projectId.trim() ? { projectId: state.projectId.trim() } : {}),
    ...(state.projectName.trim() ? { projectName: state.projectName.trim() } : {}),
    ...(state.userDomainName.trim() ? { userDomainName: state.userDomainName.trim() } : {}),
    ...(state.projectDomainName.trim() ? { projectDomainName: state.projectDomainName.trim() } : {}),
    ...(state.externalNetworkId.trim() ? { externalNetworkId: state.externalNetworkId.trim() } : {}),
    ...(state.externalNetworkName.trim() ? { externalNetworkName: state.externalNetworkName.trim() } : {}),
    endpointInterface: state.endpointInterface,
    powerStopMode: state.powerStopMode,
    targetAccessMode: state.targetAccessMode,
    ...(state.targetAccessMode === 'platform_port_mapping' && state.platformIngressHost.trim()
      ? { platformIngressHost: state.platformIngressHost.trim() }
      : {}),
    bootFromVolume: state.bootFromVolume,
    insecure: state.insecure,
    ...(state.caCert.trim() ? { caCert: state.caCert.trim() } : {}),
    ...(state.novncPublicBaseUrl.trim() ? { novncPublicBaseUrl: state.novncPublicBaseUrl.trim() } : {}),
    ...(state.novncUpstreamUrl.trim() ? { novncUpstreamUrl: state.novncUpstreamUrl.trim() } : {}),
    ...(state.swiftPublicBaseUrl.trim() ? { swiftPublicBaseUrl: state.swiftPublicBaseUrl.trim() } : {}),
    ...(state.swiftForceStreamProxy ? { swiftBrowserDirect: false } : {}),
    ...(Object.keys(containerHostPool).length > 0 ? { containerHostPool } : {}),
    ...(containerRegistry ? { containerRegistry } : {}),
    ...(dnsNameservers.length > 0 ? { dnsNameservers } : {}),
    ...(Object.keys(endpointOverrides).length > 0 ? { endpointOverrides } : {}),
  };
}

export function buildOpenStackSaveInput(state: OpenStackFormState, cloudWorkspaceId?: string): SaveCloudAccountInput {
  return {
    provider: 'openstack',
    ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
    ...(state.displayName.trim() ? { displayName: state.displayName.trim() } : {}),
    accessKeyId: state.accessKeyId.trim(),
    accessKeySecret: state.accessKeySecret,
    ...(state.regionId.trim() ? { regionId: state.regionId.trim() } : {}),
    ...(state.zoneId.trim() ? { zoneId: state.zoneId.trim() } : {}),
    providerConfig: buildOpenStackProviderConfig(state),
  };
}

export function OpenStackAccountFormFields({
  apiBaseUrl,
  token,
  state,
  onChange,
  disabled,
  cloudWorkspaceId,
  firstInputRef,
}: {
  apiBaseUrl: string;
  token: string;
  state: OpenStackFormState;
  onChange: (next: OpenStackFormState) => void;
  disabled: boolean;
  cloudWorkspaceId?: string;
  firstInputRef?: RefObject<HTMLInputElement | null>;
}) {
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<OpenStackConnectionTestResult | null>(null);
  const [discovery, setDiscovery] = useState<OpenStackDiscoveryPayload | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showRegistryCa, setShowRegistryCa] = useState(
    () => Boolean(state.containerRegistry.caCertPem.trim() || state.containerRegistry.insecureSkipVerify),
  );
  const [testingRegistry, setTestingRegistry] = useState(false);
  const [registryTestError, setRegistryTestError] = useState<string | null>(null);
  const [registryTestResult, setRegistryTestResult] = useState<OpenStackRegistryTestResult | null>(null);

  const isAppCred = state.authType === 'application_credential';
  const canTest = Boolean(state.authUrl.trim() && state.accessKeyId.trim() && state.accessKeySecret.trim());
  const registrySafeUrl = toSafeHttpUrl(state.containerRegistry.url);
  const canTestRegistry = Boolean(state.containerRegistry.url.trim());

  async function handleTestRegistry() {
    const payload = buildOpenStackContainerRegistryPayload(state.containerRegistry);
    if (!payload || testingRegistry || disabled) return;
    setTestingRegistry(true);
    setRegistryTestError(null);
    setRegistryTestResult(null);
    try {
      const result = await testOpenStackRegistryConnection(apiBaseUrl, token, {
        containerRegistry: payload,
        ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
      });
      setRegistryTestResult(result);
    } catch (failure) {
      setRegistryTestError(failure instanceof Error ? failure.message : '容器镜像仓库连通性测试失败。');
    } finally {
      setTestingRegistry(false);
    }
  }

  async function handleTestAndDiscover() {
    if (!canTest || testing || disabled) return;
    setTesting(true);
    setTestError(null);
    const providerConfig = buildOpenStackProviderConfig(state);
    try {
      const result = await testOpenStackConnection(apiBaseUrl, token, {
        accessKeyId: state.accessKeyId.trim(),
        accessKeySecret: state.accessKeySecret,
        regionId: state.regionId.trim() || undefined,
        providerConfig,
      });
      setTestResult(result);
      let nextState: OpenStackFormState = {
        ...state,
        projectId: state.projectId.trim() || result.projectId || '',
        projectName: state.projectName.trim() || result.projectName || '',
        regionId: state.regionId.trim() || result.regions[0] || '',
      };
      try {
        const discovered = await discoverOpenStackResources(apiBaseUrl, token, {
          accessKeyId: state.accessKeyId.trim(),
          accessKeySecret: state.accessKeySecret,
          regionId: nextState.regionId || undefined,
          providerConfig,
        });
        setDiscovery(discovered);
        const firstZone = discovered.availabilityZones.find(z => z.available)?.zoneName ?? discovered.availabilityZones[0]?.zoneName ?? '';
        const firstExtNet = discovered.externalNetworks[0];
        const hasExternalNet = Boolean(nextState.externalNetworkId.trim() || nextState.externalNetworkName.trim());
        nextState = {
          ...nextState,
          regionId: nextState.regionId || discovered.selectedRegionId || discovered.regions[0]?.id || '',
          zoneId: nextState.zoneId || firstZone,
          externalNetworkId: hasExternalNet ? nextState.externalNetworkId : (firstExtNet?.id || ''),
          externalNetworkName: hasExternalNet ? nextState.externalNetworkName : (firstExtNet?.name || ''),
        };
      } catch {
        // Discovery is best-effort after successful Keystone auth.
      }
      onChange(nextState);
    } catch (failure) {
      setTestResult(null);
      setTestError(failure instanceof Error ? failure.message : 'OpenStack 连通性测试失败。');
    } finally {
      setTesting(false);
    }
  }

  const clockSkewWarning = testResult?.clockSkewWarning || discovery?.clockSkewWarning;
  const regions = discovery?.regions ?? (testResult?.regions ?? []).map(id => ({ id }));
  const availabilityZones = discovery?.availabilityZones ?? [];
  const externalNetworks = discovery?.externalNetworks ?? [];

  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5 sm:col-span-2">
          <Label htmlFor="openstack-auth-url">Keystone v3 认证地址（Auth URL）</Label>
          <Input
            ref={firstInputRef}
            id="openstack-auth-url"
            name="authUrl"
            required
            disabled={disabled || testing}
            placeholder="https://keystone.example.com:5000/v3"
            value={state.authUrl}
            onChange={e => onChange({ ...state, authUrl: e.target.value })}
          />
        </div>

        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="openstack-auth-type">认证方式</Label>
          <AdminSelectField
            id="openstack-auth-type"
            ariaLabel="认证方式"
            disabled={disabled || testing}
            value={state.authType}
            options={[
              { label: '应用凭据', value: 'application_credential' },
              { label: '用户名密码', value: 'password' },
            ]}
            onValueChange={value =>
              onChange({
                ...state,
                authType: value === 'password' ? 'password' : 'application_credential',
                accessKeyId: '',
                accessKeySecret: '',
              })
            }
          />
        </div>

        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="openstack-display-name">账号显示名称（可选）</Label>
          <Input
            id="openstack-display-name"
            name="displayName"
            disabled={disabled || testing}
            placeholder="例如：实验室 OpenStack 集群"
            value={state.displayName}
            onChange={e => onChange({ ...state, displayName: e.target.value })}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="openstack-access-id">{isAppCred ? '应用凭据 ID' : '用户名'}</Label>
          <Input
            id="openstack-access-id"
            name="accessKeyId"
            autoComplete="off"
            required
            disabled={disabled || testing}
            value={state.accessKeyId}
            onChange={e => onChange({ ...state, accessKeyId: e.target.value })}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="openstack-access-secret">{isAppCred ? '应用凭据密钥' : '密码'}</Label>
          <Input
            id="openstack-access-secret"
            name="accessKeySecret"
            type="password"
            autoComplete="new-password"
            required
            disabled={disabled || testing}
            value={state.accessKeySecret}
            onChange={e => onChange({ ...state, accessKeySecret: e.target.value })}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="openstack-project-id">Project ID</Label>
          <Input
            id="openstack-project-id"
            name="projectId"
            disabled={disabled || testing}
            placeholder={isAppCred ? '留空自动从凭据解析' : 'Project ID（与名称二选一）'}
            value={state.projectId}
            onChange={e => onChange({ ...state, projectId: e.target.value })}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="openstack-project-name">Project Name</Label>
          <Input
            id="openstack-project-name"
            name="projectName"
            disabled={disabled || testing}
            placeholder="例如：cyber-range"
            value={state.projectName}
            onChange={e => onChange({ ...state, projectName: e.target.value })}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="openstack-user-domain">User Domain</Label>
          <Input
            id="openstack-user-domain"
            name="userDomainName"
            disabled={disabled || testing}
            placeholder="Default"
            value={state.userDomainName}
            onChange={e => onChange({ ...state, userDomainName: e.target.value })}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="openstack-project-domain">Project Domain</Label>
          <Input
            id="openstack-project-domain"
            name="projectDomainName"
            disabled={disabled || testing}
            placeholder="Default"
            value={state.projectDomainName}
            onChange={e => onChange({ ...state, projectDomainName: e.target.value })}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canTest || disabled || testing}
          onClick={() => void handleTestAndDiscover()}
        >
          <PlugZap aria-hidden="true" className="size-3.5" />
          {testing ? '正在测试连通性…' : '测试连通性并加载资源'}
        </Button>
        {testResult ? (
          <span className="text-xs text-emerald-700" role="status">
            连通成功 · 项目 {testResult.projectName || testResult.projectId} · {testResult.regions.length} 个区域 · {testResult.services.length} 项服务
          </span>
        ) : null}
      </div>

      {testError ? <AdminNotice tone="error">{testError}</AdminNotice> : null}
      {clockSkewWarning ? (
        <AdminNotice tone="warning" role="alert">
          时钟偏差警告：{clockSkewWarning}
        </AdminNotice>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="openstack-region">Region</Label>
          {regions.length > 0 ? (
            <AdminSelectField
              id="openstack-region"
              ariaLabel="Region"
              disabled={disabled || testing}
              emptyOptionLabel="请选择区域"
              value={state.regionId}
              options={regions.map(item => ({ label: item.id, value: item.id }))}
              onValueChange={value => {
                if (value !== state.regionId) {
                  setDiscovery(prev => (prev ? { ...prev, selectedRegionId: value, availabilityZones: [], externalNetworks: [] } : null));
                  onChange({ ...state, regionId: value, zoneId: '', externalNetworkId: '', externalNetworkName: '' });
                  return;
                }
                onChange({ ...state, regionId: value });
              }}
            />
          ) : (
            <Input
              id="openstack-region"
              name="regionId"
              disabled={disabled || testing}
              placeholder="例如：RegionOne"
              value={state.regionId}
              onChange={e => {
                const value = e.target.value;
                if (discovery && value.trim() !== state.regionId.trim()) {
                  setDiscovery(prev => (prev ? { ...prev, selectedRegionId: value, availabilityZones: [], externalNetworks: [] } : null));
                  onChange({ ...state, regionId: value, zoneId: '', externalNetworkId: '', externalNetworkName: '' });
                  return;
                }
                onChange({ ...state, regionId: value });
              }}
            />
          )}
        </div>

        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="openstack-az">Availability Zone</Label>
          {availabilityZones.length > 0 ? (
            <AdminSelectField
              id="openstack-az"
              ariaLabel="Availability Zone"
              disabled={disabled || testing}
              emptyOptionLabel="请选择可用区"
              value={state.zoneId}
              options={availabilityZones.map(az => ({
                label: `${az.zoneName}${az.available ? '' : '（不可用）'}`,
                value: az.zoneName,
              }))}
              onValueChange={value => onChange({ ...state, zoneId: value })}
            />
          ) : (
            <Input
              id="openstack-az"
              name="zoneId"
              disabled={disabled || testing}
              placeholder="例如：nova"
              value={state.zoneId}
              onChange={e => onChange({ ...state, zoneId: e.target.value })}
            />
          )}
        </div>

        <div className="grid min-w-0 gap-1.5">
          <Label htmlFor="openstack-ext-net">External Network</Label>
          {externalNetworks.length > 0 ? (
            <AdminSelectField
              id="openstack-ext-net"
              ariaLabel="External Network"
              disabled={disabled || testing}
              emptyOptionLabel="请选择外部网络"
              value={state.externalNetworkId}
              options={externalNetworks.map(net => ({
                label: net.name || net.id,
                value: net.id,
              }))}
              onValueChange={value => {
                const found = externalNetworks.find(net => net.id === value);
                onChange({
                  ...state,
                  externalNetworkId: value,
                  externalNetworkName: found?.name ?? '',
                });
              }}
            />
          ) : (
            <Input
              id="openstack-ext-net"
              name="externalNetworkName"
              disabled={disabled || testing}
              placeholder="外部网络名称或 UUID"
              value={state.externalNetworkId || state.externalNetworkName}
              onChange={e => {
                const raw = e.target.value;
                if (isOpenStackUuid(raw)) {
                  onChange({ ...state, externalNetworkId: raw.trim(), externalNetworkName: '' });
                } else {
                  onChange({ ...state, externalNetworkName: raw, externalNetworkId: '' });
                }
              }}
            />
          )}
        </div>
      </div>

      <div className="rounded-[var(--radius)] border border-border/80 bg-muted/20 p-3">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">容器镜像仓库（Harbor / OCI）</span>
          {registrySafeUrl && state.containerRegistry.type === 'harbor' ? (
            <Button asChild size="sm" variant="outline" className="h-7 px-2 text-xs">
              <a href={registrySafeUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink aria-hidden="true" className="size-3" />
                打开 Harbor
              </a>
            </Button>
          ) : null}
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="grid min-w-0 gap-1">
            <Label htmlFor="openstack-registry-type" className="text-xs">仓库类型</Label>
            <AdminSelectField
              id="openstack-registry-type"
              ariaLabel="仓库类型"
              disabled={disabled || testing || testingRegistry}
              value={state.containerRegistry.type}
              options={[
                { label: 'Harbor', value: 'harbor' },
                { label: '通用 OCI Registry', value: 'oci_registry' },
              ]}
              onValueChange={value => {
                const nextType: OpenStackContainerRegistryType = value === 'oci_registry' ? 'oci_registry' : 'harbor';
                setRegistryTestResult(null);
                setRegistryTestError(null);
                onChange({
                  ...state,
                  containerRegistry: {
                    ...state.containerRegistry,
                    type: nextType,
                    project:
                      nextType === 'harbor' && !state.containerRegistry.project.trim()
                        ? 'cyber-range'
                        : state.containerRegistry.project,
                  },
                });
              }}
            />
          </div>

          <div className="grid min-w-0 gap-1">
            <Label htmlFor="openstack-registry-url" className="text-xs">仓库地址</Label>
            <Input
              id="openstack-registry-url"
              name="containerRegistry.url"
              disabled={disabled || testing || testingRegistry}
              placeholder="https://harbor.example.internal"
              value={state.containerRegistry.url}
              onChange={e => {
                setRegistryTestResult(null);
                setRegistryTestError(null);
                onChange({
                  ...state,
                  containerRegistry: { ...state.containerRegistry, url: e.target.value },
                });
              }}
            />
          </div>

          <div className="grid min-w-0 gap-1">
            <Label htmlFor="openstack-registry-pull-host" className="text-xs">宿主机拉取地址</Label>
            <Input
              id="openstack-registry-pull-host"
              name="containerRegistry.pullHost"
              disabled={disabled || testing || testingRegistry}
              placeholder="可选，默认同仓库地址"
              value={state.containerRegistry.pullHost}
              onChange={e => {
                setRegistryTestResult(null);
                onChange({
                  ...state,
                  containerRegistry: { ...state.containerRegistry, pullHost: e.target.value },
                });
              }}
            />
          </div>

          <div className="grid min-w-0 gap-1">
            <Label htmlFor="openstack-registry-project" className="text-xs">默认项目名</Label>
            <Input
              id="openstack-registry-project"
              name="containerRegistry.project"
              disabled={disabled || testing || testingRegistry}
              placeholder="如 cyber-range"
              value={state.containerRegistry.project}
              onChange={e => {
                setRegistryTestResult(null);
                onChange({
                  ...state,
                  containerRegistry: { ...state.containerRegistry, project: e.target.value },
                });
              }}
            />
          </div>

          <div className="grid min-w-0 gap-1">
            <Label htmlFor="openstack-registry-username" className="text-xs">用户名</Label>
            <Input
              id="openstack-registry-username"
              name="containerRegistry.username"
              autoComplete="off"
              disabled={disabled || testing || testingRegistry}
              placeholder="如 robot$cyber-range 或 admin"
              value={state.containerRegistry.username}
              onChange={e => {
                setRegistryTestResult(null);
                onChange({
                  ...state,
                  containerRegistry: { ...state.containerRegistry, username: e.target.value },
                });
              }}
            />
          </div>

          <div className="grid min-w-0 gap-1">
            <Label htmlFor="openstack-registry-password" className="text-xs">密码</Label>
            <Input
              id="openstack-registry-password"
              name="containerRegistry.password"
              type="password"
              autoComplete="new-password"
              disabled={disabled || testing || testingRegistry}
              placeholder={state.containerRegistry.hasPassword ? '已配置，留空保持不变' : '仓库访问密码 / Robot Token'}
              value={state.containerRegistry.password}
              onChange={e => {
                setRegistryTestResult(null);
                onChange({
                  ...state,
                  containerRegistry: { ...state.containerRegistry, password: e.target.value },
                });
              }}
            />
          </div>
        </div>

        <div className="mt-2.5 border-t border-border/50 pt-2">
          <button
            type="button"
            className="flex w-full items-center justify-between py-0.5 text-left text-xs text-muted-foreground hover:text-foreground"
            aria-expanded={showRegistryCa}
            onClick={() => setShowRegistryCa(prev => !prev)}
          >
            <span>CA 证书与 TLS 选项（可选）</span>
            <ChevronDown aria-hidden="true" className={`size-3.5 transition-transform ${showRegistryCa ? 'rotate-180' : ''}`} />
          </button>

          {showRegistryCa ? (
            <div className="mt-2 grid gap-2">
              <div className="grid gap-1">
                <Label htmlFor="openstack-registry-ca-cert" className="text-xs">仓库 CA 证书 PEM（可选）</Label>
                <textarea
                  id="openstack-registry-ca-cert"
                  rows={2}
                  disabled={disabled || testing || testingRegistry}
                  placeholder="-----BEGIN CERTIFICATE-----"
                  className="w-full rounded-[var(--radius)] border border-input bg-card px-2.5 py-1.5 font-mono text-xs text-foreground"
                  value={state.containerRegistry.caCertPem}
                  onChange={e =>
                    onChange({
                      ...state,
                      containerRegistry: { ...state.containerRegistry, caCertPem: e.target.value },
                    })
                  }
                />
              </div>
              <label className="flex items-center gap-2 text-xs">
                <input
                  id="openstack-registry-insecure"
                  type="checkbox"
                  checked={state.containerRegistry.insecureSkipVerify}
                  disabled={disabled || testing || testingRegistry}
                  onChange={e =>
                    onChange({
                      ...state,
                      containerRegistry: { ...state.containerRegistry, insecureSkipVerify: e.target.checked },
                    })
                  }
                />
                <span>跳过仓库 TLS 证书校验（仅测试环境）</span>
              </label>
            </div>
          ) : null}
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!canTestRegistry || disabled || testing || testingRegistry}
            onClick={() => void handleTestRegistry()}
          >
            <PlugZap aria-hidden="true" className="size-3.5" />
            {testingRegistry ? '正在测试仓库连接…' : '测试仓库连接'}
          </Button>
          {registryTestResult ? (
            <span className="text-xs text-emerald-700" role="status">
              {registryTestResult.message}
            </span>
          ) : null}
        </div>
        {registryTestError ? <AdminNotice tone="error" className="mt-2">{registryTestError}</AdminNotice> : null}
      </div>

      <div className="rounded-[var(--radius)] border border-border/80 bg-muted/20">
        <button
          type="button"
          className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-medium text-foreground"
          aria-expanded={showAdvanced}
          onClick={() => setShowAdvanced(prev => !prev)}
        >
          <span>高级配置</span>
          <ChevronDown aria-hidden="true" className={`size-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} />
        </button>

        {showAdvanced ? (
          <div className="grid gap-3 border-t border-border/60 p-3 sm:grid-cols-2">
            <div className={`grid gap-1.5 ${state.targetAccessMode === 'platform_port_mapping' ? '' : 'sm:col-span-2'}`}>
              <Label htmlFor="openstack-target-access-mode">靶机外部访问模式</Label>
              <AdminSelectField
                id="openstack-target-access-mode"
                ariaLabel="靶机外部访问模式"
                disabled={disabled || testing}
                value={state.targetAccessMode}
                options={[
                  { label: '直连浮动 IP', value: 'direct_fip' },
                  { label: '平台统一端口映射', value: 'platform_port_mapping' },
                ]}
                onValueChange={value =>
                  onChange({
                    ...state,
                    targetAccessMode: value === 'platform_port_mapping' ? 'platform_port_mapping' : 'direct_fip',
                  })
                }
              />
            </div>

            {state.targetAccessMode === 'platform_port_mapping' ? (
              <div className="grid gap-1.5">
                <Label htmlFor="openstack-platform-ingress-host">平台对外访问主机（IP / 域名）</Label>
                <Input
                  id="openstack-platform-ingress-host"
                  name="platformIngressHost"
                  disabled={disabled || testing}
                  placeholder="留空默认使用平台主地址"
                  value={state.platformIngressHost}
                  onChange={e => onChange({ ...state, platformIngressHost: e.target.value })}
                />
              </div>
            ) : null}

            <div className="grid gap-1.5">
              <Label htmlFor="openstack-endpoint-interface">接口类型（Endpoint Interface）</Label>
              <AdminSelectField
                id="openstack-endpoint-interface"
                ariaLabel="接口类型"
                disabled={disabled || testing}
                value={state.endpointInterface}
                options={[
                  { label: 'public', value: 'public' },
                  { label: 'internal', value: 'internal' },
                ]}
                onValueChange={value =>
                  onChange({ ...state, endpointInterface: value === 'internal' ? 'internal' : 'public' })
                }
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="openstack-power-stop-mode">停机模式（Power Stop Mode）</Label>
              <AdminSelectField
                id="openstack-power-stop-mode"
                ariaLabel="停机模式"
                disabled={disabled || testing}
                value={state.powerStopMode}
                options={[
                  { label: 'os-stop（保留槽位，快速开机）', value: 'os-stop' },
                  { label: 'shelve（搁置，释放宿主机资源）', value: 'shelve' },
                ]}
                onValueChange={value =>
                  onChange({ ...state, powerStopMode: value === 'shelve' ? 'shelve' : 'os-stop' })
                }
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="openstack-novnc-base">noVNC 公网基地址（可选）</Label>
              <Input
                id="openstack-novnc-base"
                name="novncPublicBaseUrl"
                disabled={disabled || testing}
                placeholder="https://novnc.example.com:6080"
                value={state.novncPublicBaseUrl}
                onChange={e => onChange({ ...state, novncPublicBaseUrl: e.target.value })}
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="openstack-novnc-upstream">noVNC 代理上游地址（可选）</Label>
              <Input
                id="openstack-novnc-upstream"
                name="novncUpstreamUrl"
                disabled={disabled || testing}
                placeholder="https://10.211.55.50:6080"
                value={state.novncUpstreamUrl}
                onChange={e => onChange({ ...state, novncUpstreamUrl: e.target.value })}
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="openstack-swift-public-base">Swift 公网基地址覆盖（可选）</Label>
              <Input
                id="openstack-swift-public-base"
                name="swiftPublicBaseUrl"
                disabled={disabled || testing}
                placeholder="https://swift.example.com:8080"
                value={state.swiftPublicBaseUrl}
                onChange={e => onChange({ ...state, swiftPublicBaseUrl: e.target.value })}
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="openstack-dns-servers">默认 DNS 服务器（逗号分隔）</Label>
              <Input
                id="openstack-dns-servers"
                name="dnsNameservers"
                disabled={disabled || testing}
                placeholder="223.5.5.5, 114.114.114.114"
                value={state.dnsNameservers}
                onChange={e => onChange({ ...state, dnsNameservers: e.target.value })}
              />
            </div>

            <div className="flex flex-wrap items-center gap-4 sm:col-span-2">
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={state.bootFromVolume}
                  disabled={disabled || testing}
                  onChange={e => onChange({ ...state, bootFromVolume: e.target.checked })}
                />
                <span>从 Cinder 云盘启动（bootFromVolume）</span>
              </label>
              <label className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={state.insecure}
                  disabled={disabled || testing}
                  onChange={e => onChange({ ...state, insecure: e.target.checked })}
                />
                <span>跳过自签名证书校验（insecure）</span>
              </label>
              <label className="flex items-center gap-2 text-xs">
                <input
                  id="openstack-swift-force-stream"
                  type="checkbox"
                  checked={state.swiftForceStreamProxy}
                  disabled={disabled || testing}
                  onChange={e => onChange({ ...state, swiftForceStreamProxy: e.target.checked })}
                />
                <span>Swift 走平台流式代理</span>
              </label>
            </div>

            <div className="grid gap-1.5 sm:col-span-2">
              <Label htmlFor="openstack-ca-cert">自定义 CA 证书 PEM（可选）</Label>
              <textarea
                id="openstack-ca-cert"
                rows={2}
                disabled={disabled || testing}
                placeholder="-----BEGIN CERTIFICATE-----"
                className="w-full rounded-[var(--radius)] border border-input bg-card px-2.5 py-1.5 font-mono text-xs text-foreground"
                value={state.caCert}
                onChange={e => onChange({ ...state, caCert: e.target.value })}
              />
            </div>

            <div className="grid gap-2 border-t border-border/60 pt-3 sm:col-span-2">
              <span className="text-xs font-medium text-muted-foreground">容器宿主机与远程对接（可选）</span>
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="grid gap-1">
                  <Label htmlFor="openstack-pool-mgmt-net" className="text-xs">管理网 ID</Label>
                  <Input
                    id="openstack-pool-mgmt-net"
                    name="containerHostPool.managementNetworkId"
                    disabled={disabled || testing}
                    placeholder="留空自动探测 cr-chost-mgmt-net"
                    value={state.containerHostPool.managementNetworkId}
                    onChange={e =>
                      onChange({
                        ...state,
                        containerHostPool: { ...state.containerHostPool, managementNetworkId: e.target.value },
                      })
                    }
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="openstack-pool-mgmt-subnet" className="text-xs">管理子网 ID</Label>
                  <Input
                    id="openstack-pool-mgmt-subnet"
                    name="containerHostPool.managementSubnetId"
                    disabled={disabled || testing}
                    placeholder="留空自动探测 cr-chost-mgmt-subnet"
                    value={state.containerHostPool.managementSubnetId}
                    onChange={e =>
                      onChange({
                        ...state,
                        containerHostPool: { ...state.containerHostPool, managementSubnetId: e.target.value },
                      })
                    }
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="openstack-pool-mgmt-sg" className="text-xs">管理安全组 ID</Label>
                  <Input
                    id="openstack-pool-mgmt-sg"
                    name="containerHostPool.managementSecurityGroupId"
                    disabled={disabled || testing}
                    placeholder="留空自动探测 cr-chost-mgmt-sg"
                    value={state.containerHostPool.managementSecurityGroupId}
                    onChange={e =>
                      onChange({
                        ...state,
                        containerHostPool: { ...state.containerHostPool, managementSecurityGroupId: e.target.value },
                      })
                    }
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="openstack-pool-golden-image" className="text-xs">容器宿主机金镜像 ID</Label>
                  <Input
                    id="openstack-pool-golden-image"
                    name="containerHostPool.goldenImageId"
                    disabled={disabled || testing}
                    placeholder="留空自动探测 container-host 镜像"
                    value={state.containerHostPool.goldenImageId}
                    onChange={e =>
                      onChange({
                        ...state,
                        containerHostPool: { ...state.containerHostPool, goldenImageId: e.target.value },
                      })
                    }
                  />
                </div>
                {!state.containerRegistry.url.trim() ? (
                  <div className="grid gap-1">
                    <Label htmlFor="openstack-pool-registry-host" className="text-xs">Registry 拉取地址</Label>
                    <Input
                      id="openstack-pool-registry-host"
                      name="containerHostPool.registryPullHost"
                      disabled={disabled || testing}
                      placeholder="platform.example.com:8443"
                      value={state.containerHostPool.registryPullHost}
                      onChange={e =>
                        onChange({
                          ...state,
                          containerHostPool: { ...state.containerHostPool, registryPullHost: e.target.value },
                        })
                      }
                    />
                  </div>
                ) : null}
                <div className="grid gap-1">
                  <Label htmlFor="openstack-pool-bootstrap-url" className="text-xs">平台引导回调地址</Label>
                  <Input
                    id="openstack-pool-bootstrap-url"
                    name="containerHostPool.bootstrapEndpointUrl"
                    disabled={disabled || testing}
                    placeholder="https://platform.example.com/api/internal/openstack/container-hosts/bootstrap-tls"
                    value={state.containerHostPool.bootstrapEndpointUrl}
                    onChange={e =>
                      onChange({
                        ...state,
                        containerHostPool: { ...state.containerHostPool, bootstrapEndpointUrl: e.target.value },
                      })
                    }
                  />
                </div>
                <div className="grid gap-1 sm:col-span-2">
                  <Label htmlFor="openstack-pool-source-cidrs" className="text-xs">平台出口源 IP 白名单（逗号分隔 CIDR）</Label>
                  <Input
                    id="openstack-pool-source-cidrs"
                    name="containerHostPool.platformSourceCidrs"
                    disabled={disabled || testing}
                    placeholder="203.0.113.10/32"
                    value={state.containerHostPool.platformSourceCidrs}
                    onChange={e =>
                      onChange({
                        ...state,
                        containerHostPool: { ...state.containerHostPool, platformSourceCidrs: e.target.value },
                      })
                    }
                  />
                </div>
                <label className="flex items-center gap-2 text-xs sm:col-span-2">
                  <input
                    id="openstack-pool-external-mode"
                    type="checkbox"
                    checked={state.containerHostPool.externalPlatformMode}
                    disabled={disabled || testing}
                    onChange={e =>
                      onChange({
                        ...state,
                        containerHostPool: {
                          ...state.containerHostPool,
                          externalPlatformMode: e.target.checked,
                          externalPlatformModeExplicit: true,
                        },
                      })
                    }
                  />
                  <span>外部平台模式（通过浮动 IP 对接宿主机）</span>
                </label>
              </div>
            </div>

            <div className="grid gap-2 border-t border-border/60 pt-3 sm:col-span-2">
              <span className="text-xs font-medium text-muted-foreground">按服务端点覆盖（Endpoint Overrides，可选）</span>
              <div className="grid gap-2 sm:grid-cols-2">
                {ENDPOINT_OVERRIDE_FIELDS.map(field => (
                  <div key={field.key} className="grid gap-1">
                    <Label htmlFor={`openstack-override-${field.key}`} className="text-xs">
                      {field.label}
                    </Label>
                    <Input
                      id={`openstack-override-${field.key}`}
                      disabled={disabled || testing}
                      placeholder={field.placeholder}
                      value={state.endpointOverrides[field.key]}
                      onChange={e =>
                        onChange({
                          ...state,
                          endpointOverrides: {
                            ...state.endpointOverrides,
                            [field.key]: e.target.value,
                          },
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
