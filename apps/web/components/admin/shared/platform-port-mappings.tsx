'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Plus, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createOpenStackPortMapping, deleteOpenStackPortMapping, fetchOpenStackPortMappings } from '@/lib/admin-api';
import type { OpenStackTargetAccessMode, PlatformAccessEntry } from '@/lib/admin-types';
import { getErrorMessage, useClipboardCopy } from '@/lib/ui-utils';
import { AdminDataTableText } from './admin-data-table';
import { AdminDialog } from './admin-dialog';
import { AdminNotice } from './admin-notice';
import { AdminTextField } from './form-fields';

export const isPlatformPortMappingMode = (
  target?: { targetAccessMode?: OpenStackTargetAccessMode | null; accessMode?: OpenStackTargetAccessMode | null } | null,
) => target?.targetAccessMode === 'platform_port_mapping' || target?.accessMode === 'platform_port_mapping';

export function formatPlatformAccessBadgeTag(entry: PlatformAccessEntry): string {
  const rawLabel = entry.label?.trim() || '';
  if (entry.resourceType === 'single_container') return 'TCP';
  if (/^(SSH|RDP)$/i.test(rawLabel)) return rawLabel.toUpperCase();
  const tcpPortMatch = /^TCP\s*:(\d+)$/i.exec(rawLabel);
  if (tcpPortMatch) return `:${tcpPortMatch[1]}`;
  if (rawLabel) return rawLabel;
  return entry.targetPort === 22 ? 'SSH' : entry.targetPort === 3389 ? 'RDP' : `:${entry.targetPort}`;
}

export const formatPlatformAccessDisplay = (entry: PlatformAccessEntry) =>
  `${entry.accessAddress} (${formatPlatformAccessBadgeTag(entry)})`;

export const formatPlatformAccessTooltip = (entries: readonly PlatformAccessEntry[]) =>
  entries.map((e) => `${e.label?.trim() || `TCP :${e.targetPort}`} · ${e.accessAddress} → :${e.targetPort}`).join('\n');

const FORBIDDEN_HOST_MANAGEMENT_PORTS = new Set([2375, 2376]);

function parseSinglePort(token: string, fieldPrefix: string): { port?: number; error?: string } {
  if (!/^\d+$/.test(token)) {
    return { error: `${fieldPrefix} “${token}” 无效，请填写 1-65535 的整数端口。` };
  }
  const port = Number.parseInt(token, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: `${fieldPrefix} ${token} 超出范围（1-65535）。` };
  }
  if (FORBIDDEN_HOST_MANAGEMENT_PORTS.has(port)) {
    return { error: `禁止映射宿主机管理端口（${port}）。` };
  }
  return { port };
}

export function parseExtraMappedPortsInput(raw: string): { ports: number[]; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { ports: [], error: null };
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const token of trimmed
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)) {
    const parsed = parseSinglePort(token, '额外映射端口');
    if (parsed.error || parsed.port === undefined) {
      return { ports: [], error: parsed.error ?? '无效端口。' };
    }
    if (!seen.has(parsed.port)) {
      seen.add(parsed.port);
      unique.push(parsed.port);
    }
  }
  return unique.length > 5
    ? { ports: [], error: '单个实例最多允许指定 5 个额外映射端口。' }
    : { ports: unique, error: null };
}

export function isDefaultManagementMapping(entry: PlatformAccessEntry, isWindowsHint = false): boolean {
  const upper = entry.label?.trim().toUpperCase();
  return entry.targetPort === (isWindowsHint ? 3389 : 22) || upper === 'SSH' || upper === 'RDP';
}

