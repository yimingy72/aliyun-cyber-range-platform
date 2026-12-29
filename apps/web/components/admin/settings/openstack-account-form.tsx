'use client';

import { useState, type RefObject } from 'react';
import { ChevronDown, ExternalLink, PlugZap } from 'lucide-react';
import { discoverOpenStackResources, testOpenStackConnection, testOpenStackRegistryConnection } from '@/lib/admin-api';
import type {
  CloudAccountContext, OpenStackConnectionTestResult, OpenStackContainerHostPoolConfig, OpenStackContainerRegistryConfig,
  OpenStackContainerRegistryType, OpenStackDiscoveryPayload, OpenStackEndpointOverrideKey, OpenStackProviderConfig,
  OpenStackRegistryTestResult, OpenStackTargetAccessMode, SaveCloudAccountInput,
} from '@/lib/admin-types';
import { getErrorMessage, toSafeHttpUrl } from '@/lib/ui-utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AdminNotice } from '../shared/admin-notice';
import { AdminSelectField } from '../shared/admin-select-field';
import { AdminTextField, LabeledSelectField } from '../shared/form-fields';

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

const ENDPOINT_OVERRIDE_FIELDS: ReadonlyArray<{ key: OpenStackEndpointOverrideKey; label: string; placeholder: string }> = [
  { key: 'identity', label: 'Identity (Keystone)', placeholder: 'https://keystone.internal:5000/v3' },
  { key: 'compute', label: 'Compute (Nova)', placeholder: 'https://nova.internal:8774/v2.1' },
  { key: 'network', label: 'Network (Neutron)', placeholder: 'https://neutron.internal:9696' },
  { key: 'image', label: 'Image (Glance)', placeholder: 'https://glance.internal:9292' },
  { key: 'volumev3', label: 'Volume v3 (Cinder)', placeholder: 'https://cinder.internal:8776/v3' },
  { key: 'objectStore', label: 'Object Store (Swift)', placeholder: 'https://swift.internal:8080/v1' },
];

const ADVANCED_TEXT_FIELDS = [
  { key: 'novncPublicBaseUrl', id: 'openstack-novnc-base', label: 'noVNC 公网基地址（可选）', placeholder: 'https://novnc.example.com:6080' },
  { key: 'novncUpstreamUrl', id: 'openstack-novnc-upstream', label: 'noVNC 代理上游地址（可选）', placeholder: 'https://10.211.55.50:6080' },
  { key: 'swiftPublicBaseUrl', id: 'openstack-swift-public-base', label: 'Swift 公网基地址覆盖（可选）', placeholder: 'https://swift.example.com:8080' },
  { key: 'dnsNameservers', id: 'openstack-dns-servers', label: '默认 DNS 服务器（逗号分隔）', placeholder: '223.5.5.5, 114.114.114.114' },
] as const;

const POOL_TEXT_FIELDS = [
  { key: 'managementNetworkId', id: 'openstack-pool-mgmt-net', label: '管理网 ID', placeholder: '留空自动探测 cr-chost-mgmt-net' },
  { key: 'managementSubnetId', id: 'openstack-pool-mgmt-subnet', label: '管理子网 ID', placeholder: '留空自动探测 cr-chost-mgmt-subnet' },
  { key: 'managementSecurityGroupId', id: 'openstack-pool-mgmt-sg', label: '管理安全组 ID', placeholder: '留空自动探测 cr-chost-mgmt-sg' },
  { key: 'goldenImageId', id: 'openstack-pool-golden-image', label: '容器宿主机金镜像 ID', placeholder: '留空自动探测 container-host 镜像' },
  { key: 'registryPullHost', id: 'openstack-pool-registry-host', label: 'Registry 拉取地址', placeholder: 'platform.example.com:8443', hideWhenRegistryUrl: true },
  { key: 'bootstrapEndpointUrl', id: 'openstack-pool-bootstrap-url', label: '平台引导回调地址', placeholder: 'https://platform.example.com/api/internal/openstack/container-hosts/bootstrap-tls' },
  { key: 'platformSourceCidrs', id: 'openstack-pool-source-cidrs', label: '平台出口源 IP 白名单（逗号分隔 CIDR）', placeholder: '203.0.113.10/32', className: 'sm:col-span-2' },
] as const;

const OPENSTACK_UUID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})$/i;
const isOpenStackUuid = (value: string) => OPENSTACK_UUID_RE.test(value.trim());
const splitList = (raw: string) => raw.split(/[\n,，\s]+/).map((item) => item.trim()).filter(Boolean);

