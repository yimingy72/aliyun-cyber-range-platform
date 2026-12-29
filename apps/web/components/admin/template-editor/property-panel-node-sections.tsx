'use client';

import { useEffect, useRef, useState } from 'react';
import { nextAvailableGraphId } from '@aliyun-cyber-range/scenario-runtime';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { buildContainerImageSelectOptions } from '@/lib/container-image-options';
import type { OpenStackContainerImage } from '../../../lib/admin-types';
import {
  findDuplicateDnatExternalPorts,
  type ContainerTemplateNode,
  type DnatExternalPortConflict,
  type EcsTemplateNode,
  type RouterTemplateNode,
  type ScenarioGraphAclRule,
  type ScenarioGraphSwitchDnatMapping,
  type SwitchTemplateNode,
  type TemplateNode,
} from '../../../lib/scenario-graph';
import { AdminNotice } from '../shared/admin-notice';
import { isCompleteIpv4, isIpv4InCidr } from './topology-graph-mutations';
import {
  getPortRangePlaceholder,
  NetworkRuleListEditor,
  NodeIconGroup,
  PropertyCheckbox,
  PropertyField,
  PropertyGroup,
  PropertySelect,
  SOURCE_CIDR_PLACEHOLDER,
  type NetworkRuleFieldSpec,
} from './property-panel-primitives';

const PROTOCOL_OPTIONS = [
  { label: 'tcp', value: 'tcp' }, { label: 'udp', value: 'udp' }, { label: 'icmp', value: 'icmp' }, { label: 'all', value: 'all' },
] as const;

function parseCidrParts(cidr: string) {
  const [ipPart = '', prefixPart = '24'] = cidr.split('/');
  const octets = ipPart.split('.');
  return { first: octets[0] || '10', second: octets[1] || '10', third: octets[2] || '1', prefix: prefixPart || '24' };
}

function buildCidrFromParts(parts: { first: string; second: string; third: string; prefix: string }) {
  const clamp = (val: string, min: number, max: number, fb: number) => String(Math.max(min, Math.min(max, Number(val) || fb)));
  return `${clamp(parts.first, 0, 255, 0)}.${clamp(parts.second, 0, 255, 0)}.${clamp(parts.third, 0, 255, 0)}.0/${clamp(parts.prefix, 17, 29, 24)}`;
}

const ACL_FIELDS: readonly NetworkRuleFieldSpec<ScenarioGraphAclRule>[] = [
  { label: '方向', kind: 'select', ariaLabel: (i) => `ACL 方向 ${i + 1}`, getValue: (r) => r.direction, setValue: (r, v) => ({ ...r, direction: v as ScenarioGraphAclRule['direction'] }), options: [{ label: 'inbound', value: 'inbound' }, { label: 'outbound', value: 'outbound' }] },
  { label: '协议', kind: 'select', ariaLabel: (i) => `ACL 协议 ${i + 1}`, getValue: (r) => r.protocol, setValue: (r, v) => ({ ...r, protocol: v }), options: PROTOCOL_OPTIONS },
  { label: '端口范围', kind: 'text', ariaLabel: (i) => `ACL 端口范围 ${i + 1}`, getValue: (r) => r.portRange, setValue: (r, v) => ({ ...r, portRange: v }), placeholder: (r) => getPortRangePlaceholder(r.protocol) },
  { label: 'ACL 策略', kind: 'select', ariaLabel: (i) => `ACL 策略 ${i + 1}`, getValue: (r) => r.policy, setValue: (r, v) => ({ ...r, policy: v as ScenarioGraphAclRule['policy'] }), options: [{ label: 'allow', value: 'allow' }, { label: 'drop', value: 'drop' }] },
  { label: 'ACL 优先级', kind: 'number', ariaLabel: (i) => `ACL 优先级 ${i + 1}`, getValue: (r) => r.priority, setValue: (r, v) => ({ ...r, priority: Number(v) || 1 }) },
  { label: '源网段', kind: 'text', className: 'template-property-field-full', ariaLabel: (i) => `ACL 源网段 ${i + 1}`, getValue: (r) => r.sourceCidr, setValue: (r, v) => ({ ...r, sourceCidr: v }), placeholder: () => SOURCE_CIDR_PLACEHOLDER },
  { label: '目标网段', kind: 'text', className: 'template-property-field-full', ariaLabel: (i) => `ACL 目标网段 ${i + 1}`, getValue: (r) => r.destinationCidr ?? '', setValue: (r, v) => ({ ...r, destinationCidr: v }) },
];

