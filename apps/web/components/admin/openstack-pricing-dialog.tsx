'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { createOpenStackPricingVersion, fetchOpenStackFlavors, fetchOpenStackPricing } from '@/lib/admin-api';
import { formatAdminDateTime } from '@/lib/admin-screen';
import { sortOpenStackFlavors } from '@/lib/openstack-flavors';
import { getErrorMessage } from '@/lib/ui-utils';
import type {
  CloudAccountContext,
  OpenStackDiscoveryPayload,
  OpenStackPricingListResponse,
  OpenStackPricingVersion,
} from '@/lib/admin-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminTextField, LabeledSelectField } from './shared/form-fields';
import { useLatestRef, useMountedRef } from './shared/use-async-helpers';

type PricingDraft = {
  currency: string;
  effectiveAt: string;
  note: string;
  defaultVcpuHourlyPrice: string;
  defaultMemoryGbHourlyPrice: string;
  cinderGbHourlyPrice: string;
  floatingIpHourlyPrice: string;
  swiftGbMonthlyPrice: string;
  containerPricingMode: 'host_share' | 'quota';
  containerCpuHourlyPrice: string;
  containerMemoryGbHourlyPrice: string;
  containerHostHourlyPrice: string;
  chargeComputeWhenStopped: boolean;
  flavorPrices: Record<string, string>;
};

const BASE_PRICE_FIELDS = [
  { key: 'defaultVcpuHourlyPrice', id: 'pricing-default-vcpu', label: '默认每 vCPU 单价（元/小时）', required: true },
  { key: 'defaultMemoryGbHourlyPrice', id: 'pricing-default-mem', label: '默认每 GB 内存单价（元/小时）', required: true },
  { key: 'cinderGbHourlyPrice', id: 'pricing-cinder', label: 'Cinder 云盘单价（元/GB·小时）', required: true },
  { key: 'floatingIpHourlyPrice', id: 'pricing-fip', label: 'Floating IP 单价（元/小时）', required: true },
  { key: 'swiftGbMonthlyPrice', id: 'pricing-swift', label: 'Swift 对象存储单价（元/GB·月）', required: true },
] as const;

const QUOTA_PRICE_FIELDS = [
  { key: 'containerCpuHourlyPrice', id: 'pricing-ctr-cpu', label: '容器每核 CPU 单价（元/小时）' },
  { key: 'containerMemoryGbHourlyPrice', id: 'pricing-ctr-mem', label: '容器每 GB 内存单价（元/小时）' },
] as const;

function createDraftFromVersion(
  version: OpenStackPricingVersion | null,
  flavors: OpenStackDiscoveryPayload['flavors'],
): PricingDraft {
  const flavorPrices: Record<string, string> = {};
  for (const flavor of sortOpenStackFlavors(Array.isArray(flavors) ? flavors : [])) {
    flavorPrices[flavor.name] = version?.flavorPricesJson?.[flavor.name] ?? '';
  }
  if (version?.flavorPricesJson) {
    for (const [key, value] of Object.entries(version.flavorPricesJson)) {
      if (!(key in flavorPrices)) flavorPrices[key] = value;
    }
  }
  return {
    currency: version?.currency ?? 'CNY',
    effectiveAt: '',
    note: '',
    defaultVcpuHourlyPrice: version?.defaultVcpuHourlyPrice ?? '0.08',
    defaultMemoryGbHourlyPrice: version?.defaultMemoryGbHourlyPrice ?? '0.04',
    cinderGbHourlyPrice: version?.cinderGbHourlyPrice ?? '0.001',
    floatingIpHourlyPrice: version?.floatingIpHourlyPrice ?? '0.05',
    swiftGbMonthlyPrice: version?.swiftGbMonthlyPrice ?? '0.12',
    containerPricingMode: version?.containerPricingMode ?? 'host_share',
    containerCpuHourlyPrice: version?.containerCpuHourlyPrice ?? '0.05',
    containerMemoryGbHourlyPrice: version?.containerMemoryGbHourlyPrice ?? '0.025',
    containerHostHourlyPrice: version?.containerHostHourlyPrice ?? '0.40',
    chargeComputeWhenStopped: version?.chargeComputeWhenStopped ?? true,
    flavorPrices,
  };
}

