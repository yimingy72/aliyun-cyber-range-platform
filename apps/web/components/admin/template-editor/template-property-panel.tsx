'use client';

import { useContext, useEffect, useRef, useState } from 'react';
import { nextAvailableGraphId, validateAliyunEcsPassword } from '@aliyun-cyber-range/scenario-runtime';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import type {
  CloudProvider, InstanceTypeAvailabilitySnapshot, OpenStackContainerImage, OpenStackDiscoveryPayload, PlatformImageAsset,
} from '../../../lib/admin-types';
import { hostDnsErrors } from '../../../lib/host-dns';
import { sortOpenStackFlavors } from '../../../lib/openstack-flavors';
import {
  getEffectiveSecurityGroupRules,
  type EcsTemplateNode,
  type ScenarioGraphSecurityGroupRule,
  type SwitchTemplateNode,
  type TemplateNode,
} from '../../../lib/scenario-graph';
import { AdminNotice } from '../shared/admin-notice';
import { ContainerPropertyFields, RouterPropertyFields, SwitchPropertyFields } from './property-panel-node-sections';
import {
  getPortRangePlaceholder,
  NetworkRuleListEditor,
  NodeIconGroup,
  parseMultiLineList,
  PropertyCheckbox,
  PropertyDisabledContext,
  PropertyField,
  PropertyFields,
  PropertyGroup,
  PropertySelect,
  SOURCE_CIDR_PLACEHOLDER,
  type NetworkRuleFieldSpec,
} from './property-panel-primitives';
import { isCompleteIpv4, isIpv4InCidr } from './topology-graph-mutations';
import { TopologyPropertyPanelShell } from './topology-property-panel-shell';

export type { ContainerTemplateNode, EcsTemplateNode, RouterTemplateNode, SwitchTemplateNode, TemplateNode } from '../../../lib/scenario-graph';

type TemplatePropertyPanelProps = {
  selectedNode: TemplateNode | null;
  allNodes: TemplateNode[];
  platformImageAssets?: PlatformImageAsset[];
  instanceTypeAvailability?: InstanceTypeAvailabilitySnapshot | null;
  linkedSwitchIdsByHostId?: Record<string, string[]>;
  cloudProvider?: CloudProvider;
  openStackFlavors?: OpenStackDiscoveryPayload['flavors'];
  openStackContainerImages?: OpenStackContainerImage[];
  onUpdateNode: (nodeId: string, nextNode: TemplateNode) => void;
  readOnly?: boolean;
  runtimeExistingNode?: boolean;
  runtimeNodeStatus?: string | null;
  onClose?: () => void;
};

function DnsServerField({ servers, invalid, onChange }: { servers: string[]; invalid: boolean; onChange: (servers: string[]) => void }) {
  const [draft, setDraft] = useState(() => servers.join('\n'));
  useEffect(() => {
    setDraft((cur) => (JSON.stringify(parseMultiLineList(cur)) === JSON.stringify(servers) ? cur : servers.join('\n')));
  }, [servers]);
  return (
    <Textarea aria-label="DNS 服务器" aria-invalid={invalid} rows={3} placeholder={'10.0.50.10\n10.0.50.11'} value={draft}
      onChange={(e) => { setDraft(e.target.value); onChange(parseMultiLineList(e.target.value)); }} />
  );
}