export function SwitchPropertyFields({
  selectedNode, allNodes, onUpdateNode, runtimeExistingNode = false, readOnly = false,
}: {
  selectedNode: SwitchTemplateNode; allNodes: TemplateNode[];
  onUpdateNode: (nodeId: string, nextNode: TemplateNode) => void; runtimeExistingNode?: boolean; readOnly?: boolean;
}) {
  const aclRules = selectedNode.aclRules ?? [];
  const dnatMappings = selectedNode.nat?.dnatMappings ?? [];
  const hostOptions = allNodes.filter((node): node is EcsTemplateNode | ContainerTemplateNode =>
    (node.kind === 'ecs' && (node.nics?.length ? node.nics.some((nic) => nic.switchId === selectedNode.id) : node.zoneKey === selectedNode.zoneKey)) ||
    (node.kind === 'container' && (node.switchId ? node.switchId === selectedNode.id : node.zoneKey === selectedNode.zoneKey)),
  );
  const cidrParts = parseCidrParts(selectedNode.cidr);
  const dnatConflicts = new Map<string, DnatExternalPortConflict>();
  for (const conflict of findDuplicateDnatExternalPorts(allNodes)) {
    for (const usage of conflict.usages) dnatConflicts.set(usage.mappingKey, conflict);
  }

  const updateNat = (patch: Partial<NonNullable<SwitchTemplateNode['nat']>>) =>
    onUpdateNode(selectedNode.id, { ...selectedNode, nat: { snatEnabled: selectedNode.nat?.snatEnabled ?? false, dnatMappings, ...patch } });

  const dnatFields: NetworkRuleFieldSpec<ScenarioGraphSwitchDnatMapping>[] = [
    {
      label: '目标主机', kind: 'select', className: 'template-property-field-full', ariaLabel: (i) => `DNAT 目标主机 ${i + 1}`,
      emptyOptionLabel: '未选择', options: hostOptions.map((h) => ({ label: h.label, value: h.id })),
      getValue: (m) => m.targetHostId, setValue: (m, v) => ({ ...m, targetHostId: v }),
    },
    {
      label: '公网端口', kind: 'number', ariaLabel: (i) => `DNAT 公网端口 ${i + 1}`,
      getValue: (m) => m.externalPort, setValue: (m, v) => ({ ...m, externalPort: Number(v) || 0 }),
      isInvalid: (m) => dnatConflicts.has(m.key),
      afterField: (m) => dnatConflicts.has(m.key) ? (
        <AdminNotice tone="error">
          公网端口 {m.externalPort} 已被{' '}
          {dnatConflicts.get(m.key)!.usages.filter((u) => u.mappingKey !== m.key).map((u) => `${u.switchLabel} 的 DNAT 规则 ${u.mappingIndex + 1}`).join('、')}
          使用。当前拓扑共享 DNAT IP，公网端口必须唯一。
        </AdminNotice>
      ) : null,
    },
    { label: '内网端口', kind: 'number', ariaLabel: (i) => `DNAT 内网端口 ${i + 1}`, getValue: (m) => m.internalPort, setValue: (m, v) => ({ ...m, internalPort: Number(v) || 0 }) },
    { label: '协议', kind: 'select', ariaLabel: (i) => `DNAT 协议 ${i + 1}`, options: [{ label: 'tcp', value: 'tcp' }, { label: 'udp', value: 'udp' }], getValue: (m) => m.protocol, setValue: (m, v) => ({ ...m, protocol: v as 'tcp' | 'udp' }) },
  ];

  return (
    <>
      <PropertyGroup title="基础信息" disabled={runtimeExistingNode} action={<span className="template-property-group-badge">交换机</span>}
        actionClassName="template-property-group-action-badge" formClassName="template-property-form-grid template-property-form-grid-switch" headClassName="template-property-group-head-badge">
        <PropertyField label="名称">
          <Input aria-label="交换机名称" value={selectedNode.label} onChange={(e) => onUpdateNode(selectedNode.id, { ...selectedNode, label: e.target.value })} />
        </PropertyField>
        <PropertyField label="描述" className="template-property-field-switch-description-inline">
          <Textarea aria-label="描述" rows={3} placeholder="请输入描述" value={selectedNode.description ?? ''} onChange={(e) => onUpdateNode(selectedNode.id, { ...selectedNode, description: e.target.value })} />
        </PropertyField>
      </PropertyGroup>

      <NodeIconGroup selectedNode={selectedNode} onUpdateNode={onUpdateNode} readOnly={readOnly} />

      <PropertyGroup disabled={runtimeExistingNode} title="网段配置" formClassName="template-property-form">
        <div className="template-switch-cidr-field">
          <div className="template-switch-cidr-shell">
            {([['first', 'CIDR 第一段'], ['second', 'CIDR 第二段'], ['third', 'CIDR 第三段']] as const).map(([part, label]) => (
              <span key={part} className="contents">
                <Input className="template-switch-cidr-octet" aria-label={label} value={cidrParts[part]}
                  onChange={(e) => onUpdateNode(selectedNode.id, { ...selectedNode, cidr: buildCidrFromParts({ ...cidrParts, [part]: e.target.value }) })} />
                <span className="template-switch-cidr-separator">.</span>
              </span>
            ))}
            <Input className="template-switch-cidr-octet template-switch-cidr-octet-readonly" aria-label="CIDR 第四段" value="0" readOnly tabIndex={-1} />
            <span className="template-switch-cidr-slash">/</span>
            <Input className="template-switch-cidr-prefix" aria-label="CIDR 前缀" value={cidrParts.prefix}
              onChange={(e) => onUpdateNode(selectedNode.id, { ...selectedNode, cidr: buildCidrFromParts({ ...cidrParts, prefix: e.target.value }) })} />
          </div>
        </div>
      </PropertyGroup>

      <PropertyGroup title="ACL 配置" action={
        <Button variant="ghost" type="button" className="template-property-inline-button" onClick={() => onUpdateNode(selectedNode.id, {
          ...selectedNode,
          aclRules: [...aclRules, { key: nextAvailableGraphId(`${selectedNode.id}-acl`, aclRules.map((r) => r.key)), direction: 'inbound', protocol: 'tcp', portRange: '22/22', sourceCidr: '0.0.0.0/0', destinationCidr: selectedNode.cidr, policy: 'allow', priority: aclRules.length + 1 }],
        })}>添加 ACL 规则</Button>
      }>
        <NetworkRuleListEditor items={aclRules} emptyText="暂无 ACL 规则" titleFor={(i) => `ACL 规则 ${i + 1}`} deleteAriaLabelFor={(i) => `删除 ACL 规则 ${i + 1}`}
          fields={ACL_FIELDS} onChange={(nextRules) => onUpdateNode(selectedNode.id, { ...selectedNode, aclRules: nextRules })} />
      </PropertyGroup>

      <PropertyGroup title="NAT 配置" action={
        <Button variant="ghost" type="button" className="template-property-inline-button" onClick={() => updateNat({
          dnatMappings: [...dnatMappings, { key: nextAvailableGraphId(`${selectedNode.id}-dnat`, dnatMappings.map((m) => m.key)), targetHostId: '', externalPort: 8080, internalPort: 80, protocol: 'tcp' }],
        })}>添加 DNAT 规则</Button>
      }>
        <label className="template-property-check template-property-check-card">
          <PropertyCheckbox aria-label="允许访问互联网（SNAT）" checked={selectedNode.nat?.snatEnabled ?? false}
            onCheckedChange={(checked) => updateNat({ snatEnabled: checked === true })} />
          <span>允许访问互联网（SNAT）</span>
        </label>
        <NetworkRuleListEditor items={dnatMappings} emptyText="暂无 DNAT 规则" titleFor={(i) => `DNAT 规则 ${i + 1}`} deleteAriaLabelFor={(i) => `删除 DNAT 规则 ${i + 1}`}
          fields={dnatFields} onChange={(nextMappings) => updateNat({ dnatMappings: nextMappings })} />
      </PropertyGroup>
    </>
  );
}