function pickTrimmed<T extends Record<string, unknown>, K extends keyof T>(obj: T, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) out[key] = val.trim();
  }
  return out;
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
      identity: overrides.identity ?? '', compute: overrides.compute ?? '', network: overrides.network ?? '',
      image: overrides.image ?? '', volumev3: overrides.volumev3 ?? '', objectStore: overrides.objectStore ?? '',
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

export function buildOpenStackContainerRegistryPayload(reg: OpenStackFormState['containerRegistry']): OpenStackContainerRegistryConfig | undefined {
  const url = reg.url.trim();
  if (!url) return undefined;
  return {
    type: reg.type,
    url,
    ...pickTrimmed(reg, ['pullHost', 'project', 'username', 'caCertPem']),
    ...(reg.password ? { password: reg.password } : {}),
    insecureSkipVerify: reg.insecureSkipVerify,
  };
}

export function buildOpenStackProviderConfig(state: OpenStackFormState): OpenStackProviderConfig {
  const endpointOverrides = pickTrimmed(state.endpointOverrides, ENDPOINT_OVERRIDE_FIELDS.map((f) => f.key));
  const dnsNameservers = splitList(state.dnsNameservers);
  const platformSourceCidrs = splitList(state.containerHostPool.platformSourceCidrs);
  const containerHostPool: OpenStackContainerHostPoolConfig = {
    ...pickTrimmed(state.containerHostPool, ['managementNetworkId', 'managementSubnetId', 'managementSecurityGroupId', 'goldenImageId', 'registryPullHost', 'bootstrapEndpointUrl']),
    ...(platformSourceCidrs.length > 0 ? { platformSourceCidrs } : {}),
    ...(state.containerHostPool.externalPlatformMode || state.containerHostPool.externalPlatformModeExplicit
      ? { externalPlatformMode: state.containerHostPool.externalPlatformMode }
      : {}),
  };
  const containerRegistry = buildOpenStackContainerRegistryPayload(state.containerRegistry);
  return {
    authUrl: state.authUrl.trim(),
    authType: state.authType,
    ...pickTrimmed(state, ['projectId', 'projectName', 'userDomainName', 'projectDomainName', 'externalNetworkId', 'externalNetworkName', 'caCert', 'novncPublicBaseUrl', 'novncUpstreamUrl', 'swiftPublicBaseUrl']),
    endpointInterface: state.endpointInterface,
    powerStopMode: state.powerStopMode,
    targetAccessMode: state.targetAccessMode,
    ...(state.targetAccessMode === 'platform_port_mapping' && state.platformIngressHost.trim() ? { platformIngressHost: state.platformIngressHost.trim() } : {}),
    bootFromVolume: state.bootFromVolume,
    insecure: state.insecure,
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
    ...pickTrimmed(state, ['displayName', 'regionId', 'zoneId']),
    accessKeyId: state.accessKeyId.trim(),
    accessKeySecret: state.accessKeySecret,
    providerConfig: buildOpenStackProviderConfig(state),
  };
}

function DiscoverableField({
  id, name, label, disabled, placeholder, emptyOptionLabel, options, value, inputValue, onSelect, onInput,
}: {
  id: string; name: string; label: string; disabled: boolean; placeholder: string; emptyOptionLabel: string;
  options: Array<{ label: string; value: string }>; value: string; inputValue?: string;
  onSelect: (value: string) => void; onInput: (value: string) => void;
}) {
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {options.length > 0 ? (
        <AdminSelectField id={id} ariaLabel={label} disabled={disabled} emptyOptionLabel={emptyOptionLabel}
          value={value} options={options} onValueChange={onSelect} />
      ) : (
        <Input id={id} name={name} disabled={disabled} placeholder={placeholder}
          value={inputValue ?? value} onChange={(e) => onInput(e.target.value)} />
      )}
    </div>
  );
}

