'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  createOpenStackPortMapping,
  deleteOpenStackPortMapping,
  fetchOpenStackPortMappings,
} from '@/lib/admin-api';
import type { OpenStackTargetAccessMode, PlatformAccessEntry } from '@/lib/admin-types';
import { AdminDataTableText } from './admin-data-table';
import { AdminDialog } from './admin-dialog';
import { AdminNotice } from './admin-notice';

export function isPlatformPortMappingMode(
  target?: { targetAccessMode?: OpenStackTargetAccessMode | null; accessMode?: OpenStackTargetAccessMode | null } | null,
): boolean {
  return target?.targetAccessMode === 'platform_port_mapping' || target?.accessMode === 'platform_port_mapping';
}

export function formatPlatformAccessBadgeTag(entry: PlatformAccessEntry): string {
  const rawLabel = entry.label?.trim() || '';
  if (entry.resourceType === 'single_container') {
    return 'TCP';
  }
  if (/^(SSH|RDP)$/i.test(rawLabel)) {
    return rawLabel.toUpperCase();
  }
  const tcpPortMatch = /^TCP\s*:(\d+)$/i.exec(rawLabel);
  if (tcpPortMatch) {
    return `:${tcpPortMatch[1]}`;
  }
  if (rawLabel) {
    return rawLabel;
  }
  if (entry.targetPort === 22) return 'SSH';
  if (entry.targetPort === 3389) return 'RDP';
  return `:${entry.targetPort}`;
}

export function formatPlatformAccessDisplay(entry: PlatformAccessEntry): string {
  const tag = formatPlatformAccessBadgeTag(entry);
  return `${entry.accessAddress} (${tag})`;
}

export function formatPlatformAccessTooltip(entries: readonly PlatformAccessEntry[]): string {
  return entries
    .map((entry) => {
      const label = entry.label?.trim() || `TCP :${entry.targetPort}`;
      return `${label} · ${entry.accessAddress} → :${entry.targetPort}`;
    })
    .join('\n');
}

const FORBIDDEN_HOST_MANAGEMENT_PORTS = new Set([2375, 2376]);

export function parseExtraMappedPortsInput(raw: string): { ports: number[]; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ports: [], error: null };
  }
  const tokens = trimmed
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) {
      return { ports: [], error: `额外映射端口 “${token}” 无效，请填写 1-65535 的整数端口。` };
    }
    const port = Number.parseInt(token, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ports: [], error: `额外映射端口 ${token} 超出范围（1-65535）。` };
    }
    if (FORBIDDEN_HOST_MANAGEMENT_PORTS.has(port)) {
      return { ports: [], error: `禁止映射宿主机管理端口（${port}）。` };
    }
    if (!seen.has(port)) {
      seen.add(port);
      unique.push(port);
    }
  }
  if (unique.length > 5) {
    return { ports: [], error: '单个实例最多允许指定 5 个额外映射端口。' };
  }
  return { ports: unique, error: null };
}

export function isDefaultManagementMapping(entry: PlatformAccessEntry, isWindowsHint = false): boolean {
  const defaultPort = isWindowsHint ? 3389 : 22;
  if (entry.targetPort === defaultPort) return true;
  const upper = entry.label?.trim().toUpperCase();
  return upper === 'SSH' || upper === 'RDP';
}