export function OpenStackPricingDialog({
  apiBaseUrl,
  token,
  workspaceId,
  activeContext,
  open,
  onOpenChange,
  onSaved,
}: {
  apiBaseUrl: string;
  token: string;
  workspaceId: string | null;
  activeContext?: CloudAccountContext | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const [data, setData] = useState<OpenStackPricingListResponse | null>(null);
  const [flavors, setFlavors] = useState<OpenStackDiscoveryPayload['flavors']>([]);
  const [draft, setDraft] = useState<PricingDraft>(() => createDraftFromVersion(null, []));
  const [customFlavorName, setCustomFlavorName] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const tokenRef = useLatestRef(token);
  const mountedRef = useMountedRef();
  const loadSeqRef = useRef(0);

  async function loadAll() {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const activeToken = tokenRef.current;
      const [pricingRes, flavorRes] = await Promise.all([
        fetchOpenStackPricing(apiBaseUrl, activeToken, workspaceId),
        activeContext?.id
          ? fetchOpenStackFlavors(apiBaseUrl, activeToken, activeContext.id, activeContext.regionId).catch(() => [])
          : Promise.resolve([]),
      ]);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const sortedFlavors = sortOpenStackFlavors(flavorRes);
      setData(pricingRes);
      setFlavors(sortedFlavors);
      setDraft(createDraftFromVersion(pricingRes.currentVersion, sortedFlavors));
    } catch (failure) {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setError(getErrorMessage(failure, '加载 OpenStack 单价配置失败。'));
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }

  useEffect(() => {
    if (!open) return;
    void loadAll();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [open, apiBaseUrl, workspaceId, activeContext?.id]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving || loading) return;
    setSaving(true);
    setError('');
    try {
      const flavorPricesJson: Record<string, string> = {};
      for (const [name, price] of Object.entries(draft.flavorPrices)) {
        if (name.trim() && price.trim() !== '') {
          flavorPricesJson[name.trim()] = price.trim();
        }
      }
      const numOrZero = (value: string) => value.trim() || '0';
      await createOpenStackPricingVersion(
        apiBaseUrl,
        tokenRef.current,
        {
          currency: draft.currency.trim() || 'CNY',
          effectiveAt: draft.effectiveAt.trim() ? new Date(draft.effectiveAt.trim()).toISOString() : undefined,
          note: draft.note.trim() || undefined,
          flavorPricesJson,
          defaultVcpuHourlyPrice: numOrZero(draft.defaultVcpuHourlyPrice),
          defaultMemoryGbHourlyPrice: numOrZero(draft.defaultMemoryGbHourlyPrice),
          cinderGbHourlyPrice: numOrZero(draft.cinderGbHourlyPrice),
          floatingIpHourlyPrice: numOrZero(draft.floatingIpHourlyPrice),
          swiftGbMonthlyPrice: numOrZero(draft.swiftGbMonthlyPrice),
          containerPricingMode: draft.containerPricingMode,
          containerCpuHourlyPrice: numOrZero(draft.containerCpuHourlyPrice),
          containerMemoryGbHourlyPrice: numOrZero(draft.containerMemoryGbHourlyPrice),
          containerHostHourlyPrice: numOrZero(draft.containerHostHourlyPrice),
          chargeComputeWhenStopped: draft.chargeComputeWhenStopped,
        },
        workspaceId,
      );
      onSaved();
      onOpenChange(false);
    } catch (failure) {
      setError(getErrorMessage(failure, '保存单价版本失败。'));
    } finally {
      setSaving(false);
    }
  }

  function addCustomFlavor() {
    const key = customFlavorName.trim();
    if (!key) return;
    setDraft((prev) => ({
      ...prev,
      flavorPrices: { ...prev.flavorPrices, [key]: prev.flavorPrices[key] ?? '' },
    }));
    setCustomFlavorName('');
  }

  const flavorOrderMap = new Map(sortOpenStackFlavors(flavors).map((flavor, index) => [flavor.name, index]));
  const flavorNames = Object.keys(draft.flavorPrices).sort((left, right) => {
    const leftIndex = flavorOrderMap.get(left);
    const rightIndex = flavorOrderMap.get(right);
    if (leftIndex !== undefined && rightIndex !== undefined) return leftIndex - rightIndex;
    if (leftIndex !== undefined) return -1;
    if (rightIndex !== undefined) return 1;
    return left.localeCompare(right);
  });

  return (
    <AdminDialog
      open={open}
      size="wide"
      className="h-[min(46rem,calc(100dvh-4rem))]"
      title="OpenStack 内部估算单价配置"
      description="仅对生效时间后的费用生效。"
      pending={saving}
      onOpenChange={(next) => {
        if (!next && !saving) onOpenChange(false);
      }}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form="openstack-pricing-form" disabled={saving || loading}>
            {saving ? '保存中…' : '发布新价格版本'}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-border/70 bg-muted/20 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">内部估算</Badge>
            {data?.currentVersion ? (
              <span>
                当前生效：<strong>v{data.currentVersion.version}</strong>（{formatAdminDateTime(data.currentVersion.effectiveAt)} 起）
              </span>
            ) : (
              <span className="text-amber-700">未配置单价</span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {data && data.versions.length > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="px-1.5"
                onClick={() => setShowHistory((prev) => !prev)}
              >
                {showHistory ? '隐藏历史版本' : `历史版本（${data.versions.length}）`}
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="刷新单价与规格"
              disabled={loading}
              onClick={() => void loadAll()}
            >
              <RefreshCw aria-hidden="true" className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
            </Button>
          </div>
        </div>

        {showHistory && data?.versions.length ? (
          <ul className="grid max-h-36 gap-1.5 overflow-y-auto rounded-[var(--radius)] border border-border/70 p-2 text-xs">
            {data.versions.map((ver) => (
              <li
                key={ver.id}
                className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 pb-1 last:border-b-0 last:pb-0"
              >
                <div>
                  <strong>v{ver.version}</strong> · 生效时间 {formatAdminDateTime(ver.effectiveAt)}
                  {ver.note ? <span className="ml-2 text-muted-foreground">{ver.note}</span> : null}
                </div>
                <span className="font-mono text-muted-foreground">
                  vCPU ¥{ver.defaultVcpuHourlyPrice}/h · 内存 ¥{ver.defaultMemoryGbHourlyPrice}/GB·h ·{' '}
                  {ver.containerPricingMode === 'host_share' ? '容器按宿主机分摊' : '容器按配额'}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {loading ? (
          <p className="text-sm text-muted-foreground">正在加载单价配置…</p>
        ) : (
          <form id="openstack-pricing-form" className="grid gap-3" onSubmit={(e) => void handleSubmit(e)}>
            <div className="grid gap-3 sm:grid-cols-2">
              {BASE_PRICE_FIELDS.map(({ key, id, label, required }) => (
                <AdminTextField
                  key={key}
                  compact
                  id={id}
                  label={label}
                  type="number"
                  step="0.0001"
                  min="0"
                  required={required}
                  value={draft[key]}
                  onChange={(val) => setDraft((prev) => ({ ...prev, [key]: val }))}
                />
              ))}
              <LabeledSelectField
                compact
                id="pricing-container-mode"
                label="容器计价模式"
                ariaLabel="容器计价模式"
                value={draft.containerPricingMode}
                options={[
                  { label: '按容器宿主机分摊', value: 'host_share' },
                  { label: '按容器配额计费', value: 'quota' },
                ]}
                onValueChange={(value) =>
                  setDraft((prev) => ({
                    ...prev,
                    containerPricingMode: value === 'quota' ? 'quota' : 'host_share',
                  }))
                }
              />
              {draft.containerPricingMode === 'host_share' ? (
                <AdminTextField
                  compact
                  id="pricing-ctr-host"
                  label="容器宿主机单价（元/小时）"
                  className="sm:col-span-2"
                  type="number"
                  step="0.0001"
                  min="0"
                  value={draft.containerHostHourlyPrice}
                  onChange={(val) => setDraft((prev) => ({ ...prev, containerHostHourlyPrice: val }))}
                />
              ) : (
                QUOTA_PRICE_FIELDS.map(({ key, id, label }) => (
                  <AdminTextField
                    key={key}
                    compact
                    id={id}
                    label={label}
                    type="number"
                    step="0.0001"
                    min="0"
                    value={draft[key]}
                    onChange={(val) => setDraft((prev) => ({ ...prev, [key]: val }))}
                  />
                ))
              )}
            </div>

            <div className="grid gap-2 rounded-[var(--radius)] border border-border/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium">Flavor 规格单价（元/小时，留空按默认 vCPU/内存换算）</span>
                <div className="flex items-center gap-1.5">
                  <Input
                    aria-label="添加自定义 Flavor 名称"
                    className="h-8 w-40 text-xs"
                    placeholder="自定义 Flavor 名称"
                    value={customFlavorName}
                    onChange={(e) => setCustomFlavorName(e.target.value)}
                  />
                  <Button type="button" size="sm" variant="outline" onClick={addCustomFlavor}>
                    <Plus aria-hidden="true" className="size-3.5" />
                    添加
                  </Button>
                </div>
              </div>
              {flavorNames.length > 0 ? (
                <div className="grid max-h-40 gap-2 overflow-y-auto sm:grid-cols-2">
                  {flavorNames.map((name) => {
                    const meta = flavors.find((flavor) => flavor.name === name);
                    const suffix =
                      meta && Number.isFinite(meta.ram)
                        ? ` (${meta.vcpus}C/${Math.max(1, Math.round(meta.ram / 1024))}G)`
                        : '';
                    return (
                      <AdminTextField
                        key={name}
                        compact
                        id={`flavor-price-${name}`}
                        label={`${name}${suffix}`}
                        type="number"
                        step="0.0001"
                        min="0"
                        placeholder="留空按默认换算"
                        value={draft.flavorPrices[name] ?? ''}
                        onChange={(val) =>
                          setDraft((prev) => ({
                            ...prev,
                            flavorPrices: { ...prev.flavorPrices, [name]: val },
                          }))
                        }
                      />
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">暂未获取到规格列表，可手动添加。</p>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <AdminTextField
                compact
                id="pricing-effective-at"
                label="生效时间（留空立即生效）"
                type="datetime-local"
                value={draft.effectiveAt}
                onChange={(effectiveAt) => setDraft((prev) => ({ ...prev, effectiveAt }))}
              />
              <AdminTextField
                compact
                id="pricing-note"
                label="调价说明（可选）"
                placeholder="例如：2026 秋季学期内部核算单价"
                value={draft.note}
                onChange={(note) => setDraft((prev) => ({ ...prev, note }))}
              />
            </div>

            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={draft.chargeComputeWhenStopped}
                onChange={(e) => setDraft((prev) => ({ ...prev, chargeComputeWhenStopped: e.target.checked }))}
              />
              <span>停机（os-stop）期间继续计费（搁置不计费）</span>
            </label>
          </form>
        )}

        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
      </div>
    </AdminDialog>
  );
}
