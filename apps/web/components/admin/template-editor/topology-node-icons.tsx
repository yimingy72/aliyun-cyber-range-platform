'use client';

import { defaultTopologyNodeIcon, normalizeTopologyNodeIcon, type TopologyNodeIconKey } from '@aliyun-cyber-range/scenario-runtime';
import { Button } from '@/components/ui/button';
import type { TemplateNode, TemplateNodeKind } from '@/lib/scenario-graph';

export type TopologyNodeIconOption = { key: TopologyNodeIconKey; label: string; src: string };

const ICON_ENTRIES: ReadonlyArray<readonly [TopologyNodeIconKey, string]> = [
  ['server', '服务器'], ['web', 'Web应用'], ['database', '数据库'], ['firewall', '防火墙'],
  ['router', '路由器'], ['switch', '交换机'], ['bastion', '跳板机'], ['honeypot', '蜜罐'],
  ['soc', 'SOC监控'], ['domain', 'AD域控'], ['mail', '邮件'], ['workstation', '客户端'],
  ['gateway', '安全网关'], ['container', '容器'],
];

export const TOPOLOGY_NODE_ICON_OPTIONS: readonly TopologyNodeIconOption[] = ICON_ENTRIES.map(
  ([key, label]) => ({ key, label, src: `/topology-icons/${key}.svg` }),
);

const iconByKey = new Map(TOPOLOGY_NODE_ICON_OPTIONS.map((option) => [option.key, option]));

export function resolveTopologyNodeIcon(node: Pick<TemplateNode, 'kind' | 'icon'>) {
  const defaultKey = defaultTopologyNodeIcon(node.kind);
  const customKey = normalizeTopologyNodeIcon(node.icon);
  const key = customKey ?? defaultKey;
  const option = iconByKey.get(key) ?? iconByKey.get(defaultKey)!;
  return { key, src: option.src, isCustom: Boolean(customKey && customKey !== defaultKey) };
}

export function TopologyNodeIconPicker({ kind, value, disabled = false, onChange }: {
  kind: TemplateNodeKind; value?: TopologyNodeIconKey; disabled?: boolean;
  onChange: (nextIcon: TopologyNodeIconKey | undefined) => void;
}) {
  const defaultKey = defaultTopologyNodeIcon(kind);
  const activeKey = normalizeTopologyNodeIcon(value) ?? defaultKey;
  return (
    <div className="topology-icon-picker" role="group" aria-label="节点图标选择">
      {activeKey !== defaultKey && !disabled ? (
        <div className="topology-icon-picker-head">
          <Button type="button" variant="ghost" size="sm" className="topology-icon-picker-reset" onClick={() => onChange(undefined)}>恢复默认</Button>
        </div>
      ) : null}
      <div className="topology-icon-picker-grid">
        {TOPOLOGY_NODE_ICON_OPTIONS.map((option) => {
          const selected = option.key === activeKey;
          return (
            <button key={option.key} type="button" disabled={disabled} className="topology-icon-option"
              data-selected={selected ? 'true' : 'false'} data-icon-key={option.key} aria-pressed={selected} title={option.label}
              onClick={() => { if (!disabled) onChange(option.key === defaultKey ? undefined : option.key); }}>
              <img alt="" aria-hidden="true" src={option.src} className="topology-icon-option-img" />
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