function PemTextarea({ id, label, value, disabled, compact, className, onChange }: {
  id: string; label: string; value: string; disabled: boolean; compact?: boolean; className?: string; onChange: (value: string) => void;
}) {
  return (
    <div className={`grid ${compact ? 'gap-1' : 'gap-1.5'} ${className ?? ''}`}>
      <Label htmlFor={id} className={compact ? 'text-xs' : undefined}>{label}</Label>
      <textarea id={id} rows={2} disabled={disabled} placeholder="-----BEGIN CERTIFICATE-----"
        className="w-full rounded-[var(--radius)] border border-input bg-card px-2.5 py-1.5 font-mono text-xs text-foreground"
        value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

export function OpenStackAccountFormFields({
  apiBaseUrl, token, state, onChange, disabled, cloudWorkspaceId, firstInputRef,
}: {
  apiBaseUrl: string; token: string; state: OpenStackFormState; onChange: (next: OpenStackFormState) => void;
  disabled: boolean; cloudWorkspaceId?: string; firstInputRef?: RefObject<HTMLInputElement | null>;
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
  const busy = disabled || testing;
  const regBusy = busy || testingRegistry;
  const canTest = Boolean(state.authUrl.trim() && state.accessKeyId.trim() && state.accessKeySecret.trim());
  const registrySafeUrl = toSafeHttpUrl(state.containerRegistry.url);

  const patch = (next: Partial<OpenStackFormState>) => onChange({ ...state, ...next });
  const patchPool = (next: Partial<OpenStackFormState['containerHostPool']>) =>
    onChange({ ...state, containerHostPool: { ...state.containerHostPool, ...next } });
  const patchReg = (next: Partial<OpenStackFormState['containerRegistry']>) => {
    setRegistryTestResult(null);
    setRegistryTestError(null);
    onChange({ ...state, containerRegistry: { ...state.containerRegistry, ...next } });
  };

  async function handleTestRegistry() {
    const payload = buildOpenStackContainerRegistryPayload(state.containerRegistry);
    if (!payload || testingRegistry || disabled) return;
    setTestingRegistry(true); setRegistryTestError(null); setRegistryTestResult(null);
    try {
      setRegistryTestResult(await testOpenStackRegistryConnection(apiBaseUrl, token, {
        containerRegistry: payload, ...(cloudWorkspaceId ? { cloudWorkspaceId } : {}),
      }));
    } catch (failure) {
      setRegistryTestError(getErrorMessage(failure, '容器镜像仓库连通性测试失败。'));
    } finally {
      setTestingRegistry(false);
    }
  }

  async function handleTestAndDiscover() {
    if (!canTest || testing || disabled) return;
    setTesting(true); setTestError(null);
    const providerConfig = buildOpenStackProviderConfig(state);
    try {
      const result = await testOpenStackConnection(apiBaseUrl, token, {
        accessKeyId: state.accessKeyId.trim(), accessKeySecret: state.accessKeySecret,
        regionId: state.regionId.trim() || undefined, providerConfig,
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
          accessKeyId: state.accessKeyId.trim(), accessKeySecret: state.accessKeySecret,
          regionId: nextState.regionId || undefined, providerConfig,
        });
        setDiscovery(discovered);
        const firstZone = discovered.availabilityZones.find((z) => z.available)?.zoneName ?? discovered.availabilityZones[0]?.zoneName ?? '';
        const firstExtNet = discovered.externalNetworks[0];
        const hasExt = Boolean(nextState.externalNetworkId.trim() || nextState.externalNetworkName.trim());
        nextState = {
          ...nextState,
          regionId: nextState.regionId || discovered.selectedRegionId || discovered.regions[0]?.id || '',
          zoneId: nextState.zoneId || firstZone,
          externalNetworkId: hasExt ? nextState.externalNetworkId : (firstExtNet?.id || ''),
          externalNetworkName: hasExt ? nextState.externalNetworkName : (firstExtNet?.name || ''),
        };
      } catch {
        // Discovery is best-effort after successful Keystone auth.
      }
      onChange(nextState);
    } catch (failure) {
      setTestResult(null);
      setTestError(getErrorMessage(failure, 'OpenStack 连通性测试失败。'));
    } finally {
      setTesting(false);
    }
  }

  const clockSkewWarning = testResult?.clockSkewWarning || discovery?.clockSkewWarning;
  const regions = discovery?.regions ?? (testResult?.regions ?? []).map((id) => ({ id }));
  const availabilityZones = discovery?.availabilityZones ?? [];
  const externalNetworks = discovery?.externalNetworks ?? [];

  const handleRegionChange = (value: string, onlyWhenDiscovered = false) => {
    const changed = onlyWhenDiscovered ? Boolean(discovery && value.trim() !== state.regionId.trim()) : value !== state.regionId;
    if (changed) {
      setDiscovery((prev) => (prev ? { ...prev, selectedRegionId: value, availabilityZones: [], externalNetworks: [] } : null));
      patch({ regionId: value, zoneId: '', externalNetworkId: '', externalNetworkName: '' });
    } else {
      patch({ regionId: value });
    }
  };

  const identityFields = [
    { key: 'accessKeyId', id: 'openstack-access-id', label: isAppCred ? '应用凭据 ID' : '用户名', autoComplete: 'off', required: true },
    { key: 'accessKeySecret', id: 'openstack-access-secret', label: isAppCred ? '应用凭据密钥' : '密码', type: 'password', autoComplete: 'new-password', required: true },
    { key: 'projectId', id: 'openstack-project-id', label: 'Project ID', placeholder: isAppCred ? '留空自动从凭据解析' : 'Project ID（与名称二选一）' },
    { key: 'projectName', id: 'openstack-project-name', label: 'Project Name', placeholder: '例如：cyber-range' },
    { key: 'userDomainName', id: 'openstack-user-domain', label: 'User Domain', placeholder: 'Default' },
    { key: 'projectDomainName', id: 'openstack-project-domain', label: 'Project Domain', placeholder: 'Default' },
  ] as const;

  const registryFields = [
    { key: 'url', id: 'openstack-registry-url', label: '仓库地址', placeholder: 'https://harbor.example.internal' },
    { key: 'pullHost', id: 'openstack-registry-pull-host', label: '宿主机拉取地址', placeholder: '可选，默认同仓库地址' },
    { key: 'project', id: 'openstack-registry-project', label: '默认项目名', placeholder: '如 cyber-range' },
    { key: 'username', id: 'openstack-registry-username', label: '用户名', autoComplete: 'off', placeholder: '如 robot$cyber-range 或 admin' },
    {
      key: 'password',
      id: 'openstack-registry-password',
      label: '密码',
      type: 'password',
      autoComplete: 'new-password',
      placeholder: state.containerRegistry.hasPassword ? '已配置，留空保持不变' : '仓库访问密码 / Robot Token',
    },
  ] as const;

  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <AdminTextField id="openstack-auth-url" name="authUrl" label="Keystone v3 认证地址（Auth URL）" inputRef={firstInputRef}
          required disabled={busy} placeholder="https://keystone.example.com:5000/v3" className="sm:col-span-2"
          value={state.authUrl} onChange={(authUrl) => patch({ authUrl })} />
        <LabeledSelectField id="openstack-auth-type" label="认证方式" ariaLabel="认证方式" disabled={busy} value={state.authType}
          options={[{ label: '应用凭据', value: 'application_credential' }, { label: '用户名密码', value: 'password' }]}
          onValueChange={(v) => patch({ authType: v === 'password' ? 'password' : 'application_credential', accessKeyId: '', accessKeySecret: '' })} />
        <AdminTextField id="openstack-display-name" name="displayName" label="账号显示名称（可选）" disabled={busy}
          placeholder="例如：实验室 OpenStack 集群" value={state.displayName} onChange={(displayName) => patch({ displayName })} />
        {identityFields.map(({ key, ...field }) => (
          <AdminTextField key={key} name={key} disabled={busy} value={state[key]} onChange={(val) => patch({ [key]: val })} {...field} />
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={!canTest || busy} onClick={() => void handleTestAndDiscover()}>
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
      {clockSkewWarning ? <AdminNotice tone="warning" role="alert">时钟偏差警告：{clockSkewWarning}</AdminNotice> : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <DiscoverableField id="openstack-region" name="regionId" label="Region" disabled={busy} placeholder="例如：RegionOne"
          emptyOptionLabel="请选择区域" value={state.regionId} options={regions.map((item) => ({ label: item.id, value: item.id }))}
          onSelect={(v) => handleRegionChange(v)} onInput={(v) => handleRegionChange(v, true)} />
        <DiscoverableField id="openstack-az" name="zoneId" label="Availability Zone" disabled={busy} placeholder="例如：nova"
          emptyOptionLabel="请选择可用区" value={state.zoneId}
          options={availabilityZones.map((az) => ({ label: `${az.zoneName}${az.available ? '' : '（不可用）'}`, value: az.zoneName }))}
          onSelect={(zoneId) => patch({ zoneId })} onInput={(zoneId) => patch({ zoneId })} />
        <DiscoverableField id="openstack-ext-net" name="externalNetworkName" label="External Network" disabled={busy}
          placeholder="外部网络名称或 UUID" emptyOptionLabel="请选择外部网络" value={state.externalNetworkId}
          inputValue={state.externalNetworkId || state.externalNetworkName}
          options={externalNetworks.map((net) => ({ label: net.name || net.id, value: net.id }))}
          onSelect={(v) => patch({ externalNetworkId: v, externalNetworkName: externalNetworks.find((n) => n.id === v)?.name ?? '' })}
          onInput={(v) => patch(isOpenStackUuid(v) ? { externalNetworkId: v.trim(), externalNetworkName: '' } : { externalNetworkName: v, externalNetworkId: '' })} />
      </div>

      <div className="rounded-[var(--radius)] border border-border/80 bg-muted/20 p-3">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">容器镜像仓库（Harbor / OCI）</span>
          {registrySafeUrl && state.containerRegistry.type === 'harbor' ? (
            <Button asChild size="sm" variant="outline" className="h-7 px-2 text-xs">
              <a href={registrySafeUrl} target="_blank" rel="noopener noreferrer"><ExternalLink aria-hidden="true" className="size-3" />打开 Harbor</a>
            </Button>
          ) : null}
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <LabeledSelectField compact id="openstack-registry-type" label="仓库类型" ariaLabel="仓库类型" disabled={regBusy} value={state.containerRegistry.type}
            options={[{ label: 'Harbor', value: 'harbor' }, { label: '通用 OCI Registry', value: 'oci_registry' }]}
            onValueChange={(v) => {
              const nextType: OpenStackContainerRegistryType = v === 'oci_registry' ? 'oci_registry' : 'harbor';
              patchReg({ type: nextType, project: nextType === 'harbor' && !state.containerRegistry.project.trim() ? 'cyber-range' : state.containerRegistry.project });
            }} />
          {registryFields.map(({ key, ...field }) => (
            <AdminTextField key={key} compact name={`containerRegistry.${key}`} disabled={regBusy}
              value={state.containerRegistry[key]} onChange={(val) => patchReg({ [key]: val })} {...field} />
          ))}
        </div>

        <div className="mt-2.5 border-t border-border/50 pt-2">
          <button type="button" className="flex w-full items-center justify-between py-0.5 text-left text-xs text-muted-foreground hover:text-foreground"
            aria-expanded={showRegistryCa} onClick={() => setShowRegistryCa((prev) => !prev)}>
            <span>CA 证书与 TLS 选项（可选）</span>
            <ChevronDown aria-hidden="true" className={`size-3.5 transition-transform ${showRegistryCa ? 'rotate-180' : ''}`} />
          </button>
          {showRegistryCa ? (
            <div className="mt-2 grid gap-2">
              <PemTextarea id="openstack-registry-ca-cert" label="仓库 CA 证书 PEM（可选）" compact disabled={regBusy}
                value={state.containerRegistry.caCertPem} onChange={(caCertPem) => patchReg({ caCertPem })} />
              <label className="flex items-center gap-2 text-xs">
                <input id="openstack-registry-insecure" type="checkbox" checked={state.containerRegistry.insecureSkipVerify}
                  disabled={regBusy} onChange={(e) => patchReg({ insecureSkipVerify: e.target.checked })} />
                <span>跳过仓库 TLS 证书校验（仅测试环境）</span>
              </label>
            </div>
          ) : null}
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={!state.containerRegistry.url.trim() || regBusy} onClick={() => void handleTestRegistry()}>
            <PlugZap aria-hidden="true" className="size-3.5" />
            {testingRegistry ? '正在测试仓库连接…' : '测试仓库连接'}
          </Button>
          {registryTestResult ? <span className="text-xs text-emerald-700" role="status">{registryTestResult.message}</span> : null}
        </div>
        {registryTestError ? <AdminNotice tone="error" className="mt-2">{registryTestError}</AdminNotice> : null}
      </div>

      <div className="rounded-[var(--radius)] border border-border/80 bg-muted/20">
        <button type="button" className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-medium text-foreground"
          aria-expanded={showAdvanced} onClick={() => setShowAdvanced((prev) => !prev)}>
          <span>高级配置</span>
          <ChevronDown aria-hidden="true" className={`size-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} />
        </button>

        {showAdvanced ? (
          <div className="grid gap-3 border-t border-border/60 p-3 sm:grid-cols-2">
            <LabeledSelectField id="openstack-target-access-mode" label="靶机外部访问模式" ariaLabel="靶机外部访问模式" disabled={busy}
              className={state.targetAccessMode === 'platform_port_mapping' ? '' : 'sm:col-span-2'} value={state.targetAccessMode}
              options={[{ label: '直连浮动 IP', value: 'direct_fip' }, { label: '平台统一端口映射', value: 'platform_port_mapping' }]}
              onValueChange={(v) => patch({ targetAccessMode: v === 'platform_port_mapping' ? 'platform_port_mapping' : 'direct_fip' })} />
            {state.targetAccessMode === 'platform_port_mapping' ? (
              <AdminTextField id="openstack-platform-ingress-host" name="platformIngressHost" label="平台对外访问主机（IP / 域名）" disabled={busy}
                placeholder="留空默认使用平台主地址" value={state.platformIngressHost} onChange={(platformIngressHost) => patch({ platformIngressHost })} />
            ) : null}
            <LabeledSelectField id="openstack-endpoint-interface" label="接口类型（Endpoint Interface）" ariaLabel="接口类型" disabled={busy} value={state.endpointInterface}
              options={[{ label: 'public', value: 'public' }, { label: 'internal', value: 'internal' }]}
              onValueChange={(v) => patch({ endpointInterface: v === 'internal' ? 'internal' : 'public' })} />
            <LabeledSelectField id="openstack-power-stop-mode" label="停机模式（Power Stop Mode）" ariaLabel="停机模式" disabled={busy} value={state.powerStopMode}
              options={[{ label: 'os-stop（保留槽位，快速开机）', value: 'os-stop' }, { label: 'shelve（搁置，释放宿主机资源）', value: 'shelve' }]}
              onValueChange={(v) => patch({ powerStopMode: v === 'shelve' ? 'shelve' : 'os-stop' })} />
            {ADVANCED_TEXT_FIELDS.map(({ key, ...field }) => (
              <AdminTextField key={key} name={key} disabled={busy} value={state[key]} onChange={(val) => patch({ [key]: val })} {...field} />
            ))}

            <div className="flex flex-wrap items-center gap-4 sm:col-span-2">
              {([
                { key: 'bootFromVolume', label: '从 Cinder 云盘启动（bootFromVolume）' },
                { key: 'insecure', label: '跳过自签名证书校验（insecure）' },
                { key: 'swiftForceStreamProxy', id: 'openstack-swift-force-stream', label: 'Swift 走平台流式代理' },
              ] as const).map((item) => (
                <label key={item.key} className="flex items-center gap-2 text-xs">
                  <input id={'id' in item ? item.id : undefined} type="checkbox" checked={state[item.key]} disabled={busy}
                    onChange={(e) => patch({ [item.key]: e.target.checked })} />
                  <span>{item.label}</span>
                </label>
              ))}
            </div>

            <PemTextarea id="openstack-ca-cert" label="自定义 CA 证书 PEM（可选）" className="sm:col-span-2" disabled={busy}
              value={state.caCert} onChange={(caCert) => patch({ caCert })} />

            <div className="grid gap-2 border-t border-border/60 pt-3 sm:col-span-2">
              <span className="text-xs font-medium text-muted-foreground">容器宿主机与远程对接（可选）</span>
              <div className="grid gap-2 sm:grid-cols-2">
                {POOL_TEXT_FIELDS.map(({ key, ...field }) => {
                  if ('hideWhenRegistryUrl' in field && field.hideWhenRegistryUrl && state.containerRegistry.url.trim()) return null;
                  const { id, label, placeholder } = field;
                  return (
                    <AdminTextField key={key} compact id={id} name={`containerHostPool.${key}`} label={label} placeholder={placeholder}
                      className={'className' in field ? field.className : undefined} disabled={busy}
                      value={state.containerHostPool[key]} onChange={(val) => patchPool({ [key]: val })} />
                  );
                })}
                <label className="flex items-center gap-2 text-xs sm:col-span-2">
                  <input id="openstack-pool-external-mode" type="checkbox" checked={state.containerHostPool.externalPlatformMode} disabled={busy}
                    onChange={(e) => patchPool({ externalPlatformMode: e.target.checked, externalPlatformModeExplicit: true })} />
                  <span>外部平台模式（通过浮动 IP 对接宿主机）</span>
                </label>
              </div>
            </div>

            <div className="grid gap-2 border-t border-border/60 pt-3 sm:col-span-2">
              <span className="text-xs font-medium text-muted-foreground">按服务端点覆盖（Endpoint Overrides，可选）</span>
              <div className="grid gap-2 sm:grid-cols-2">
                {ENDPOINT_OVERRIDE_FIELDS.map((field) => (
                  <AdminTextField key={field.key} compact id={`openstack-override-${field.key}`} label={field.label} disabled={busy}
                    placeholder={field.placeholder} value={state.endpointOverrides[field.key]}
                    onChange={(val) => patch({ endpointOverrides: { ...state.endpointOverrides, [field.key]: val } })} />
                ))}
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