export function RouterPropertyFields({
  selectedNode, onUpdateNode, runtimeExistingNode = false, readOnly = false,
}: {
  selectedNode: RouterTemplateNode; onUpdateNode: (nodeId: string, nextNode: TemplateNode) => void; runtimeExistingNode?: boolean; readOnly?: boolean;
}) {
  return (
    <>
      <PropertyGroup title="基础信息" disabled={runtimeExistingNode} action={<span className="template-property-group-badge">路由器</span>}
        actionClassName="template-property-group-action-badge" formClassName="template-property-form-grid template-property-form-grid-switch" headClassName="template-property-group-head-badge">
        <PropertyField label="名称">
          <Input aria-label="名称" value={selectedNode.label} onChange={(e) => onUpdateNode(selectedNode.id, { ...selectedNode, label: e.target.value })} />
        </PropertyField>
        <PropertyField label="描述" className="template-property-field-switch-description-inline">
          <Textarea aria-label="路由描述" rows={3} placeholder="请输入描述" value={selectedNode.description ?? ''} onChange={(e) => onUpdateNode(selectedNode.id, { ...selectedNode, description: e.target.value })} />
        </PropertyField>
      </PropertyGroup>
      <NodeIconGroup selectedNode={selectedNode} onUpdateNode={onUpdateNode} readOnly={readOnly} />
    </>
  );
}

