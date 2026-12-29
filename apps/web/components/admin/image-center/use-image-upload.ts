'use client';

import { useState } from 'react';
import { completeImageImport, createImageImport, retryImageImport } from '@/lib/admin-api';
import { readAdminSession } from '@/lib/admin-auth-storage';
import { readCloudWorkspaceSelection } from '@/lib/cloud-workspace-selection';
import { getErrorMessage } from '@/lib/ui-utils';
import type { CloudAccountContext, CloudProvider, ImageImportJob } from '@/lib/admin-types';
import { uploadOpenStackImageFile } from '../openstack-image-dialogs';
import { createImageImportDraft, inferImageFormat, uploadFileToOss, type ImageImportDialogDraft } from './image-center-helpers';

export function useImageUpload(p: {
  apiBaseUrl: string; token: string | null; workspaceId?: string; provider: CloudProvider; providerName: string;
  hasSwiftObjectStorage: boolean; activeCloudContext: CloudAccountContext | null; canImportImages: boolean;
  imageImportUnavailableMessage: string | null; beginAction: (key: string) => void; endAction: (key: string) => void;
  setImageImportJobs: React.Dispatch<React.SetStateAction<ImageImportJob[]>>; onImportComplete: () => void; onActionError: (msg: string) => void;
}) {
  const {
    apiBaseUrl,
    token,
    workspaceId,
    provider,
    providerName,
    hasSwiftObjectStorage,
    activeCloudContext,
    canImportImages,
    imageImportUnavailableMessage,
    beginAction,
    endAction,
    setImageImportJobs,
    onImportComplete,
    onActionError,
  } = p;
  const isOpenStack = provider === 'openstack';
  const [imageImportDraft, setImageImportDraft] = useState<ImageImportDialogDraft | null>(null);
  const [imageImportErrorMessage, setImageImportErrorMessage] = useState('');
  const [imageImportSuccessMessage, setImageImportSuccessMessage] = useState('');
  const [imageImportProgress, setImageImportProgress] = useState<number | null>(null);
  const [imageImportProgressLabel, setImageImportProgressLabel] = useState('');

  const openImportDialog = () => {
    if (!canImportImages) return;
    setImageImportDraft(createImageImportDraft(provider));
    setImageImportErrorMessage('');
    setImageImportSuccessMessage('');
    setImageImportProgress(null);
    setImageImportProgressLabel('');
  };

  const closeImportDialog = () => {
    if (imageImportProgress !== null && imageImportProgress < 100) return;
    setImageImportDraft(null);
    setImageImportErrorMessage('');
    setImageImportProgress(null);
    setImageImportProgressLabel('');
  };

  const updateImportDraft = (patch: Partial<ImageImportDialogDraft>) => {
    setImageImportDraft((cur) => (cur ? { ...cur, ...patch } : cur));
    setImageImportErrorMessage('');
  };

  async function handleSubmitImageImport() {
    const startToken = readAdminSession()?.token ?? token;
    if (!startToken || !imageImportDraft || !canImportImages) { setImageImportErrorMessage(imageImportUnavailableMessage ?? '当前镜像导入不可用。'); return; }
    const { file } = imageImportDraft;
    const imageFormat = file ? inferImageFormat(file.name, provider) : null;
    const systemDiskSize = Number.parseInt(imageImportDraft.systemDiskSize, 10);
    if (!file) { setImageImportErrorMessage(isOpenStack ? '请选择 QCOW2、RAW、VMDK、VHD 或 ISO 格式的系统盘镜像文件。' : '请选择 QCOW2、RAW 或 VHD 格式的系统盘镜像文件。'); return; }
    if (!imageFormat) { setImageImportErrorMessage(isOpenStack ? '当前仅支持 .qcow2、.raw、.vmdk、.vhd 和 .iso 镜像文件。' : '当前仅支持 .qcow2、.raw 和 .vhd 镜像文件。'); return; }
    if (imageImportDraft.imageFormat !== imageFormat) { setImageImportErrorMessage(`所选镜像格式与文件扩展名不一致，请选择 ${imageFormat.toUpperCase()}。`); return; }
    if (!imageImportDraft.displayName.trim()) { setImageImportErrorMessage('请填写镜像名。'); return; }
    if (!Number.isInteger(systemDiskSize) || systemDiskSize < 1 || systemDiskSize > 2048) { setImageImportErrorMessage('系统盘大小必须是 1 至 2048 GiB 的整数。'); return; }

    const key = 'create:image-import';
    try {
      beginAction(key); setImageImportErrorMessage(''); setImageImportSuccessMessage(''); setImageImportProgress(0);
      const g = imageImportDraft.glance;
      const sessionPayload = await createImageImport(apiBaseUrl, startToken, {
        ...(activeCloudContext ? { cloudContextId: activeCloudContext.id } : {}),
        displayName: imageImportDraft.displayName.trim(),
        defaultHostName: imageImportDraft.defaultHostName.trim() || undefined,
        defaultPassword: imageImportDraft.defaultPassword || undefined,
        description: imageImportDraft.description.trim() || undefined,
        osType: imageImportDraft.osType,
        platform: imageImportDraft.platform.trim() || undefined,
        architecture: imageImportDraft.architecture,
        bootMode: imageImportDraft.bootMode,
        imageFormat,
        systemDiskSize,
        sourceFileName: file.name,
        sourceContentType: file.type || 'application/octet-stream',
        sourceSizeBytes: file.size,
        ...(isOpenStack ? {
          uploadStrategy: hasSwiftObjectStorage ? 'swift_slo' : 'stream',
          compatibilityPreset: g.compatibilityPreset,
          ...(g.hwDiskBus ? { hwDiskBus: g.hwDiskBus } : {}),
          ...(g.hwVifModel ? { hwVifModel: g.hwVifModel } : {}),
          ...(g.hwMachineType ? { hwMachineType: g.hwMachineType } : {}),
          ...(g.hwVideoModel ? { hwVideoModel: g.hwVideoModel } : {}),
          ...(g.hwQemuGuestAgent ? { hwQemuGuestAgent: g.hwQemuGuestAgent } : {}),
        } : {}),
      });
      setImageImportJobs((cur) => [sessionPayload.job, ...cur.filter((j) => j.id !== sessionPayload.job.id)]);
      if (isOpenStack || sessionPayload.upload.strategy === 'swift_slo' || sessionPayload.upload.strategy === 'stream') {
        await uploadOpenStackImageFile({
          apiBaseUrl, token: readAdminSession()?.token ?? startToken, workspaceId, session: sessionPayload, file,
          onProgress: (next) => { setImageImportProgress(next.percent); setImageImportProgressLabel(next.label); },
        });
      } else {
        await uploadFileToOss({ url: sessionPayload.upload.url, headers: sessionPayload.upload.headers, file, onProgress: setImageImportProgress });
      }
      const completeToken = readAdminSession()?.token ?? startToken;
      const completed = workspaceId
        ? await completeImageImport(apiBaseUrl, completeToken, sessionPayload.job.id, workspaceId)
        : await completeImageImport(apiBaseUrl, completeToken, sessionPayload.job.id);
      if (workspaceId && readCloudWorkspaceSelection() !== workspaceId) return;
      setImageImportJobs((cur) => [completed, ...cur.filter((j) => j.id !== completed.id)]);
      if (completed.status === 'failed' && !completed.imageId) {
        setImageImportDraft(null); setImageImportProgress(null);
        onActionError(`${completed.errorMessage || `${providerName}尚未接受导入请求。`} 已保留已上传文件，请在“我的镜像”的导入任务中点击“重试导入”。`);
        return;
      }
      setImageImportDraft(null); setImageImportProgress(null);
      setImageImportSuccessMessage(`镜像文件已上传，${providerName}正在导入；导入完成后会自动启用“我的镜像”。`);
      onImportComplete();
    } catch (error) {
      setImageImportProgress(null);
      setImageImportErrorMessage(getErrorMessage(error, '镜像上传或导入请求失败。'));
    } finally { endAction(key); }
  }

  async function handleRetryImageImport(job: ImageImportJob) {
    const activeToken = readAdminSession()?.token ?? token;
    if (!activeToken || !canImportImages) return;
    const key = `retry:image-import:${job.id}`;
    try {
      beginAction(key); setImageImportErrorMessage('');
      const next = await retryImageImport(apiBaseUrl, activeToken, job.id);
      setImageImportJobs((cur) => [next, ...cur.filter((i) => i.id !== next.id)]);
    } catch (error) { onActionError(getErrorMessage(error, '镜像导入重试失败。')); }
    finally { endAction(key); }
  }

  return {
    imageImportDraft, imageImportErrorMessage, imageImportSuccessMessage, setImageImportSuccessMessage,
    imageImportProgress, imageImportProgressLabel,
    openImportDialog, closeImportDialog, updateImportDraft, handleSubmitImageImport, handleRetryImageImport,
  };
}