export function CopyAddressButton({ value, ariaLabel }: { value: string; ariaLabel?: string }) {
  const { isCopied, copy } = useClipboardCopy(1600);
  const copied = isCopied();
  return (
    <Button
      aria-label={ariaLabel ?? `复制访问入口 ${value}`}
      size="icon-xs"
      type="button"
      variant="ghost"
      title={copied ? `已复制 ${value}` : `复制 ${value}`}
      className={`shrink-0 transition-colors ${
        copied ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'hover:bg-accent hover:text-accent-foreground'
      }`}
      onClick={() => {
        if (value.trim() && typeof navigator.clipboard?.writeText === 'function') {
          void copy(value.trim());
        }
      }}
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
  if (list.length === 0) return <span className="text-muted-foreground">{emptyText}</span>;

  const renderEntry = (entry: PlatformAccessEntry, tooltip: string, extraCount: number) => (
    <div
      key={entry.id}
      className="flex min-w-0 items-center gap-0.5 whitespace-nowrap"
      data-slot={showAll ? undefined : 'platform-mapped-entry'}
    >
      <AdminDataTableText className={showAll ? 'min-w-0 font-mono text-xs' : 'min-w-0 font-mono'} tooltipContent={tooltip}>
        {compactAddressOnly ? entry.accessAddress : formatPlatformAccessDisplay(entry)}
      </AdminDataTableText>
      {extraCount > 0 ? (
        <Badge variant="outline" className="h-4 shrink-0 px-1 font-mono text-[10px] font-medium" title={tooltip}>
          +{extraCount}
        </Badge>
      ) : null}
      <CopyAddressButton value={entry.accessAddress} ariaLabel={`复制访问入口 ${entry.accessAddress}`} />
    </div>
  );

  return (
    <TooltipProvider>
      {showAll ? (
        <div className="flex min-w-0 flex-col gap-0.5" data-slot="platform-mapped-entries">
          {list.map((entry) => renderEntry(entry, formatPlatformAccessTooltip([entry]), 0))}
        </div>
      ) : (
        renderEntry(list[0]!, formatPlatformAccessTooltip(list), list.length - 1)
      )}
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
        if (active) {
          setEntries(nodeKey ? res.items.filter((item) => !item.nodeKey || item.nodeKey === nodeKey) : res.items);
        }
      })
      .catch((err: unknown) => {
        if (active) setError(getErrorMessage(err, '加载端口映射失败。'));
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
    const parsed = parseSinglePort(targetPortInput.trim(), '目标端口');
    if (parsed.error || parsed.port === undefined) {
      setError(parsed.error ?? '目标端口必须是 1-65535 的整数。');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const created = await createOpenStackPortMapping(apiBaseUrl, token, {
        resourceType,
        resourceId,
        ...(nodeKey ? { nodeKey } : {}),
        targetPort: parsed.port,
        ...(labelInput.trim() ? { label: labelInput.trim() } : {}),
      });
      setEntries((prev) =>
        prev.some((item) => item.id === created.id)
          ? prev.map((item) => (item.id === created.id ? created : item))
          : [...prev, created],
      );
      setTargetPortInput('');
      setLabelInput('');
      onChanged?.();
    } catch (err: unknown) {
      setError(getErrorMessage(err, '添加端口映射失败。'));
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
      setError(getErrorMessage(err, '删除端口映射失败。'));
    } finally {
      setDeletingId(null);
    }
  }

  const busy = submitting || Boolean(deletingId);
  return (
    <AdminDialog
      open
      size="compact"
      title={`管理端口映射 · ${instanceName}`}
      pending={busy}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      footer={
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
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
          <form
            className="grid gap-2 border-t border-border/60 pt-3 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto] sm:items-end"
            onSubmit={(e) => void handleAdd(e)}
          >
            <AdminTextField
              compact
              id="pm-target-port"
              label="目标端口"
              type="text"
              inputMode="numeric"
              required
              disabled={submitting}
              placeholder="8080"
              value={targetPortInput}
              onChange={setTargetPortInput}
            />
            <AdminTextField
              compact
              id="pm-label"
              label="备注标签（可选）"
              maxLength={80}
              disabled={submitting}
              placeholder="例如：Web"
              value={labelInput}
              onChange={setLabelInput}
            />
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