function TemplateImageCombobox({ selectedImageAsset, imageOptions, onSelectImageAsset }: {
  selectedImageAsset: PlatformImageAsset | null; imageOptions: PlatformImageAsset[]; onSelectImageAsset: (asset: PlatformImageAsset | null) => void;
}) {
  const disabled = useContext(PropertyDisabledContext);
  const [query, setQuery] = useState(selectedImageAsset?.displayName ?? '');
  useEffect(() => { setQuery(selectedImageAsset?.displayName ?? ''); }, [selectedImageAsset?.displayName]);
  return (
    <Combobox
      ariaLabel="镜像名" disabled={disabled} placeholder="请选择平台镜像" value={query} selectedValue={selectedImageAsset?.id}
      options={imageOptions.map((img) => ({ value: img.id, label: img.displayName, description: `${cloudRegionLabel(img.regionId)} · ${img.imageId}` }))}
      onValueChange={(value) => {
        const norm = value.trim().toLowerCase();
        const matches = imageOptions.filter((img) => img.displayName.toLowerCase() === norm || img.imageId.toLowerCase() === norm);
        const asset = imageOptions.find((img) => img.id === value) ?? (matches.length === 1 ? matches[0] : undefined);
        setQuery(asset?.displayName ?? value);
        if (asset || !norm) onSelectImageAsset(asset ?? null);
      }}
    />
  );
}

function EcsCustomPasswordField({ value, isOpenStack = false, onChange }: { value: string | undefined; isOpenStack?: boolean; onChange: (nextValue: string) => void }) {
  const customPassword = value ?? '';
  const validation = customPassword.length > 0 ? validateAliyunEcsPassword(customPassword) : { valid: true, message: null };
  const hint = customPassword.length === 0
    ? (isOpenStack ? '留空时，生成实例会为当前主机自动生成随机密码' : '留空时，生成实例会为当前 ECS 自动生成随机密码')
    : validation.message ?? undefined;
  return (
    <PropertyField label="自定义密码" hint={hint} className="template-property-field-full">
      <div><Input aria-label="自定义密码" autoComplete="new-password" type="text" value={customPassword} onChange={(e) => onChange(e.target.value)} /></div>
    </PropertyField>
  );
}

function sgRuleFields(nicIndex: number): NetworkRuleFieldSpec<ScenarioGraphSecurityGroupRule>[] {
  return [
    { label: '方向', kind: 'select', ariaLabel: (r) => `安全方向 ${nicIndex + 1}-${r + 1}`, getValue: (x) => x.direction, setValue: (x, v) => ({ ...x, direction: v as ScenarioGraphSecurityGroupRule['direction'] }), options: [{ label: 'ingress', value: 'ingress' }, { label: 'egress', value: 'egress' }] },
    { label: '协议', kind: 'select', ariaLabel: (r) => `安全协议 ${nicIndex + 1}-${r + 1}`, getValue: (x) => x.protocol, setValue: (x, v) => ({ ...x, protocol: v }), options: [{ label: 'tcp', value: 'tcp' }, { label: 'udp', value: 'udp' }, { label: 'icmp', value: 'icmp' }, { label: 'all', value: 'all' }] },
    { label: '端口范围', kind: 'text', ariaLabel: (r) => `安全端口 ${nicIndex + 1}-${r + 1}`, getValue: (x) => x.portRange, setValue: (x, v) => ({ ...x, portRange: v }), placeholder: (x) => getPortRangePlaceholder(x.protocol) },
    { label: '安全策略', kind: 'select', ariaLabel: (r) => `安全策略 ${nicIndex + 1}-${r + 1}`, getValue: (x) => x.policy, setValue: (x, v) => ({ ...x, policy: v as ScenarioGraphSecurityGroupRule['policy'] }), options: [{ label: 'accept', value: 'accept' }, { label: 'drop', value: 'drop' }] },
    { label: '安全优先级', kind: 'number', ariaLabel: (r) => `安全优先级 ${nicIndex + 1}-${r + 1}`, getValue: (x) => x.priority, setValue: (x, v) => ({ ...x, priority: Number(v) || 1 }) },
    { label: '源网段', kind: 'text', ariaLabel: (r) => `安全源网段 ${nicIndex + 1}-${r + 1}`, getValue: (x) => x.sourceCidr, setValue: (x, v) => ({ ...x, sourceCidr: v }), placeholder: () => SOURCE_CIDR_PLACEHOLDER },
  ];
}

