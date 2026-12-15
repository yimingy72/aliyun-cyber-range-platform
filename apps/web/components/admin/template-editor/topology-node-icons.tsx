'use client';

import {
  defaultTopologyNodeIcon,
  normalizeTopologyNodeIcon,
  type TopologyNodeIconKey,
} from '@aliyun-cyber-range/scenario-runtime';

import { Button } from '@/components/ui/button';
import type { TemplateNode, TemplateNodeKind } from '@/lib/scenario-graph';

export type TopologyNodeIconOption = {
  key: TopologyNodeIconKey;
  label: string;
  src: string;
};

export const TOPOLOGY_NODE_ICON_OPTIONS: readonly TopologyNodeIconOption[] = [
  { key: 'server', label: '服务器', src: '/topology-icons/server.svg' },
  { key: 'web', label: 'Web 应用', src: '/topology-icons/web.svg' },
  { key: 'database', label: '数据库', src: '/topology-icons/database.svg' },
  { key: 'firewall', label: '防火墙/WAF', src: '/topology-icons/firewall.svg' },
  { key: 'router', label: '路由器', src: '/topology-icons/router.svg' },
  { key: 'switch', label: '交换机', src: '/topology-icons/switch.svg' },
  { key: 'bastion', label: '跳板机', src: '/topology-icons/bastion.svg' },
  { key: 'honeypot', label: '蜜罐', src: '/topology-icons/honeypot.svg' },
  { key: 'soc', label: 'SOC/监控', src: '/topology-icons/soc.svg' },
  { key: 'domain', label: 'AD 域控', src: '/topology-icons/domain.svg' },
  { key: 'mail', label: '邮件服务', src: '/topology-icons/mail.svg' },
  { key: 'workstation', label: '客户端', src: '/topology-icons/workstation.svg' },
  { key: 'gateway', label: '安全网关', src: '/topology-icons/gateway.svg' },
  { key: 'container', label: '容器服务', src: '/topology-icons/container.svg' },
] as const;

const iconByKey = new Map<TopologyNodeIconKey, TopologyNodeIconOption>(
  TOPOLOGY_NODE_ICON_OPTIONS.map((option) => [option.key, option]),
);

export function resolveTopologyNodeIcon(node: Pick<TemplateNode, 'kind' | 'icon'>): {
  key: TopologyNodeIconKey;
  src: string;
  isCustom: boolean;
} {
  const defaultKey = defaultTopologyNodeIcon(node.kind);
  const customKey = normalizeTopologyNodeIcon(node.icon);
  const key = customKey ?? defaultKey;
  const option = iconByKey.get(key) ?? iconByKey.get(defaultKey)!;
  return {
    key,
    src: option.src,
    isCustom: Boolean(customKey && customKey !== defaultKey),
  };
}

export function TopologyNodeIconPicker({
  kind,
  value,
  disabled = false,
  onChange,
}: {
  kind: TemplateNodeKind;
  value?: TopologyNodeIconKey;
  disabled?: boolean;
  onChange: (nextIcon: TopologyNodeIconKey | undefined) => void;
}) {
  const defaultKey = defaultTopologyNodeIcon(kind);
  const activeKey = normalizeTopologyNodeIcon(value) ?? defaultKey;
  const hasCustom = activeKey !== defaultKey;

  return (
    <div className="topology-icon-picker" role="group" aria-label="节点图标选择">
      {hasCustom && !disabled ? (
        <div className="topology-icon-picker-head">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="topology-icon-picker-reset"
            onClick={() => onChange(undefined)}
          >
            恢复默认
          </Button>
        </div>
      ) : null}
      <div className="topology-icon-picker-grid">
        {TOPOLOGY_NODE_ICON_OPTIONS.map((option) => {
          const selected = option.key === activeKey;
          return (
            <button
              key={option.key}
              type="button"
              disabled={disabled}
              className="topology-icon-option"
              data-selected={selected ? 'true' : 'false'}
              data-icon-key={option.key}
              aria-pressed={selected}
              title={option.label}
              onClick={() => {
                if (disabled) return;
                onChange(option.key === defaultKey ? undefined : option.key);
              }}
            >
              <img alt="" aria-hidden="true" src={option.src} className="topology-icon-option-img" />
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
