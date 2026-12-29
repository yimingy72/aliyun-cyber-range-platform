'use client';

import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { describeAliyunEcsPasswordFailure, validateAliyunEcsPassword } from '@aliyun-cyber-range/scenario-runtime';
import { createClientUuid } from '@/lib/client-uuid';
import { instanceTypeLookupError, minimumSystemDiskSize } from '@/lib/cloud-execution-policy';
import { sortOpenStackFlavors } from '@/lib/openstack-flavors';
import { useAdminScreenCache } from '@/lib/admin-screen-cache';
import { AdminApiError, fetchInstanceTypeAvailability, fetchPlatformImages, fetchWorkspaceOpenStackFlavors, launchSingleInstances } from '@/lib/admin-api';
import type { CloudProvider, CloudWorkspaceView, OpenStackDiscoveryPayload, PlatformImageAsset, PlatformImageAssetListPayload, SingleInstanceLaunchInput } from '@/lib/admin-types';
import type { AdminRouteQuery } from '../admin-page-cache';
import { parseExtraMappedPortsInput } from '../shared/platform-port-mappings';
import {
  buildDefaultDialogState,
  buildPlatformImageOptionLabel,
  findPlatformImageAsset,
  readCreateImageId,
  type CreateDialogState,
  type CreateInstanceKind,
  type InstanceTypeCheck,
  type ListMode,
} from './single-instance-helpers';