const formatEnvLines = (env?: Record<string, string>) => Object.entries(env ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
function parseEnvLines(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0) env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return env;
}

export function ContainerPropertyFields({
  selectedNode, allNodes, openStackContainerImages, onUpdateNode, runtimeExistingNode = false, readOnly = false,
}: {
  selectedNode: ContainerTemplateNode; allNodes: TemplateNode[]; openStackContainerImages: OpenStackContainerImage[];
  onUpdateNode: (nodeId: string, nextNode: TemplateNode) => void; runtimeExistingNode?: boolean; readOnly?: boolean;
}) {
  const switches = allNodes.filter((node): node is SwitchTemplateNode => node.kind === 'switch');
  const currentSwitch = switches.find((sw) => sw.id === selectedNode.switchId || sw.zoneKey === selectedNode.zoneKey) ?? null;
  const ports = selectedNode.ports ?? [];
  const [rawEnvText, setRawEnvText] = useState(() => formatEnvLines(selectedNode.env));
  const prevNodeIdRef = useRef(selectedNode.id);
  useEffect(() => {
    const nodeChanged = prevNodeIdRef.current !== selectedNode.id;
    prevNodeIdRef.current = selectedNode.id;
    setRawEnvText((cur) => (!nodeChanged && JSON.stringify(parseEnvLines(cur)) === JSON.stringify(selectedNode.env ?? {}) ? cur : formatEnvLines(selectedNode.env)));
  }, [selectedNode.id, selectedNode.env]);

  const publicAccess = selectedNode.publicAccess ?? { mode: 'none' as const };
  const containerImageOptions = buildContainerImageSelectOptions(openStackContainerImages, selectedNode.image);
  const ipError = currentSwitch && selectedNode.fixedIp && isCompleteIpv4(selectedNode.fixedIp) && !isIpv4InCidr(selectedNode.fixedIp, currentSwitch.cidr)
    ? `固定 IP 不在 ${currentSwitch.cidr} 网段内` : undefined;
  const patch = (next: Partial<ContainerTemplateNode>) => onUpdateNode(selectedNode.id, { ...selectedNode, ...next });

  return (
    <>
      <PropertyGroup title="基础信息" disabled={runtimeExistingNode} action={<span className="template-property-group-badge">容器</span>}
        actionClassName="template-property-group-action-badge" formClassName="template-property-form" headClassName="template-property-group-head-badge">
        <PropertyField label="容器名称">
          <Input aria-label="容器名称" value={selectedNode.label} onChange={(e) => patch({ label: e.target.value })} />
        </PropertyField>
        <PropertyField label="容器镜像" hint={!openStackContainerImages.length ? '请先在镜像中心同步容器镜像' : undefined}>
          <PropertySelect ariaLabel="容器镜像" disabled={!containerImageOptions.length} emptyOptionLabel={containerImageOptions.length ? '请选择容器镜像' : '暂无可用容器镜像'}
            value={selectedNode.image} options={containerImageOptions} onValueChange={(image) => patch({ image })} />
        </PropertyField>
        <div className="grid min-w-0 grid-cols-3 gap-2">
          <PropertyField label="CPU (核)" className="template-property-field-compact-label">
            <Input aria-label="容器 CPU 配额" type="number" min="0.25" step="0.25" value={selectedNode.cpuLimit ?? 1} onChange={(e) => patch({ cpuLimit: Number(e.target.value) || 1 })} />
          </PropertyField>
          <PropertyField label="内存 (MiB)" className="template-property-field-compact-label">
            <Input aria-label="容器内存配额" type="number" min="64" step="64" value={selectedNode.memoryLimitMb ?? 512} onChange={(e) => patch({ memoryLimitMb: Number(e.target.value) || 512 })} />
          </PropertyField>
          <PropertyField label="磁盘 (GiB)" className="template-property-field-compact-label">
            <Input aria-label="容器磁盘配额" type="number" min="1" max="200" value={selectedNode.diskQuotaGb ?? 10} onChange={(e) => patch({ diskQuotaGb: Number(e.target.value) || 10 })} />
          </PropertyField>
        </div>
        <div className="grid gap-2 pt-1 text-xs">
          <label className="flex items-center gap-2">
            <PropertyCheckbox aria-label="容器高权限模式" className="shrink-0" checked={Boolean(selectedNode.privileged)} onCheckedChange={(c) => patch({ privileged: c === true })} />
            <span className="leading-snug">启用高权限模式（privileged）</span>
          </label>
          {selectedNode.privileged ? <AdminNotice tone="warning">高权限容器无法与其他租户共享宿主机，调度时将自动分配独占容器宿主机运行。</AdminNotice> : null}
        </div>
      </PropertyGroup>

      <NodeIconGroup selectedNode={selectedNode} onUpdateNode={onUpdateNode} readOnly={readOnly} />

      <PropertyGroup title="子网与公网访问" disabled={runtimeExistingNode}>
        <PropertyField label="所属子网 / 交换机">
          <PropertySelect ariaLabel="容器所属子网" value={currentSwitch?.id ?? ''} emptyOptionLabel="请选择交换机子网"
            options={switches.map((sw) => ({ label: `${sw.label} (${sw.cidr})`, value: sw.id }))}
            onValueChange={(id) => { const sw = switches.find((s) => s.id === id); patch({ switchId: sw?.id, zoneKey: sw?.zoneKey ?? selectedNode.zoneKey }); }} />
        </PropertyField>
        <PropertyField label="固定私网 IP" hint={ipError}>
          <Input aria-label="容器固定 IP" placeholder={currentSwitch ? '例如：10.0.0.101' : '请先关联子网'} value={selectedNode.fixedIp} onChange={(e) => patch({ fixedIp: e.target.value.trim() })} />
        </PropertyField>
        <PropertyField label="公网访问 / EIP 绑定">
          <PropertySelect ariaLabel="容器公网访问模式" value={publicAccess.mode}
            options={[
              { label: '仅内网访问', value: 'none' }, { label: '绑定独立 Floating IP（EIP）', value: 'reserved_port_floating_ip' },
              { label: 'HTTP 鉴权反代', value: 'http_proxy' }, { label: 'TCP 端口转发（DNAT）', value: 'tcp_port_forward' },
            ]}
            onValueChange={(value) => {
              const mode = value as NonNullable<ContainerTemplateNode['publicAccess']>['mode'];
              patch({ publicAccess: mode === 'none' ? { mode: 'none' } : { ...publicAccess, mode, containerPort: publicAccess.containerPort ?? ports[0]?.containerPort ?? 80, protocol: publicAccess.protocol ?? 'tcp' } });
            }} />
        </PropertyField>
        {publicAccess.mode !== 'none' ? (
          <PropertyField label="暴露端口">
            <Input aria-label="容器暴露端口" type="number" min="1" max="65535" value={publicAccess.containerPort ?? 80}
              onChange={(e) => patch({ publicAccess: { ...publicAccess, containerPort: Number(e.target.value) || 80 } })} />
          </PropertyField>
        ) : null}
      </PropertyGroup>

      <PropertyGroup title="端口与环境变量" action={
        <Button variant="ghost" type="button" className="template-property-inline-button" disabled={runtimeExistingNode}
          onClick={() => patch({ ports: [...ports, { containerPort: 80, protocol: 'tcp' }] })}>添加端口</Button>
      }>
        {ports.length > 0 ? (
          <div className="grid gap-2">
            {ports.map((port, idx) => (
              <div key={idx} className="template-property-port-row">
                <Input aria-label={`容器端口 ${idx + 1}`} type="number" min="1" max="65535" disabled={runtimeExistingNode} value={port.containerPort}
                  onChange={(e) => patch({ ports: ports.map((item, i) => (i === idx ? { ...item, containerPort: Number(e.target.value) || 80 } : item)) })} />
                <PropertySelect ariaLabel={`容器端口协议 ${idx + 1}`} disabled={runtimeExistingNode} value={port.protocol ?? 'tcp'}
                  options={[{ label: 'TCP', value: 'tcp' }, { label: 'UDP', value: 'udp' }]}
                  onValueChange={(v) => patch({ ports: ports.map((item, i) => (i === idx ? { ...item, protocol: v === 'udp' ? 'udp' : 'tcp' } : item)) })} />
                <Button type="button" variant="outline" size="sm" className="template-property-port-delete shrink-0" disabled={runtimeExistingNode}
                  onClick={() => patch({ ports: ports.filter((_, i) => i !== idx) })}>删除</Button>
              </div>
            ))}
          </div>
        ) : null}
        <PropertyField label="环境变量（每行 KEY=VALUE）">
          <Textarea aria-label="容器环境变量" rows={3} disabled={runtimeExistingNode} className="font-mono text-xs"
            placeholder={'FLAG=flag{demo}\nAPP_PORT=80'} value={rawEnvText}
            onChange={(e) => { setRawEnvText(e.target.value); patch({ env: parseEnvLines(e.target.value) }); }} />
        </PropertyField>
      </PropertyGroup>
    </>
  );
}
