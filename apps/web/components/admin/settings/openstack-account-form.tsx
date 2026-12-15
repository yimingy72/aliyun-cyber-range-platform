'use client';

import { useState, type RefObject } from 'react';
import { ChevronDown, PlugZap } from 'lucide-react';
import { discoverOpenStackResources, testOpenStackConnection } from '@/lib/admin-api';
import type {
  CloudAccountContext,
  OpenStackConnectionTestResult,
  OpenStackContainerHostPoolConfig,
  OpenStackDiscoveryPayload,
  OpenStackEndpointOverrideKey,
  OpenStackProviderConfig,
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

export function createEmptyOpenStackForm(context?: CloudAccountContext | null, displayName = ''): OpenStackFormState {
  const cfg = context?.providerConfig;
  const overrides = cfg?.endpointOverrides ?? {};
  const poolCfg = cfg?.containerHostPool;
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
  firstInputRef,
}: {
  apiBaseUrl: string;
  token: string;
  state: OpenStackFormState;
  onChange: (next: OpenStackFormState) => void;
  disabled: boolean;
  firstInputRef?: RefObject<HTMLInputElement | null>;
}) {
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<OpenStackConnectionTestResult | null>(null);
  const [discovery, setDiscovery] = useState<OpenStackDiscoveryPayload | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const isAppCred = state.authType === 'application_credential';
  const canTest = Boolean(state.authUrl.trim() && state.accessKeyId.trim() && state.accessKeySecret.trim());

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

      <div className="rounded-[var(--radius)] border border-border/80 bg-muted/20">
        <button
          type="button"
          className="flex w-full items-center justify-between px-3 py-2 text-left text-xs font-medium text-foreground"
          aria-expanded={showAdvanced}
          onClick={() => setShowAdvanced(prev => !prev)}
        >
          <span>高级配置（远程对接、端点覆盖、Swift、noVNC、容器宿主机）</span>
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
                  { label: '直连 OpenStack 浮动 IP（同网段/局域网）', value: 'direct_fip' },
                  { label: '通过平台统一端口映射（云上平台 + 远程 OpenStack）', value: 'platform_port_mapping' },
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
                  placeholder="留空默认使用平台主地址，如 localhost 或 range.school.edu"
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
                  { label: 'os-stop（默认，保留计算槽位快速开机）', value: 'os-stop' },
                  { label: 'shelve（搁置释放宿主机计算资源）', value: 'shelve' },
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
                <span>浏览器无法直连 Swift 时改走平台流式代理</span>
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
                  <span>外部平台模式（通过 Floating IP 对接远程容器宿主机）</span>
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
