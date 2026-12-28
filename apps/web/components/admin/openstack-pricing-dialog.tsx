'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Plus, RefreshCw } from 'lucide-react';
import { createOpenStackPricingVersion, fetchOpenStackFlavors, fetchOpenStackPricing } from '@/lib/admin-api';
import { formatAdminDateTime } from '@/lib/admin-screen';
import { sortOpenStackFlavors } from '@/lib/openstack-flavors';
import type {
  CloudAccountContext,
  OpenStackDiscoveryPayload,
  OpenStackPricingListResponse,
  OpenStackPricingVersion,
} from '@/lib/admin-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminSelectField } from './shared/admin-select-field';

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

function createDraftFromVersion(
  version: OpenStackPricingVersion | null,
  flavors: OpenStackDiscoveryPayload['flavors'],
): PricingDraft {
  const sortedFlavors = sortOpenStackFlavors(Array.isArray(flavors) ? flavors : []);
  const flavorPrices: Record<string, string> = {};
  for (const flavor of sortedFlavors) {
    flavorPrices[flavor.name] = version?.flavorPricesJson?.[flavor.name] ?? '';
  }
  if (version?.flavorPricesJson) {
    for (const [key, value] of Object.entries(version.flavorPricesJson)) {
      if (!(key in flavorPrices)) {
        flavorPrices[key] = value;
      }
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
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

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
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(failure instanceof Error ? failure.message : '加载 OpenStack 单价配置失败。');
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
      const effectiveAtTrimmed = draft.effectiveAt.trim();
      const effectiveAtIso = effectiveAtTrimmed ? new Date(effectiveAtTrimmed).toISOString() : undefined;
      await createOpenStackPricingVersion(
        apiBaseUrl,
        tokenRef.current,
        {
          currency: draft.currency.trim() || 'CNY',
          effectiveAt: effectiveAtIso,
          note: draft.note.trim() || undefined,
          flavorPricesJson,
          defaultVcpuHourlyPrice: draft.defaultVcpuHourlyPrice.trim() || '0',
          defaultMemoryGbHourlyPrice: draft.defaultMemoryGbHourlyPrice.trim() || '0',
          cinderGbHourlyPrice: draft.cinderGbHourlyPrice.trim() || '0',
          floatingIpHourlyPrice: draft.floatingIpHourlyPrice.trim() || '0',
          swiftGbMonthlyPrice: draft.swiftGbMonthlyPrice.trim() || '0',
          containerPricingMode: draft.containerPricingMode,
          containerCpuHourlyPrice: draft.containerCpuHourlyPrice.trim() || '0',
          containerMemoryGbHourlyPrice: draft.containerMemoryGbHourlyPrice.trim() || '0',
          containerHostHourlyPrice: draft.containerHostHourlyPrice.trim() || '0',
          chargeComputeWhenStopped: draft.chargeComputeWhenStopped,
        },
        workspaceId,
      );
      onSaved();
      onOpenChange(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存单价版本失败。');
    } finally {
      setSaving(false);
    }
  }

  function addCustomFlavor() {
    const key = customFlavorName.trim();
    if (!key) return;
    setDraft(prev => ({
      ...prev,
      flavorPrices: { ...prev.flavorPrices, [key]: prev.flavorPrices[key] ?? '' },
    }));
    setCustomFlavorName('');
  }

  const flavorOrderMap = new Map(sortOpenStackFlavors(flavors).map((flavor, index) => [flavor.name, index]));
  const flavorNames = Object.keys(draft.flavorPrices).sort((left, right) => {
    const leftIdx = flavorOrderMap.get(left);
    const rightIdx = flavorOrderMap.get(right);
    if (leftIdx !== undefined && rightIdx !== undefined) return leftIdx - rightIdx;
    if (leftIdx !== undefined) return -1;
    if (rightIdx !== undefined) return 1;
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
      onOpenChange={next => {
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
              <Button type="button" size="sm" variant="ghost" className="px-1.5" onClick={() => setShowHistory(prev => !prev)}>
                {showHistory ? '隐藏历史版本' : `历史版本（${data.versions.length}）`}
              </Button>
            ) : null}
            <Button type="button" size="icon-sm" variant="ghost" aria-label="刷新单价与规格" disabled={loading} onClick={() => void loadAll()}>
              <RefreshCw aria-hidden="true" className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
            </Button>
          </div>
        </div>

        {showHistory && data?.versions.length ? (
          <ul className="grid max-h-36 gap-1.5 overflow-y-auto rounded-[var(--radius)] border border-border/70 p-2 text-xs">
            {data.versions.map(ver => (
              <li key={ver.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 pb-1 last:border-b-0 last:pb-0">
                <div>
                  <strong>v{ver.version}</strong> · 生效时间 {formatAdminDateTime(ver.effectiveAt)}
                  {ver.note ? <span className="ml-2 text-muted-foreground">{ver.note}</span> : null}
                </div>
                <span className="font-mono text-muted-foreground">
                  vCPU ¥{ver.defaultVcpuHourlyPrice}/h · 内存 ¥{ver.defaultMemoryGbHourlyPrice}/GB·h · {ver.containerPricingMode === 'host_share' ? '容器按宿主机分摊' : '容器按配额'}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {loading ? (
          <p className="text-sm text-muted-foreground">正在加载单价配置…</p>
        ) : (
          <form id="openstack-pricing-form" className="grid gap-3" onSubmit={e => void handleSubmit(e)}>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1">
                <Label htmlFor="pricing-default-vcpu" className="text-xs">默认每 vCPU 单价（元/小时）</Label>
                <Input
                  id="pricing-default-vcpu"
                  type="number"
                  step="0.0001"
                  min="0"
                  required
                  value={draft.defaultVcpuHourlyPrice}
                  onChange={e => setDraft(prev => ({ ...prev, defaultVcpuHourlyPrice: e.target.value }))}
                />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="pricing-default-mem" className="text-xs">默认每 GB 内存单价（元/小时）</Label>
                <Input
                  id="pricing-default-mem"
                  type="number"
                  step="0.0001"
                  min="0"
                  required
                  value={draft.defaultMemoryGbHourlyPrice}
                  onChange={e => setDraft(prev => ({ ...prev, defaultMemoryGbHourlyPrice: e.target.value }))}
                />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="pricing-cinder" className="text-xs">Cinder 云盘单价（元/GB·小时）</Label>
                <Input
                  id="pricing-cinder"
                  type="number"
                  step="0.0001"
                  min="0"
                  required
                  value={draft.cinderGbHourlyPrice}
                  onChange={e => setDraft(prev => ({ ...prev, cinderGbHourlyPrice: e.target.value }))}
                />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="pricing-fip" className="text-xs">Floating IP 单价（元/小时）</Label>
                <Input
                  id="pricing-fip"
                  type="number"
                  step="0.0001"
                  min="0"
                  required
                  value={draft.floatingIpHourlyPrice}
                  onChange={e => setDraft(prev => ({ ...prev, floatingIpHourlyPrice: e.target.value }))}
                />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="pricing-swift" className="text-xs">Swift 对象存储单价（元/GB·月）</Label>
                <Input
                  id="pricing-swift"
                  type="number"
                  step="0.0001"
                  min="0"
                  required
                  value={draft.swiftGbMonthlyPrice}
                  onChange={e => setDraft(prev => ({ ...prev, swiftGbMonthlyPrice: e.target.value }))}
                />
              </div>
              <div className="grid min-w-0 gap-1">
                <Label htmlFor="pricing-container-mode" className="text-xs">容器计价模式</Label>
                <AdminSelectField
                  id="pricing-container-mode"
                  ariaLabel="容器计价模式"
                  value={draft.containerPricingMode}
                  options={[
                    { label: '按容器宿主机分摊', value: 'host_share' },
                    { label: '按容器配额计费', value: 'quota' },
                  ]}
                  onValueChange={value =>
                    setDraft(prev => ({
                      ...prev,
                      containerPricingMode: value === 'quota' ? 'quota' : 'host_share',
                    }))
                  }
                />
              </div>
              {draft.containerPricingMode === 'host_share' ? (
                <div className="grid gap-1 sm:col-span-2">
                  <Label htmlFor="pricing-ctr-host" className="text-xs">容器宿主机单价（元/小时）</Label>
                  <Input
                    id="pricing-ctr-host"
                    type="number"
                    step="0.0001"
                    min="0"
                    value={draft.containerHostHourlyPrice}
                    onChange={e => setDraft(prev => ({ ...prev, containerHostHourlyPrice: e.target.value }))}
                  />
                </div>
              ) : (
                <>
                  <div className="grid gap-1">
                    <Label htmlFor="pricing-ctr-cpu" className="text-xs">容器每核 CPU 单价（元/小时）</Label>
                    <Input
                      id="pricing-ctr-cpu"
                      type="number"
                      step="0.0001"
                      min="0"
                      value={draft.containerCpuHourlyPrice}
                      onChange={e => setDraft(prev => ({ ...prev, containerCpuHourlyPrice: e.target.value }))}
                    />
                  </div>
                  <div className="grid gap-1">
                    <Label htmlFor="pricing-ctr-mem" className="text-xs">容器每 GB 内存单价（元/小时）</Label>
                    <Input
                      id="pricing-ctr-mem"
                      type="number"
                      step="0.0001"
                      min="0"
                      value={draft.containerMemoryGbHourlyPrice}
                      onChange={e => setDraft(prev => ({ ...prev, containerMemoryGbHourlyPrice: e.target.value }))}
                    />
                  </div>
                </>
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
                    onChange={e => setCustomFlavorName(e.target.value)}
                  />
                  <Button type="button" size="sm" variant="outline" onClick={addCustomFlavor}>
                    <Plus aria-hidden="true" className="size-3.5" />
                    添加
                  </Button>
                </div>
              </div>
              {flavorNames.length > 0 ? (
                <div className="grid max-h-40 gap-2 overflow-y-auto sm:grid-cols-2">
                  {flavorNames.map(name => {
                    const meta = flavors.find(f => f.name === name);
                    return (
                      <div key={name} className="grid gap-1">
                        <Label htmlFor={`flavor-price-${name}`} className="font-mono text-xs">
                          {name}{meta && Number.isFinite(meta.ram) ? ` (${meta.vcpus}C/${Math.max(1, Math.round(meta.ram / 1024))}G)` : ''}
                        </Label>
                        <Input
                          id={`flavor-price-${name}`}
                          type="number"
                          step="0.0001"
                          min="0"
                          placeholder="留空按默认换算"
                          value={draft.flavorPrices[name] ?? ''}
                          onChange={e =>
                            setDraft(prev => ({
                              ...prev,
                              flavorPrices: { ...prev.flavorPrices, [name]: e.target.value },
                            }))
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">暂未获取到规格列表，可手动添加。</p>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1">
                <Label htmlFor="pricing-effective-at" className="text-xs">生效时间（留空立即生效）</Label>
                <Input
                  id="pricing-effective-at"
                  type="datetime-local"
                  value={draft.effectiveAt}
                  onChange={e => setDraft(prev => ({ ...prev, effectiveAt: e.target.value }))}
                />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="pricing-note" className="text-xs">调价说明（可选）</Label>
                <Input
                  id="pricing-note"
                  placeholder="例如：2026 秋季学期内部核算单价"
                  value={draft.note}
                  onChange={e => setDraft(prev => ({ ...prev, note: e.target.value }))}
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={draft.chargeComputeWhenStopped}
                onChange={e => setDraft(prev => ({ ...prev, chargeComputeWhenStopped: e.target.checked }))}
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