export function CopyAddressButton({
  value,
  ariaLabel,
}: {
  value: string;
  ariaLabel?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  async function handleCopy() {
    if (!value.trim() || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(value.trim());
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1600);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  return (
    <Button
      aria-label={ariaLabel ?? `复制访问入口 ${value}`}
      className={`shrink-0 transition-colors ${copied ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'hover:bg-accent hover:text-accent-foreground'}`}
      onClick={() => void handleCopy()}
      size="icon-xs"
      title={copied ? `已复制 ${value}` : `复制 ${value}`}
      type="button"
      variant="ghost"
    >
      {copied ? <Check aria-hidden="true" className="size-3" /> : <Copy aria-hidden="true" className="size-3" />}
    </Button>
  );
}

export function PlatformMappedEntryCell({
  entries,
  emptyText = '暂无',
  showAll = false,
  compactAddressOnly = false,
}: {
  entries?: readonly PlatformAccessEntry[] | null;
  emptyText?: string;
  showAll?: boolean;
  compactAddressOnly?: boolean;
}) {
  const list = entries ?? [];
  if (list.length === 0) {
    return <span className="text-muted-foreground">{emptyText}</span>;
  }

  if (showAll) {
    return (
      <TooltipProvider>
        <div className="flex min-w-0 flex-col gap-0.5" data-slot="platform-mapped-entries">
          {list.map((entry) => {
            const text = compactAddressOnly ? entry.accessAddress : formatPlatformAccessDisplay(entry);
            const tooltip = `${entry.label || `TCP :${entry.targetPort}`} · ${entry.accessAddress} → :${entry.targetPort}`;
            return (
              <div key={entry.id} className="flex min-w-0 items-center gap-0.5 whitespace-nowrap">
                <AdminDataTableText className="min-w-0 font-mono text-xs" tooltipContent={tooltip}>
                  {text}
                </AdminDataTableText>
                <CopyAddressButton value={entry.accessAddress} ariaLabel={`复制访问入口 ${entry.accessAddress}`} />
              </div>
            );
          })}
        </div>
      </TooltipProvider>
    );
  }

  const primary = list[0]!;
  const extraCount = list.length - 1;
  const primaryText = compactAddressOnly ? primary.accessAddress : formatPlatformAccessDisplay(primary);
  const tooltip = formatPlatformAccessTooltip(list);

  return (
    <TooltipProvider>
      <div className="flex min-w-0 items-center gap-0.5 whitespace-nowrap" data-slot="platform-mapped-entry">
        <AdminDataTableText className="min-w-0 font-mono" tooltipContent={tooltip}>
          {primaryText}
        </AdminDataTableText>
        {extraCount > 0 ? (
          <Badge
            variant="outline"
            className="h-4 shrink-0 px-1 font-mono text-[10px] font-medium"
            title={tooltip}
          >
            +{extraCount}
          </Badge>
        ) : null}
        <CopyAddressButton value={primary.accessAddress} ariaLabel={`复制访问入口 ${primary.accessAddress}`} />
      </div>
    </TooltipProvider>
  );
}

export function ManagePortMappingsDialog({
  apiBaseUrl,
  token,
  resourceId,
  resourceType = 'single_vm',
  nodeKey,
  instanceName,
  isWindows = false,
  canControl = true,
  initialEntries,
  onClose,
  onChanged,
}: {
  apiBaseUrl: string;
  token: string;
  resourceId: string;
  resourceType?: 'single_vm' | 'range_vm';
  nodeKey?: string;
  instanceName: string;
  isWindows?: boolean;
  canControl?: boolean;
  initialEntries?: readonly PlatformAccessEntry[];
  onClose: () => void;
  onChanged?: () => void;
}) {
  const [entries, setEntries] = useState<PlatformAccessEntry[]>(() => [...(initialEntries ?? [])]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [targetPortInput, setTargetPortInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetchOpenStackPortMappings(apiBaseUrl, token, { resourceType, resourceId })
      .then((res) => {
        if (!active) return;
        const filtered = nodeKey
          ? res.items.filter((item) => !item.nodeKey || item.nodeKey === nodeKey)
          : res.items;
        setEntries(filtered);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : '加载端口映射失败。');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [apiBaseUrl, nodeKey, resourceId, resourceType, token]);

  async function handleAdd(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || !canControl) return;
    const trimmedPort = targetPortInput.trim();
    if (!/^\d+$/.test(trimmedPort)) {
      setError('目标端口必须是 1-65535 的纯整数。');
      return;
    }
    const portNum = Number.parseInt(trimmedPort, 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setError('目标端口必须是 1-65535 的整数。');
      return;
    }
    if (FORBIDDEN_HOST_MANAGEMENT_PORTS.has(portNum)) {
      setError(`禁止映射宿主机管理端口（${portNum}）。`);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await createOpenStackPortMapping(apiBaseUrl, token, {
        resourceType,
        resourceId,
        ...(nodeKey ? { nodeKey } : {}),
        targetPort: portNum,
        ...(labelInput.trim() ? { label: labelInput.trim() } : {}),
      });
      setEntries((prev) => {
        const exists = prev.some((item) => item.id === created.id);
        return exists ? prev.map((item) => (item.id === created.id ? created : item)) : [...prev, created];
      });
      setTargetPortInput('');
      setLabelInput('');
      onChanged?.();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '添加端口映射失败。');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDelete(entry: PlatformAccessEntry) {
    if (deletingId || !canControl) return;
    setDeletingId(entry.id);
    setError(null);
    try {
      await deleteOpenStackPortMapping(apiBaseUrl, token, entry.id);
      setEntries((prev) => prev.filter((item) => item.id !== entry.id));
      onChanged?.();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '删除端口映射失败。');
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <AdminDialog
      open
      size="compact"
      title={`管理端口映射 · ${instanceName}`}
      pending={submitting || Boolean(deletingId)}
      onOpenChange={(open) => {
        if (!open && !submitting && !deletingId) onClose();
      }}
      footer={
        <Button type="button" variant="outline" disabled={submitting || Boolean(deletingId)} onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="grid gap-3">
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}

        <div className="overflow-hidden rounded-[var(--radius)] border border-border bg-card">
          {loading && entries.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">正在加载端口映射…</div>
          ) : entries.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">暂无活跃端口映射</div>
          ) : (
            <ul className="divide-y divide-border" aria-label="当前端口映射列表">
              {entries.map((entry) => {
                const isDefault = isDefaultManagementMapping(entry, isWindows);
                return (
                  <li key={entry.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Badge variant={isDefault ? 'secondary' : 'outline'} className="shrink-0 font-normal">
                        {formatPlatformAccessBadgeTag(entry)}
                      </Badge>
                      <span className="min-w-0 truncate font-mono text-foreground" title={entry.accessAddress}>
                        {entry.accessAddress}
                      </span>
                      <span className="shrink-0 font-mono text-muted-foreground">→ :{entry.targetPort}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <CopyAddressButton value={entry.accessAddress} ariaLabel={`复制映射地址 ${entry.accessAddress}`} />
                      {isDefault ? (
                        <span className="px-1.5 text-[11px] text-muted-foreground">默认</span>
                      ) : canControl ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          className="text-destructive hover:text-destructive"
                          aria-label={`删除端口映射 ${entry.accessAddress}`}
                          disabled={deletingId === entry.id || submitting}
                          onClick={() => void handleDelete(entry)}
                        >
                          <Trash2 aria-hidden="true" className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {canControl ? (
          <form className="grid gap-2 border-t border-border/60 pt-3 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto] sm:items-end" onSubmit={(e) => void handleAdd(e)}>
            <div className="grid gap-1">
              <Label htmlFor="pm-target-port" className="text-xs">目标端口</Label>
              <Input
                id="pm-target-port"
                type="text"
                inputMode="numeric"
                required
                disabled={submitting}
                placeholder="8080"
                value={targetPortInput}
                onChange={(e) => setTargetPortInput(e.target.value)}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="pm-label" className="text-xs">备注标签（可选）</Label>
              <Input
                id="pm-label"
                maxLength={80}
                disabled={submitting}
                placeholder="例如：Web"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
              />
            </div>
            <Button type="submit" size="sm" disabled={submitting || !targetPortInput.trim()}>
              <Plus aria-hidden="true" className="size-3.5" />
              {submitting ? '添加中…' : '添加映射'}
            </Button>
          </form>
        ) : null}
      </div>
    </AdminDialog>
  );
}