function HostPropertyFields({
  selectedNode, allNodes, platformImageAssets, instanceTypeAvailability, linkedSwitchIdsByHostId, onUpdateNode,
  runtimeExistingNode, cloudProvider, openStackFlavors: rawFlavors, readOnly,
}: {
  selectedNode: EcsTemplateNode; allNodes: TemplateNode[]; platformImageAssets: PlatformImageAsset[];
  instanceTypeAvailability: InstanceTypeAvailabilitySnapshot | null; linkedSwitchIdsByHostId: Record<string, string[]>;
  onUpdateNode: (nodeId: string, nextNode: TemplateNode) => void; runtimeExistingNode?: boolean;
  cloudProvider?: CloudProvider; openStackFlavors?: OpenStackDiscoveryPayload['flavors']; readOnly?: boolean;
}) {
  const isOpenStack = cloudProvider === 'openstack';
  const openStackFlavors = sortOpenStackFlavors((rawFlavors ?? []).filter((f) => !('disabled' in f && (f as { disabled?: boolean }).disabled)));
  const nicItems = selectedNode.nics ?? [];
  const allSwitches = allNodes.filter((n): n is SwitchTemplateNode => n.kind === 'switch');
  const linkedSwitchIds = linkedSwitchIdsByHostId[selectedNode.id] ?? [];
  const switchOptions = linkedSwitchIds.length > 0 ? allSwitches.filter((n) => linkedSwitchIds.includes(n.id)) : allSwitches;
  const switchById = new Map(allSwitches.map((n) => [n.id, n]));
  const enabledImages = platformImageAssets.filter((item) => item.enabled);
  const selectedImage = selectedNode.platformImageAssetId ? enabledImages.find((item) => item.id === selectedNode.platformImageAssetId) ?? null : null;
  const dnsErrors = hostDnsErrors(selectedNode);
  const selectedImageOs = selectedImage?.osType?.toLowerCase();
  const dnsUnavailable = Boolean(selectedImageOs && selectedImageOs !== 'windows');

  const patch = (next: Partial<EcsTemplateNode>) => onUpdateNode(selectedNode.id, { ...selectedNode, ...next });
  const patchNic = (nicId: string, updater: (nic: NonNullable<EcsTemplateNode['nics']>[number]) => NonNullable<EcsTemplateNode['nics']>[number]) =>
    patch({ nics: nicItems.map((item) => (item.id === nicId ? updater(item) : item)) });
  const setNicSgRules = (nicId: string, rules: ScenarioGraphSecurityGroupRule[]) =>
    patchNic(nicId, (item) => ({ ...item, securityGroupRulesMode: 'custom', securityGroupRules: rules }));
  const patchCompute = (next: Partial<EcsTemplateNode>) =>
    patch({ ...next, instanceType: undefined, instanceTypeStrategy: { ...selectedNode.instanceTypeStrategy, instanceType: undefined } });

  return (
    <>
      <PropertyGroup title="基础信息" disabled={runtimeExistingNode} action={<span className="template-property-group-badge">{isOpenStack ? '云主机' : 'ECS'}</span>}
        actionClassName="template-property-group-action-badge" formClassName="template-property-form-grid" headClassName="template-property-group-head-badge">
        <PropertyField label="名称">
          <Input aria-label="名称" value={selectedNode.label} onChange={(e) => patch({ label: e.target.value, instanceName: e.target.value })} />
        </PropertyField>
        <PropertyField label="主机名">
          <Input aria-label="主机名" value={selectedNode.hostName ?? ''} onChange={(e) => patch({ hostName: e.target.value })} />
        </PropertyField>
        <PropertyField label="镜像名" className="template-property-field-full">
          <TemplateImageCombobox selectedImageAsset={selectedImage} imageOptions={enabledImages} onSelectImageAsset={(asset) => patch({
            platformImageAssetId: asset?.id, image: asset?.displayName ?? '', imageName: asset?.displayName ?? '', imageId: asset?.imageId ?? '',
            imageStrategy: { mode: 'fixed', ...(asset ? { imageId: asset.imageId } : {}) },
          })} />
        </PropertyField>
        {isOpenStack && openStackFlavors.length > 0 ? (
          <PropertyField label="OpenStack 规格（Flavor）" className="template-property-field-full">
            <PropertySelect ariaLabel="OpenStack 规格" emptyOptionLabel="自动匹配（按 CPU / 内存）"
              value={selectedNode.instanceType ?? selectedNode.instanceTypeStrategy?.instanceType ?? ''}
              options={openStackFlavors.map((f) => ({ label: `${f.name} · ${f.vcpus} vCPU / ${Math.max(1, Math.round((Number.isFinite(f.ram) ? f.ram : 1024) / 1024))} GiB`, value: f.name }))}
              onValueChange={(flavorName) => {
                const found = openStackFlavors.find((f) => f.name === flavorName);
                patch({
                  ...(found ? { cpu: found.vcpus, memory: Math.max(1, Math.round((Number.isFinite(found.ram) ? found.ram : 1024) / 1024)) } : {}),
                  instanceType: flavorName || undefined,
                  instanceTypeStrategy: flavorName ? { mode: 'fixed', instanceType: flavorName } : { mode: 'auto', preferredInstanceTypes: [] },
                });
              }} />
          </PropertyField>
        ) : null}
        <PropertyField label="CPU">
          <Input aria-label="CPU" type="number" value={selectedNode.cpu ?? 1} onChange={(e) => patchCompute({ cpu: Number(e.target.value) || 1 })} />
        </PropertyField>
        <PropertyField label="内存">
          <Input aria-label="内存" type="number" value={selectedNode.memory ?? 2} onChange={(e) => patchCompute({ memory: Number(e.target.value) || 1 })} />
        </PropertyField>
        {isOpenStack ? (
          <PropertyField label="系统盘大小（G）" className="template-property-field-full">
            <Input aria-label="系统盘大小" type="number" min={10} max={2048} value={selectedNode.systemDiskSize ?? 20}
              onChange={(e) => { const n = Number.parseInt(e.target.value, 10); patch({ systemDiskSize: Number.isFinite(n) && n > 0 ? n : undefined }); }} />
          </PropertyField>
        ) : null}
        <EcsCustomPasswordField value={selectedNode.customPassword} isOpenStack={isOpenStack} onChange={(customPassword) => patch({ customPassword })} />
        {instanceTypeAvailability?.warning ? <AdminNotice tone="warning">{instanceTypeAvailability.warning}</AdminNotice> : null}
      </PropertyGroup>

      <NodeIconGroup selectedNode={selectedNode} onUpdateNode={onUpdateNode} readOnly={readOnly} />

      <PropertyGroup title="网卡配置" action={
        <Button variant="ghost" type="button" className="template-property-inline-button" disabled={runtimeExistingNode}
          onClick={() => patch({ nics: [...nicItems, { id: nextAvailableGraphId(`${selectedNode.id}-nic`, nicItems.map((n) => n.id)), switchId: '', privateIp: '', secondaryIps: [], securityGroupRules: [] }] })}>
          添加网卡
        </Button>
      }>
        {nicItems.map((nic, index) => {
          const isPrimaryNic = index === 0;
          const sgRules = isPrimaryNic ? getEffectiveSecurityGroupRules(nic) : nic.securityGroupRules;
          const selectedSwitch = switchById.get(nic.switchId) ?? null;
          const ipError = selectedSwitch && nic.privateIp && isCompleteIpv4(nic.privateIp) && !isIpv4InCidr(nic.privateIp, selectedSwitch.cidr) ? `私网 IP 不在 ${selectedSwitch.cidr} 网段内` : undefined;
          const secondaryIpError = selectedSwitch && nic.secondaryIps.some((ip) => isCompleteIpv4(ip) && !isIpv4InCidr(ip, selectedSwitch.cidr)) ? `辅助 IP 不在 ${selectedSwitch.cidr} 网段内` : undefined;

          return (
            <div key={nic.id} className="template-property-card">
              <div className="template-property-card-head">
                <strong className="template-property-card-title">网卡 {index + 1}</strong>
                <div className="template-property-card-actions">
                  <Button variant="ghost" type="button" className="template-property-inline-button"
                    onClick={() => setNicSgRules(nic.id, [...sgRules, { key: nextAvailableGraphId(`${nic.id}-sg`, sgRules.map((r) => r.key)), direction: 'ingress', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', policy: 'accept', priority: sgRules.length + 1 }])}>
                    添加安全规则
                  </Button>
                  <Button variant="ghost" type="button" className="template-property-inline-button is-danger"
                    disabled={Boolean(runtimeExistingNode) || nicItems.length <= 1} aria-label={`删除网卡 ${index + 1}`}
                    onClick={() => { if (nicItems.length > 1) patch({ nics: nicItems.filter((item) => item.id !== nic.id) }); }}>
                    删除网卡
                  </Button>
                </div>
              </div>
              <PropertyFields className="template-property-card-grid" disabled={runtimeExistingNode}>
                <PropertyField label="交换机标识" className="template-property-field-full">
                  <PropertySelect ariaLabel={`交换机标识 ${index + 1}`} value={nic.switchId} emptyOptionLabel="未连接交换机"
                    options={switchOptions.map((sw) => ({ label: sw.label, value: sw.id }))}
                    onValueChange={(switchId) => patchNic(nic.id, (item) => ({ ...item, switchId }))} />
                </PropertyField>
                <PropertyField label="私网 IP" hint={ipError} className="template-property-field-full">
                  <Input aria-label={`私网 IP ${index + 1}`} disabled={!selectedSwitch} value={nic.privateIp}
                    onChange={(e) => {
                      const privateIp = e.target.value.trim();
                      patch({ ...(isPrimaryNic ? { privateIp } : {}), nics: nicItems.map((item) => (item.id === nic.id ? { ...item, privateIp } : item)) });
                    }} />
                </PropertyField>
                <PropertyField label="辅助 IP" hint={secondaryIpError} className="template-property-field-full">
                  <Input aria-label={`辅助 IP ${index + 1}`} disabled={!selectedSwitch} value={nic.secondaryIps.join(',')}
                    onChange={(e) => patchNic(nic.id, (item) => ({ ...item, secondaryIps: selectedSwitch ? parseMultiLineList(e.target.value) : [] }))} />
                </PropertyField>
                {isOpenStack ? (
                  <div className="template-property-field-full grid gap-2 rounded-md border border-border/70 bg-muted/20 p-2.5 text-xs">
                    <label className="flex items-start gap-2">
                      <input type="checkbox" className="mt-0.5 shrink-0" aria-label={`关闭端口安全 ${index + 1}`} checked={nic.portSecurityEnabled === false}
                        onChange={(e) => patchNic(nic.id, (item) => ({ ...item, portSecurityEnabled: e.target.checked ? false : true }))} />
                      <span>关闭端口安全（port_security_enabled = false）</span>
                    </label>
                    {nic.portSecurityEnabled === false ? <AdminNotice tone="warning">关闭端口安全后，该网卡不挂载安全组，适用于路由器 / 防火墙 VM 或二层攻击实验。</AdminNotice> : null}
                    <label className={nic.portSecurityEnabled === false ? 'flex items-start gap-2 text-muted-foreground' : 'flex items-start gap-2'}>
                      <input type="checkbox" className="mt-0.5 shrink-0" aria-label={`允许任意源地址 ${index + 1}`} disabled={nic.portSecurityEnabled === false}
                        checked={nic.portSecurityEnabled !== false && (nic.allowedAddressPairs ?? []).includes('0.0.0.0/0')}
                        onChange={(e) => patchNic(nic.id, (item) => ({
                          ...item,
                          allowedAddressPairs: e.target.checked ? [...new Set([...(item.allowedAddressPairs ?? []), '0.0.0.0/0'])] : (item.allowedAddressPairs ?? []).filter((c) => c !== '0.0.0.0/0'),
                        }))} />
                      <span>允许任意源地址放行（allowed_address_pairs: 0.0.0.0/0）{nic.portSecurityEnabled === false ? '（关闭端口安全后无需配置）' : ''}</span>
                    </label>
                  </div>
                ) : null}
              </PropertyFields>
              <div className="template-property-card-sub-list">
                <NetworkRuleListEditor items={sgRules} cardClassName="template-property-card template-property-card-sub" gridClassName="template-property-card-grid"
                  titleFor={(r) => `安全规则 ${index + 1}-${r + 1}`} deleteAriaLabelFor={(r) => `删除安全规则 ${index + 1}-${r + 1}`}
                  fields={sgRuleFields(index)} onChange={(nextRules) => setNicSgRules(nic.id, nextRules)} />
              </div>
            </div>
          );
        })}
      </PropertyGroup>

      <PropertyGroup title="DNS 配置" disabled={runtimeExistingNode} description="仅支持 Windows 镜像。">
        <PropertyField label="配置方式">
          <PropertySelect ariaLabel="DNS 配置方式" value={selectedNode.dns ? 'custom' : 'automatic'}
            options={[{ value: 'automatic', label: '自动获取 DNS' }, { value: 'custom', label: '自定义 DNS', disabled: dnsUnavailable }]}
            onValueChange={(value) => patch({ dns: value === 'custom' ? { servers: [], nicIds: nicItems[0] ? [nicItems[0].id] : [] } : undefined })} />
        </PropertyField>
        {selectedNode.dns ? (
          <>
            {dnsUnavailable ? <AdminNotice tone="warning" role="alert">仅 Windows 镜像支持自定义 DNS。</AdminNotice>
              : !selectedImageOs ? <small className="template-property-field-hint">保存时将校验 Windows 镜像。</small> : null}
            <PropertyField label="DNS 服务器" hint="每行一个 IPv4，最多 4 个。">
              <DnsServerField key={selectedNode.id} servers={selectedNode.dns.servers} invalid={dnsErrors.length > 0}
                onChange={(servers) => patch({ dns: { ...selectedNode.dns!, servers } })} />
            </PropertyField>
            <fieldset className="grid min-w-0 gap-2 border-0 p-0">
              <legend className="template-property-field-label mb-1">作用网卡</legend>
              {nicItems.map((nic, index) => (
                <label className="flex min-w-0 items-start gap-2 text-xs" key={nic.id}>
                  <PropertyCheckbox aria-label={`DNS 作用网卡 ${index + 1}`} className="mt-0.5 shrink-0" checked={selectedNode.dns!.nicIds.includes(nic.id)}
                    onCheckedChange={(checked) => patch({ dns: { ...selectedNode.dns!, nicIds: checked === true ? [...selectedNode.dns!.nicIds, nic.id] : selectedNode.dns!.nicIds.filter((id) => id !== nic.id) } })} />
                  <span className="min-w-0 break-words">网卡 {index + 1}{index === 0 ? '（主网卡）' : ''} · {nic.privateIp || '未填写私网 IP'}{switchById.get(nic.switchId)?.label ? ` · ${switchById.get(nic.switchId)!.label}` : ''}</span>
                </label>
              ))}
              <small className="template-property-field-hint">默认作用于主网卡。</small>
            </fieldset>
            <PropertyField label="验证域名（可选）" hint="填写 AD 域名用于检查 SRV 记录。">
              <Input aria-label="DNS 验证域名" placeholder="lab.example" value={selectedNode.dns.domain ?? ''}
                onChange={(e) => patch({ dns: { ...selectedNode.dns!, domain: e.target.value.trim() || undefined } })} />
            </PropertyField>
            {dnsErrors.length > 0 ? <AdminNotice tone="error">{dnsErrors.join('；')}</AdminNotice> : null}
          </>
        ) : null}
      </PropertyGroup>

      <PropertyGroup title="初始化脚本" disabled={runtimeExistingNode}>
        <div className="template-property-field">
          <Textarea aria-label="初始化脚本" rows={4} value={selectedNode.initScript} onChange={(e) => patch({ initScript: e.target.value })} />
        </div>
      </PropertyGroup>
    </>
  );
}

export function TemplatePropertyPanel({
  selectedNode, allNodes, platformImageAssets = [], instanceTypeAvailability = null, linkedSwitchIdsByHostId = {},
  cloudProvider, openStackFlavors = [], openStackContainerImages = [], onUpdateNode, readOnly = false, runtimeExistingNode = false, onClose,
}: TemplatePropertyPanelProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { if (shellRef.current) shellRef.current.scrollTop = 0; }, [selectedNode?.id]);

  function updateEditableNode(nodeId: string, nextNode: TemplateNode) {
    if (readOnly || !selectedNode || nodeId !== selectedNode.id) return;
    if (!runtimeExistingNode) { onUpdateNode(nodeId, nextNode); return; }
    const { icon: _prevIcon, ...selectedWithoutIcon } = selectedNode;
    const iconPatch = nextNode.icon ? { icon: nextNode.icon } : {};
    let allowedNode: TemplateNode = { ...selectedWithoutIcon, ...iconPatch } as TemplateNode;
    if (selectedNode.kind === 'ecs' && nextNode.kind === 'ecs') {
      allowedNode = {
        ...selectedWithoutIcon, ...iconPatch,
        nics: selectedNode.nics?.map((nic) => ({
          ...nic,
          securityGroupRules: nextNode.nics?.find((item) => item.id === nic.id)?.securityGroupRules ?? nic.securityGroupRules,
          securityGroupRulesMode: nextNode.nics?.find((item) => item.id === nic.id)?.securityGroupRulesMode ?? nic.securityGroupRulesMode,
        })),
      } as TemplateNode;
    } else if (selectedNode.kind === 'switch' && nextNode.kind === 'switch') {
      allowedNode = { ...selectedWithoutIcon, ...iconPatch, aclRules: nextNode.aclRules, nat: nextNode.nat } as TemplateNode;
    }
    if (JSON.stringify(allowedNode) !== JSON.stringify(selectedNode)) onUpdateNode(nodeId, allowedNode);
  }

  return (
    <TopologyPropertyPanelShell kind="node" closeLabel="收起节点属性" onClose={onClose} contentRef={shellRef}>
      {selectedNode ? (
        <PropertyFields className="template-property-readonly-shell" disabled={readOnly}>
          <div className="template-property-stack">
            {selectedNode.kind === 'ecs' ? (
              <HostPropertyFields selectedNode={selectedNode} allNodes={allNodes} platformImageAssets={platformImageAssets}
                instanceTypeAvailability={instanceTypeAvailability} linkedSwitchIdsByHostId={linkedSwitchIdsByHostId}
                onUpdateNode={updateEditableNode} runtimeExistingNode={runtimeExistingNode} cloudProvider={cloudProvider}
                openStackFlavors={openStackFlavors} readOnly={readOnly} />
            ) : selectedNode.kind === 'container' ? (
              <ContainerPropertyFields key={selectedNode.id} selectedNode={selectedNode} allNodes={allNodes}
                openStackContainerImages={openStackContainerImages} onUpdateNode={updateEditableNode}
                runtimeExistingNode={runtimeExistingNode} readOnly={readOnly} />
            ) : selectedNode.kind === 'switch' ? (
              <SwitchPropertyFields selectedNode={selectedNode} allNodes={allNodes} onUpdateNode={updateEditableNode}
                runtimeExistingNode={runtimeExistingNode} readOnly={readOnly} />
            ) : selectedNode.kind === 'router' ? (
              <RouterPropertyFields selectedNode={selectedNode} onUpdateNode={updateEditableNode}
                runtimeExistingNode={runtimeExistingNode} readOnly={readOnly} />
            ) : null}
          </div>
        </PropertyFields>
      ) : (
        <div className="template-property-placeholder"><strong>选择节点后配置</strong></div>
      )}
    </TopologyPropertyPanelShell>
  );
}