export function useSingleInstanceCreate({
  apiBaseUrl,
  token,
  sessionReady,
  workspace,
  provider,
  isPageActive,
  canProvision,
  canReadImages,
  canReadPrivateImages,
  isPlatformPortMappingWorkspace,
  launchScope,
  isCurrentLaunch,
  searchParams,
  listMode,
  createInstanceKind,
  isCreateOpen,
  setIsCreateOpen,
  onRefreshRows,
  onError,
  onListError,
}: {
  apiBaseUrl: string;
  token: string | null;
  sessionReady: boolean;
  workspace: CloudWorkspaceView | null | undefined;
  provider: CloudProvider;
  isPageActive: boolean;
  canProvision: boolean;
  canReadImages: boolean;
  canReadPrivateImages: boolean;
  isPlatformPortMappingWorkspace: boolean;
  launchScope: string;
  isCurrentLaunch: () => boolean;
  searchParams: AdminRouteQuery;
  listMode: ListMode;
  createInstanceKind: CreateInstanceKind;
  isCreateOpen: boolean;
  setIsCreateOpen: (open: boolean) => void;
  onRefreshRows: (token: string, mode: ListMode) => Promise<unknown>;
  onError: (msg: string | null) => void;
  onListError: (msg: string) => void;
}) {
  const screenCache = useAdminScreenCache();
  const isOpenStack = provider === 'openstack';
  const cachedPlatform = canProvision && canReadImages ? screenCache?.read<PlatformImageAssetListPayload>(apiBaseUrl, token, 'platform-images:platform') : null;
  const cachedMine = canProvision && canReadPrivateImages ? screenCache?.read<PlatformImageAssetListPayload>(apiBaseUrl, token, 'platform-images:mine') : null;

  const [openStackFlavors, setOpenStackFlavors] = useState<OpenStackDiscoveryPayload['flavors']>([]);
  const [selectedOpenStackFlavorId, setSelectedOpenStackFlavorId] = useState('');
  const [platformImages, setPlatformImages] = useState<PlatformImageAsset[]>(() => [...new Map([...(cachedPlatform?.data.items ?? []), ...(cachedMine?.data.items ?? [])].map((i) => [i.id, i])).values()]);
  const [hasLoadedPlatformImages, setHasLoadedPlatformImages] = useState(Boolean(cachedPlatform && (!canReadPrivateImages || cachedMine)));
  const [imageLoadError, setImageLoadError] = useState(false);
  const [imageLoadAttempt, setImageLoadAttempt] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [createForm, setCreateForm] = useState<CreateDialogState>(buildDefaultDialogState([], provider));
  const [specCheck, setSpecCheck] = useState<InstanceTypeCheck | null>(null);
  const [specAttempt, setSpecAttempt] = useState(0);
  const [createFormError, setCreateFormError] = useState<string | null>(null);

  const launchPendingRef = useRef(false);
  const launchRequestRef = useRef<{ fingerprint: string; key: string; payload: SingleInstanceLaunchInput } | null>(null);
  const availReqRef = useRef(0);
  const consumedPrefillRef = useRef<string | null>(null);

  const prefilledImageId = searchParams.get('create') === '1' ? readCreateImageId(searchParams.get('platformImageAssetId')) : null;
  const needsCreateImages = isCreateOpen || Boolean(prefilledImageId);

  const enabledPlatformImages = useMemo(() => platformImages.filter((i) => i.enabled), [platformImages]);
  const enabledOpenStackFlavors = useMemo(() => sortOpenStackFlavors(openStackFlavors.filter((f) => !('disabled' in f && (f as { disabled?: boolean }).disabled))), [openStackFlavors]);
  const useOpenStackFlavorPicker = isOpenStack && enabledOpenStackFlavors.length > 0;
  const selectedOpenStackFlavor = useMemo(() => (useOpenStackFlavorPicker ? enabledOpenStackFlavors.find((i) => i.id === selectedOpenStackFlavorId) ?? enabledOpenStackFlavors[0] ?? null : null), [enabledOpenStackFlavors, selectedOpenStackFlavorId, useOpenStackFlavorPicker]);
  const launchFingerprint = JSON.stringify([launchScope, createForm, selectedOpenStackFlavor?.id ?? selectedOpenStackFlavorId]);
  const canReplayLaunch = launchRequestRef.current?.fingerprint === launchFingerprint;

  const cpu = Number(createForm.cpu);
  const memory = Number(createForm.memory);
  const validSpec = Number.isInteger(cpu) && cpu > 0 && Number.isInteger(memory) && memory > 0;
  const selectedAsset = findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages);
  const selectedAssetId = selectedAsset?.id;
  const imageRegion = selectedAsset?.regionId;
  const currentCheck = specCheck && specCheck.assetId === selectedAssetId && specCheck.cpu === cpu && specCheck.memory === memory ? specCheck : null;
  const instanceTypeAvailability = currentCheck && 'exactAvailable' in currentCheck ? currentCheck : null;
  const lookupError = currentCheck && 'error' in currentCheck ? currentCheck.error : null;

  useEffect(() => {
    if (!isPageActive || !sessionReady) return;
    if (!token) { setPlatformImages([]); setHasLoadedPlatformImages(false); return; }
    if (!canProvision || !needsCreateImages) return;
    let active = true;
    setImageLoadError(false);
    const loadImages = (view: 'platform' | 'mine') => {
      const load = () => fetchPlatformImages(apiBaseUrl, token, view);
      return screenCache ? screenCache.load(apiBaseUrl, token, `platform-images:${view}`, load) : load();
    };
    void Promise.all([loadImages('platform'), canReadPrivateImages ? loadImages('mine') : Promise.resolve({ items: [] })])
      .then(([p, m]) => {
        if (!active) return;
        const items = [...new Map([...p.items, ...m.items].map((i) => [i.id, i])).values()];
        setPlatformImages(items); setHasLoadedPlatformImages(true);
        const defaults = buildDefaultDialogState(items.filter((i) => i.enabled), provider);
        setCreateForm((cur) => cur.platformImageQuery ? cur : { ...cur, hostName: cur.hostName || defaults.hostName, platformImageQuery: defaults.platformImageQuery, systemDiskSize: String(Math.max(Number(cur.systemDiskSize) || 0, Number(defaults.systemDiskSize))) });
      })
      .catch(() => { if (active) setImageLoadError(true); });
    return () => { active = false; };
  }, [apiBaseUrl, canProvision, canReadPrivateImages, imageLoadAttempt, isPageActive, needsCreateImages, provider, screenCache, sessionReady, token]);

  useEffect(() => {
    if (!isPageActive || !canProvision || !sessionReady || !token || !prefilledImageId || consumedPrefillRef.current === prefilledImageId) return;
    const img = enabledPlatformImages.find((i) => i.id === prefilledImageId);
    if (!img) return;
    consumedPrefillRef.current = prefilledImageId; launchRequestRef.current = null;
    setCreateForm({ ...buildDefaultDialogState(enabledPlatformImages, provider), hostName: img.defaultHostName?.trim() || '', systemDiskSize: String(Math.max(isOpenStack ? 20 : 40, minimumSystemDiskSize(provider, img))), platformImageQuery: buildPlatformImageOptionLabel(img) });
    setCreateFormError(null); setIsCreateOpen(true);
    const next = new URLSearchParams(searchParams.toString()); next.delete('create'); next.delete('platformImageAssetId');
    const q = next.toString(); window.history.replaceState(null, '', q ? `${window.location.pathname}?${q}` : window.location.pathname);
  }, [canProvision, enabledPlatformImages, isOpenStack, isPageActive, prefilledImageId, provider, searchParams, sessionReady, token]);

  const activeContextId = workspace?.activeCloudAccountContextId ?? workspace?.contexts?.[0]?.id ?? null;
  const activeContextRegion = workspace?.contexts?.find((c) => c.id === activeContextId)?.regionId;
  useEffect(() => {
    if (!isOpenStack || !isCreateOpen || !token) return;
    let live = true;
    void fetchWorkspaceOpenStackFlavors(apiBaseUrl, token, activeContextRegion, workspace?.id ?? undefined).then((items) => { if (live) setOpenStackFlavors(items); }).catch(() => undefined);
    return () => { live = false; };
  }, [isOpenStack, isCreateOpen, apiBaseUrl, token, activeContextRegion, workspace?.id]);

  useEffect(() => {
    if (!isCreateOpen || !useOpenStackFlavorPicker) return;
    if (selectedOpenStackFlavorId && enabledOpenStackFlavors.some((i) => i.id === selectedOpenStackFlavorId)) return;
    const pref = enabledOpenStackFlavors.find((i) => i.vcpus === Number(createForm.cpu) && Math.max(1, Math.round(i.ram / 1024)) === Number(createForm.memory)) ?? enabledOpenStackFlavors[0];
    if (!pref) return;
    setSelectedOpenStackFlavorId(pref.id);
    setCreateForm((cur) => ({ ...cur, cpu: String(pref.vcpus), memory: String(Math.max(1, Math.round(pref.ram / 1024))) }));
  }, [createForm.cpu, createForm.memory, enabledOpenStackFlavors, isCreateOpen, selectedOpenStackFlavorId, useOpenStackFlavorPicker]);

  useEffect(() => {
    if (!isPageActive || !isCreateOpen || createInstanceKind === 'container' || useOpenStackFlavorPicker || !selectedAssetId || !validSpec) { setSpecCheck(null); return; }
    if (!sessionReady || !token) return;
    let active = true;
    const reqId = ++availReqRef.current;
    setSpecCheck(null);
    const load = () => fetchInstanceTypeAvailability(apiBaseUrl, token, cpu, memory, selectedAssetId);
    const req = screenCache ? screenCache.load(apiBaseUrl, token, `instance-type-availability:${selectedAssetId}:${cpu}:${memory}`, load, { force: specAttempt > 0 }) : load();
    req.then((payload) => {
      if (!active || reqId !== availReqRef.current) return;
      if (imageRegion && payload.regionId !== imageRegion) setSpecCheck({ assetId: selectedAssetId, cpu, memory, error: '规格返回的区域与镜像不符，请重新查询。' });
      else setSpecCheck({ ...payload, assetId: selectedAssetId });
    }).catch((error) => {
      if (active && reqId === availReqRef.current) setSpecCheck({ assetId: selectedAssetId, cpu, memory, error: instanceTypeLookupError(error) });
    });
    return () => { active = false; };
  }, [apiBaseUrl, cpu, createInstanceKind, memory, validSpec, selectedAssetId, imageRegion, isCreateOpen, isPageActive, sessionReady, token, specAttempt, useOpenStackFlavorPicker]);

  const updateCreateForm = <K extends keyof CreateDialogState>(field: K, value: CreateDialogState[K]) => {
    setCreateFormError(null);
    const defaultDisk = isOpenStack ? 20 : 40;
    setCreateForm((cur) => ({
      ...cur, [field]: value,
      ...(field === 'platformImageQuery' ? { systemDiskSize: String(Math.max(Number(cur.systemDiskSize) || defaultDisk, minimumSystemDiskSize(provider, findPlatformImageAsset(String(value), enabledPlatformImages)))) } : {}),
    }));
  };

  const resetForOpen = () => {
    launchRequestRef.current = null;
    setCreateForm(buildDefaultDialogState(enabledPlatformImages, provider));
    setCreateFormError(null);
  };

  const selectOpenStackFlavor = (id: string) => {
    setSelectedOpenStackFlavorId(id); setCreateFormError(null);
    const f = enabledOpenStackFlavors.find((i) => i.id === id);
    if (f) setCreateForm((c) => ({ ...c, cpu: String(f.vcpus), memory: String(Math.max(1, Math.round(f.ram / 1024))) }));
  };

  async function handleCreateSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !canProvision || launchPendingRef.current) return;
    if (!canReplayLaunch) {
      const img = findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages);
      if (!img) { setCreateFormError('请先选择一个可用的平台镜像。'); return; }
      const pwd = createForm.password.trim();
      if (pwd && provider === 'alibaba_cloud') {
        const res = validateAliyunEcsPassword(pwd, { windows: `${img.osType ?? ''} ${img.platform ?? ''}`.toLowerCase().includes('windows') });
        if (!res.valid && res.code) { setCreateFormError(`密码不符合阿里云 ECS 要求：${describeAliyunEcsPasswordFailure(res.code)}。`); return; }
      }
      const activeFlavor = useOpenStackFlavorPicker ? selectedOpenStackFlavor : null;
      if (useOpenStackFlavorPicker) { if (!activeFlavor) { setCreateFormError('请先选择一个可用的 OpenStack 规格（Flavor）。'); return; } }
      else if (!instanceTypeAvailability?.exactAvailable) return;
      const diskSize = createForm.systemDiskSize.trim() ? Number(createForm.systemDiskSize) : undefined;
      const minDisk = isOpenStack ? Math.max(10, minimumSystemDiskSize(provider, img)) : minimumSystemDiskSize(provider, img);
      if (diskSize !== undefined && (!Number.isInteger(diskSize) || diskSize < minDisk || (isOpenStack && diskSize > 2048))) {
        setCreateFormError(isOpenStack && diskSize > 2048 ? '系统盘大小不能超过 2048 G。' : `系统盘至少需要 ${minDisk} G。`); return;
      }
      const parsedPorts = isPlatformPortMappingWorkspace ? parseExtraMappedPortsInput(createForm.extraMappedPorts) : { ports: [] as number[], error: null };
      if (parsedPorts.error) { setCreateFormError(parsedPorts.error); return; }
      const payload: SingleInstanceLaunchInput = {
        name: createForm.name.trim(), hostName: createForm.hostName.trim() || undefined, platformImageAssetId: img.id,
        ...(activeFlavor ? { flavorName: activeFlavor.name || activeFlavor.id } : {}),
        cpu: activeFlavor ? activeFlavor.vcpus : cpu, memory: activeFlavor ? Math.max(1, Math.round(activeFlavor.ram / 1024)) : memory,
        ...(diskSize !== undefined ? { systemDiskSize: diskSize } : {}),
        expiresAt: new Date(createForm.expiresAt).toISOString(), password: pwd || undefined, quantity: Number(createForm.quantity),
        ...(parsedPorts.ports.length > 0 ? { extraMappedPorts: parsedPorts.ports } : {}), remark: createForm.remark.trim() || undefined,
      };
      launchRequestRef.current = { fingerprint: launchFingerprint, key: createClientUuid(), payload };
    }
    const request = launchRequestRef.current!;
    launchPendingRef.current = true; setIsSubmitting(true); setCreateFormError(null); onError(null);
    try {
      await launchSingleInstances(apiBaseUrl, token, request.payload, request.key);
      if (!isCurrentLaunch()) return;
      launchRequestRef.current = null; screenCache?.invalidate(apiBaseUrl, token, 'single-instances:'); setIsCreateOpen(false);
      try { await onRefreshRows(token, listMode); }
      catch { if (isCurrentLaunch()) onListError('创建任务已受理，实例列表刷新失败。请刷新列表，不要重复创建。'); }
    } catch (error: unknown) {
      if (isCurrentLaunch()) onError(error instanceof AdminApiError ? error.message : '创建结果尚未确认，可重试当前提交查询原任务；请勿新建重复批次。');
    } finally { launchPendingRef.current = false; if (isCurrentLaunch()) setIsSubmitting(false); }
  }

  return {
    isSubmitting, canReplayLaunch, createForm, updateCreateForm, createFormError,
    enabledPlatformImages, hasLoadedPlatformImages, imageLoadError, retryImageLoad: () => setImageLoadAttempt((a) => a + 1),
    useOpenStackFlavorPicker, enabledOpenStackFlavors, selectedOpenStackFlavor, selectOpenStackFlavor,
    instanceTypeAvailability, lookupError, currentCheck, validSpec, retrySpecCheck: () => { setSpecCheck(null); setSpecAttempt((a) => a + 1); },
    resetForOpen, handleCreateSubmit,
  };
}
