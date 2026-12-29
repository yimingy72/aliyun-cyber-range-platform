'use client';

import type React from 'react';
import { useEffect, useState } from 'react';
import {
  fetchOpenStackContainerImages, issueOpenStackContainerProxySession, launchOpenStackSingleContainer,
  resolveSameOriginContainerProxyUrl, runOpenStackContainerAction, snapshotOpenStackContainer,
} from '@/lib/admin-api';
import type { OpenStackContainerImage, OpenStackContainerLease } from '@/lib/admin-types';
import { getErrorMessage } from '@/lib/ui-utils';
import {
  buildDefaultContainerCreateForm, parseContainerEnvLines, readContainerLeaseName, sanitizeContainerSnapshotRepoSlug,
  type ContainerCreateFormState, type ListMode,
} from './single-instance-helpers';

export function useContainerLeases(p: {
  apiBaseUrl: string; token: string | null; isPageActive: boolean; isCreateOpen: boolean; supportsSingleContainers: boolean;
  createInstanceKind: 'vm' | 'container'; canProvision: boolean; listMode: ListMode; isCurrentLaunch: () => boolean;
  invalidateCache: () => void; onCreatedLease: (lease: OpenStackContainerLease) => void; onSetListModeActive: () => void;
  onRefreshRows: (token: string, mode: ListMode) => Promise<unknown>; onCloseCreate: () => void;
  onNotice: (msg: string) => void; onError: (msg: string | null) => void; onListError: (msg: string) => void;
}) {
  const {
    apiBaseUrl,
    token,
    isPageActive,
    isCreateOpen,
    supportsSingleContainers,
    createInstanceKind,
    canProvision,
    listMode,
    isCurrentLaunch,
    invalidateCache,
    onCreatedLease,
    onSetListModeActive,
    onRefreshRows,
    onCloseCreate,
    onNotice,
    onError,
    onListError,
  } = p;
  const [containerImages, setContainerImages] = useState<OpenStackContainerImage[]>([]);
  const [containerCreateForm, setContainerCreateForm] = useState<ContainerCreateFormState>(() => buildDefaultContainerCreateForm());
  const [containerCreateBusy, setContainerCreateBusy] = useState(false);
  const [containerCreateError, setContainerCreateError] = useState<string | null>(null);
  const [containerBusyId, setContainerBusyId] = useState<string | null>(null);
  const [containerTerminalTarget, setContainerTerminalTarget] = useState<{ instanceId: string; label: string } | null>(null);
  const [containerSnapshotTarget, setContainerSnapshotTarget] = useState<OpenStackContainerLease | null>(null);
  const [containerSnapshotForm, setContainerSnapshotForm] = useState({ targetRepo: '', targetTag: 'v1', comment: '', push: true });
  const [containerSnapshotBusy, setContainerSnapshotBusy] = useState(false);
  const [containerSnapshotError, setContainerSnapshotError] = useState<string | null>(null);
  const [containerDestroyTarget, setContainerDestroyTarget] = useState<OpenStackContainerLease | null>(null);

  useEffect(() => {
    if (!isPageActive || !isCreateOpen || !supportsSingleContainers || createInstanceKind !== 'container' || !token) return;
    let live = true;
    void fetchOpenStackContainerImages(apiBaseUrl, token)
      .then((res) => {
        if (!live) return;
        const items = res.items ?? [];
        setContainerImages(items);
        if (items[0]?.imageReference) setContainerCreateForm((prev) => (prev.image ? prev : { ...prev, image: items[0]!.imageReference }));
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [apiBaseUrl, createInstanceKind, isCreateOpen, isPageActive, token, supportsSingleContainers]);

  const resetContainerCreate = () => {
    setContainerCreateForm(buildDefaultContainerCreateForm(containerImages[0]?.imageReference ?? ''));
    setContainerCreateError(null);
  };

  async function handleCreateContainerSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !canProvision || !supportsSingleContainers || containerCreateBusy) return;
    const name = containerCreateForm.name.trim(), image = containerCreateForm.image.trim();
    if (!name || !image) { setContainerCreateError('请填写容器名称并选择容器镜像。'); return; }
    const portNum = Number.parseInt(containerCreateForm.containerPort, 10);
    const validPort = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
    if (containerCreateForm.accessMode !== 'none' && !validPort) { setContainerCreateError('请填写有效的容器服务端口（1-65535）。'); return; }
    setContainerCreateBusy(true); setContainerCreateError(null); onError(null);
    try {
      const created = await launchOpenStackSingleContainer(apiBaseUrl, token, {
        instanceId: `ctr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        node: {
          nodeKey: 'single-container', name, image, zoneKey: 'single', fixedIp: '172.30.0.10', subnetCidr: '172.30.0.0/24',
          ports: validPort ? [{ containerPort: portNum, protocol: 'tcp' }] : [], env: parseContainerEnvLines(containerCreateForm.envText),
          cpuLimit: Number(containerCreateForm.cpuLimit) || 1, memoryLimitMb: Number(containerCreateForm.memoryLimitMb) || 512,
          storageQuotaGb: Number(containerCreateForm.diskQuotaGb) || 10, diskQuotaGb: Number(containerCreateForm.diskQuotaGb) || 10,
          publicAccess: containerCreateForm.accessMode === 'none' ? { mode: 'none' } : { mode: containerCreateForm.accessMode, containerPort: portNum, protocol: 'tcp' },
        },
        pullImage: true,
      });
      if (!isCurrentLaunch()) return;
      invalidateCache(); onCloseCreate();
      setContainerCreateForm(buildDefaultContainerCreateForm(containerImages[0]?.imageReference ?? ''));
      const lease = created?.lease;
      const isAsync = created?.accepted === true || created?.status === 'creating' || lease?.status === 'creating';
      if (listMode === 'history') onSetListModeActive();
      if (lease?.id) onCreatedLease(lease);
      onNotice(isAsync ? `容器实例“${name}”已提交创建，正在后台准备宿主机与镜像。` : `容器实例“${name}”已启动。`);
      try { await onRefreshRows(token, 'active'); }
      catch { if (isCurrentLaunch()) onListError(isAsync ? '容器创建任务已受理，实例列表刷新失败。请刷新列表，不要重复创建。' : '容器已启动，实例列表刷新失败。请刷新列表，不要重复创建。'); }
    } catch (failure: unknown) {
      if (isCurrentLaunch()) setContainerCreateError(failure instanceof Error ? failure.message : '创建单容器实例失败。');
    } finally { if (isCurrentLaunch()) setContainerCreateBusy(false); }
  }

  async function withContainerBusy(lease: OpenStackContainerLease, fallback: string, fn: (tok: string) => Promise<void>) {
    if (!token) return;
    setContainerBusyId(lease.instanceId); onError(null);
    try { await fn(token); }
    catch (failure: unknown) { if (isCurrentLaunch()) onError(getErrorMessage(failure, fallback)); }
    finally { if (isCurrentLaunch()) setContainerBusyId(null); }
  }

  const handleOpenContainerProxy = (lease: OpenStackContainerLease) =>
    withContainerBusy(lease, '建立容器 HTTP 反代会话失败。', async (tok) => {
      const ps = await issueOpenStackContainerProxySession(apiBaseUrl, tok, lease.instanceId);
      const url = resolveSameOriginContainerProxyUrl(ps.proxyPath);
      if (!url) { onError('返回的容器访问路径无效，请联系管理员检查配置。'); return; }
      window.open(url, '_blank', 'noopener,noreferrer');
    });

  const handleContainerAction = (lease: OpenStackContainerLease, action: 'start' | 'stop' | 'reset' | 'destroy') =>
    withContainerBusy(lease, '容器实例操作失败。', async (tok) => {
      await runOpenStackContainerAction(apiBaseUrl, tok, lease.instanceId, action);
      if (!isCurrentLaunch()) return;
      onNotice(`容器实例“${readContainerLeaseName(lease)}”${{ start: '已启动', stop: '已停止', reset: '已重置', destroy: '已销毁' }[action]}。`);
      if (action === 'destroy') setContainerDestroyTarget(null);
      invalidateCache();
      await onRefreshRows(tok, listMode);
    });

  async function handleContainerSnapshotSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token || !containerSnapshotTarget || containerSnapshotBusy) return;
    if (!containerSnapshotForm.targetRepo.trim() || !containerSnapshotForm.targetTag.trim()) { setContainerSnapshotError('请填写目标镜像仓库与 Tag。'); return; }
    setContainerSnapshotBusy(true); setContainerSnapshotError(null);
    try {
      const result = await snapshotOpenStackContainer(apiBaseUrl, token, containerSnapshotTarget.instanceId, {
        targetRepo: containerSnapshotForm.targetRepo.trim(), targetTag: containerSnapshotForm.targetTag.trim(),
        comment: containerSnapshotForm.comment.trim() || undefined, push: containerSnapshotForm.push,
      });
      if (!isCurrentLaunch()) return;
      onNotice(`容器已保存为新镜像：${result.imageRef}`); setContainerSnapshotTarget(null);
    } catch (failure: unknown) { if (isCurrentLaunch()) setContainerSnapshotError(failure instanceof Error ? failure.message : '容器快照保存失败。'); }
    finally { if (isCurrentLaunch()) setContainerSnapshotBusy(false); }
  }

  const openContainerSnapshot = (lease: OpenStackContainerLease, name: string) => {
    setContainerSnapshotTarget(lease); setContainerSnapshotError(null);
    setContainerSnapshotForm({ targetRepo: `custom/${sanitizeContainerSnapshotRepoSlug(name)}`, targetTag: 'v1', comment: '', push: true });
  };

  return {
    containerImages, containerCreateForm, setContainerCreateForm, containerCreateBusy, containerCreateError,
    containerBusyId, containerTerminalTarget, setContainerTerminalTarget,
    containerSnapshotTarget, setContainerSnapshotTarget, containerSnapshotForm, setContainerSnapshotForm, containerSnapshotBusy, containerSnapshotError,
    containerDestroyTarget, setContainerDestroyTarget,
    resetContainerCreate, openContainerSnapshot,
    handleCreateContainerSubmit, handleOpenContainerProxy, handleContainerAction, handleContainerSnapshotSubmit,
  };
}
