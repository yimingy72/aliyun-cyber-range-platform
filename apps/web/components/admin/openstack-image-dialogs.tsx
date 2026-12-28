'use client';

import { useEffect, useRef, useState } from 'react';
import { Download, History, RefreshCw, Sparkles, XCircle } from 'lucide-react';
import {
  cancelImageExport,
  createAdminHeaders,
  createImageExport,
  downloadImageExportStream,
  fetchImageExport,
  fetchImageExports,
  fetchImageImportSloSegments,
  fetchPlatformImageOpenStackProperties,
  signImageImportSloSegmentUrl,
  updatePlatformImageOpenStackProperties,
} from '@/lib/admin-api';
import { formatAdminDateTime } from '@/lib/admin-screen';
import { scheduleVisibleTimeout } from '@/lib/visibility-polling';
import type {
  ImageExportTask,
  ImageImportUploadSession,
  OpenStackCompatibilityPreset,
  OpenStackGlanceHardwareProperties,
  PlatformImageAsset,
} from '@/lib/admin-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { AdminDialog } from './shared/admin-dialog';
import { AdminNotice } from './shared/admin-notice';
import { AdminSelectField } from './shared/admin-select-field';

export type GlancePropertyFormValues = {
  compatibilityPreset: OpenStackCompatibilityPreset;
  hwDiskBus: '' | 'virtio' | 'sata' | 'ide' | 'scsi';
  hwVifModel: '' | 'virtio' | 'e1000' | 'rtl8139';
  hwMachineType: '' | 'pc' | 'q35';
  hwVideoModel: '' | 'cirrus' | 'vga' | 'qxl' | 'virtio';
  osType?: 'linux' | 'windows';
  hwQemuGuestAgent: '' | 'yes' | 'no';
};

export const DEFAULT_GLANCE_PROPERTY_FORM: GlancePropertyFormValues = {
  compatibilityPreset: 'default',
  hwDiskBus: '',
  hwVifModel: '',
  hwMachineType: '',
  hwVideoModel: '',
  hwQemuGuestAgent: '',
};

export const LEGACY_OS_GLANCE_FORM_PRESET: GlancePropertyFormValues = {
  compatibilityPreset: 'legacy_os',
  hwDiskBus: 'ide',
  hwVifModel: 'e1000',
  hwMachineType: 'pc',
  hwVideoModel: 'vga',
  hwQemuGuestAgent: 'no',
};

function matchesLegacyOsPreset(next: GlancePropertyFormValues): boolean {
  return (
    next.hwDiskBus === LEGACY_OS_GLANCE_FORM_PRESET.hwDiskBus &&
    next.hwVifModel === LEGACY_OS_GLANCE_FORM_PRESET.hwVifModel &&
    next.hwMachineType === LEGACY_OS_GLANCE_FORM_PRESET.hwMachineType &&
    next.hwVideoModel === LEGACY_OS_GLANCE_FORM_PRESET.hwVideoModel &&
    next.hwQemuGuestAgent === LEGACY_OS_GLANCE_FORM_PRESET.hwQemuGuestAgent
  );
}

export function glancePropertiesToForm(
  props?: OpenStackGlanceHardwareProperties | null,
  osType?: 'linux' | 'windows',
): GlancePropertyFormValues {
  const hwDiskBus = props?.hw_disk_bus ?? '';
  const hwVifModel = props?.hw_vif_model ?? '';
  const hwMachineType = props?.hw_machine_type ?? '';
  const hwVideoModel = props?.hw_video_model ?? '';
  const hwQemuGuestAgent = props?.hw_qemu_guest_agent ?? '';
  const base: GlancePropertyFormValues = {
    compatibilityPreset: 'default',
    hwDiskBus,
    hwVifModel,
    hwMachineType,
    hwVideoModel,
    osType: props?.os_type ?? osType,
    hwQemuGuestAgent,
  };
  return {
    ...base,
    compatibilityPreset: matchesLegacyOsPreset(base) ? 'legacy_os' : 'default',
  };
}

export function OpenStackGlancePropertyFields({
  value,
  onChange,
  disabled,
  showOsType = false,
}: {
  value: GlancePropertyFormValues;
  onChange: (next: GlancePropertyFormValues) => void;
  disabled?: boolean;
  showOsType?: boolean;
}) {
  function updateField(patch: Partial<GlancePropertyFormValues>) {
    const next: GlancePropertyFormValues = { ...value, ...patch };
    onChange({
      ...next,
      compatibilityPreset: matchesLegacyOsPreset(next) ? 'legacy_os' : 'default',
    });
  }

  return (
    <div className="grid gap-3 rounded-[var(--radius)] border border-border/80 bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">Glance 硬件属性（兼容老旧靶机）</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={value.compatibilityPreset === 'legacy_os' ? 'secondary' : 'outline'}
            disabled={disabled}
            onClick={() =>
              onChange({
                ...value,
                ...LEGACY_OS_GLANCE_FORM_PRESET,
              })
            }
          >
            <Sparkles aria-hidden="true" className="size-3.5" />
            老系统兼容（WinXP / 2003 / 老 Linux）
          </Button>
          {value.compatibilityPreset === 'legacy_os' || value.hwDiskBus || value.hwVifModel || value.hwMachineType || value.hwVideoModel || value.hwQemuGuestAgent ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => onChange({ ...DEFAULT_GLANCE_PROPERTY_FORM, osType: value.osType })}
            >
              恢复默认
            </Button>
          ) : null}
        </div>
      </div>

      <div className={showOsType ? 'grid gap-2.5 sm:grid-cols-3' : 'grid gap-2.5 sm:grid-cols-6'}>
        {showOsType ? (
          <div className="grid min-w-0 gap-1">
            <Label htmlFor="glance-os-type" className="text-xs">os_type</Label>
            <AdminSelectField
              id="glance-os-type"
              ariaLabel="os_type"
              disabled={disabled}
              className="h-8 w-full min-w-0 text-xs"
              value={value.osType ?? 'linux'}
              options={[
                { label: 'linux', value: 'linux' },
                { label: 'windows', value: 'windows' },
              ]}
              onValueChange={next => onChange({ ...value, osType: next === 'windows' ? 'windows' : 'linux' })}
            />
          </div>
        ) : null}

        <div className={showOsType ? 'grid min-w-0 gap-1' : 'grid min-w-0 gap-1 sm:col-span-2'}>
          <Label htmlFor="glance-disk-bus" className="text-xs">磁盘总线（hw_disk_bus）</Label>
          <AdminSelectField
            id="glance-disk-bus"
            ariaLabel="hw_disk_bus"
            disabled={disabled}
            className="h-8 w-full min-w-0 text-xs"
            emptyOptionLabel="默认（不指定）"
            value={value.hwDiskBus}
            options={[
              { label: 'virtio', value: 'virtio' },
              { label: 'sata', value: 'sata' },
              { label: 'ide', value: 'ide' },
              { label: 'scsi', value: 'scsi' },
            ]}
            onValueChange={next => updateField({ hwDiskBus: next as GlancePropertyFormValues['hwDiskBus'] })}
          />
        </div>

        <div className={showOsType ? 'grid min-w-0 gap-1' : 'grid min-w-0 gap-1 sm:col-span-2'}>
          <Label htmlFor="glance-vif-model" className="text-xs">网卡型号（hw_vif_model）</Label>
          <AdminSelectField
            id="glance-vif-model"
            ariaLabel="hw_vif_model"
            disabled={disabled}
            className="h-8 w-full min-w-0 text-xs"
            emptyOptionLabel="默认（不指定）"
            value={value.hwVifModel}
            options={[
              { label: 'virtio', value: 'virtio' },
              { label: 'e1000', value: 'e1000' },
              { label: 'rtl8139', value: 'rtl8139' },
            ]}
            onValueChange={next => updateField({ hwVifModel: next as GlancePropertyFormValues['hwVifModel'] })}
          />
        </div>

        <div className={showOsType ? 'grid min-w-0 gap-1' : 'grid min-w-0 gap-1 sm:col-span-2'}>
          <Label htmlFor="glance-machine-type" className="text-xs">机型架构（hw_machine_type）</Label>
          <AdminSelectField
            id="glance-machine-type"
            ariaLabel="hw_machine_type"
            disabled={disabled}
            className="h-8 w-full min-w-0 text-xs"
            emptyOptionLabel="默认（不指定）"
            value={value.hwMachineType}
            options={[
              { label: 'pc', value: 'pc' },
              { label: 'q35', value: 'q35' },
            ]}
            onValueChange={next => updateField({ hwMachineType: next as GlancePropertyFormValues['hwMachineType'] })}
          />
        </div>

        <div className={showOsType ? 'grid min-w-0 gap-1' : 'grid min-w-0 gap-1 sm:col-span-3'}>
          <Label htmlFor="glance-video-model" className="text-xs">显卡型号（hw_video_model）</Label>
          <AdminSelectField
            id="glance-video-model"
            ariaLabel="hw_video_model"
            disabled={disabled}
            className="h-8 w-full min-w-0 text-xs"
            emptyOptionLabel="默认（不指定）"
            value={value.hwVideoModel}
            options={[
              { label: 'cirrus', value: 'cirrus' },
              { label: 'vga', value: 'vga' },
              { label: 'qxl', value: 'qxl' },
              { label: 'virtio', value: 'virtio' },
            ]}
            onValueChange={next => updateField({ hwVideoModel: next as GlancePropertyFormValues['hwVideoModel'] })}
          />
        </div>

        <div className={showOsType ? 'grid min-w-0 gap-1' : 'grid min-w-0 gap-1 sm:col-span-3'}>
          <Label htmlFor="glance-qga" className="text-xs">QEMU Guest Agent</Label>
          <AdminSelectField
            id="glance-qga"
            ariaLabel="hw_qemu_guest_agent"
            disabled={disabled}
            className="h-8 w-full min-w-0 text-xs"
            emptyOptionLabel="默认（不指定）"
            value={value.hwQemuGuestAgent}
            options={[
              { label: 'yes', value: 'yes' },
              { label: 'no', value: 'no' },
            ]}
            onValueChange={next => updateField({ hwQemuGuestAgent: next as GlancePropertyFormValues['hwQemuGuestAgent'] })}
          />
        </div>
      </div>
    </div>
  );
}

export function OpenStackGlancePropertiesDialog({
  apiBaseUrl,
  token,
  asset,
  onClose,
  onSaved,
}: {
  apiBaseUrl: string;
  token: string;
  asset: PlatformImageAsset;
  onClose: () => void;
  onSaved: (updated: PlatformImageAsset) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState<GlancePropertyFormValues>(() =>
    glancePropertiesToForm(null, asset.osType === 'windows' ? 'windows' : 'linux'),
  );
  const tokenRef = useRef(token);
  tokenRef.current = token;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void fetchPlatformImageOpenStackProperties(apiBaseUrl, tokenRef.current, asset.id)
      .then(result => {
        if (!active) return;
        setForm(glancePropertiesToForm(result.glanceProperties, asset.osType === 'windows' ? 'windows' : 'linux'));
      })
      .catch(failure => {
        if (!active) return;
        setError(failure instanceof Error ? failure.message : '读取镜像硬件属性失败。');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [apiBaseUrl, asset.id, asset.osType]);

  async function handleSave() {
    if (saving || loading) return;
    setSaving(true);
    setError('');
    try {
      const updated = await updatePlatformImageOpenStackProperties(apiBaseUrl, tokenRef.current, asset.id, {
        compatibilityPreset: form.compatibilityPreset,
        hwDiskBus: form.hwDiskBus || null,
        hwVifModel: form.hwVifModel || null,
        hwMachineType: form.hwMachineType || null,
        hwVideoModel: form.hwVideoModel || null,
        ...(form.osType ? { osType: form.osType } : {}),
        hwQemuGuestAgent: form.hwQemuGuestAgent || null,
      });
      onSaved(updated);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '更新镜像硬件属性失败。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <AdminDialog
      open
      size="standard"
      title={`编辑硬件属性 · ${asset.displayName}`}
      description="仅对新建实例生效。"
      pending={saving}
      onOpenChange={open => {
        if (!open && !saving) onClose();
      }}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            取消
          </Button>
          <Button type="button" disabled={saving || loading} onClick={() => void handleSave()}>
            {saving ? '保存中…' : '保存属性'}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        {loading ? (
          <p className="text-sm text-muted-foreground">正在读取 Glance 硬件属性…</p>
        ) : (
          <OpenStackGlancePropertyFields value={form} onChange={setForm} disabled={saving} showOsType />
        )}
        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}
      </div>
    </AdminDialog>
  );
}

export type OpenStackUploadProgress = {
  percent: number;
  label: string;
  uploadedSegments?: number;
  totalSegments?: number;
};

function xhrPutBlob(input: {
  url: string;
  headers: Record<string, string>;
  body: Blob;
  onProgress?: (loaded: number, total: number) => void;
}) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', input.url);
    Object.entries(input.headers).forEach(([key, value]) => request.setRequestHeader(key, value));
    request.upload.onprogress = event => {
      if (event.lengthComputable && input.onProgress) {
        input.onProgress(event.loaded, event.total);
      }
    };
    request.onerror = () => reject(new Error('镜像文件上传失败，请检查网络连接。'));
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) {
        resolve();
        return;
      }
      reject(new Error(`镜像文件上传失败（HTTP ${request.status}）。`));
    };
    request.send(input.body);
  });
}

export async function uploadOpenStackImageFile(input: {
  apiBaseUrl: string;
  token: string;
  workspaceId?: string;
  session: ImageImportUploadSession;
  file: File;
  onProgress: (progress: OpenStackUploadProgress) => void;
}) {
  const { apiBaseUrl, token, workspaceId, session, file, onProgress } = input;
  const upload = session.upload;

  if (upload.strategy === 'swift_slo') {
    const segmentSize = upload.segmentSizeBytes ?? 64 * 1024 * 1024;
    const totalSegments = upload.segmentCount ?? Math.max(1, Math.ceil(file.size / segmentSize));
    const uploadedPartSet = new Set<number>();
    try {
      const existing = await fetchImageImportSloSegments(apiBaseUrl, token, session.job.id, workspaceId);
      for (const part of existing.uploadedParts) {
        uploadedPartSet.add(part.partNumber);
      }
    } catch {
      // Proceed with fresh upload if status check is unavailable.
    }

    let uploadedBytes = 0;
    for (let partNumber = 1; partNumber <= totalSegments; partNumber += 1) {
      const start = (partNumber - 1) * segmentSize;
      const end = Math.min(file.size, start + segmentSize);
      const partLength = end - start;
      if (uploadedPartSet.has(partNumber)) {
        uploadedBytes += partLength;
        const percent = Math.min(100, Math.round((uploadedBytes / Math.max(1, file.size)) * 100));
        onProgress({
          percent,
          label: `Swift 分段断点续传：跳过已上传分片 ${partNumber}/${totalSegments}（${percent}%）`,
          uploadedSegments: partNumber,
          totalSegments,
        });
        continue;
      }

      const signed = await signImageImportSloSegmentUrl(apiBaseUrl, token, session.job.id, partNumber, workspaceId);
      const blob = file.slice(start, end);
      await xhrPutBlob({
        url: signed.url,
        headers: signed.headers,
        body: blob,
        onProgress: loaded => {
          const currentBytes = uploadedBytes + loaded;
          const percent = Math.min(99, Math.round((currentBytes / Math.max(1, file.size)) * 100));
          onProgress({
            percent,
            label: `Swift 分段上传中（分片 ${partNumber}/${totalSegments}）：${percent}%`,
            uploadedSegments: partNumber - 1,
            totalSegments,
          });
        },
      });
      uploadedBytes += partLength;
      const percent = Math.min(100, Math.round((uploadedBytes / Math.max(1, file.size)) * 100));
      onProgress({
        percent,
        label: `Swift 分段上传（分片 ${partNumber}/${totalSegments}）：${percent}%`,
        uploadedSegments: partNumber,
        totalSegments,
      });
    }
    return;
  }

  const streamUrl = upload.url.startsWith('http') ? upload.url : `${apiBaseUrl}${upload.url}`;
  const authHeaders = createAdminHeaders(token, workspaceId ?? null);
  const streamHeaders: Record<string, string> = {
    Authorization: authHeaders.Authorization,
    ...(authHeaders['x-cloud-workspace-id'] ? { 'x-cloud-workspace-id': authHeaders['x-cloud-workspace-id'] } : {}),
    ...upload.headers,
    'Content-Type': upload.headers['Content-Type'] || 'application/octet-stream',
  };

  await xhrPutBlob({
    url: streamUrl,
    headers: streamHeaders,
    body: file,
    onProgress: (loaded, total) => {
      const percent = Math.min(100, Math.round((loaded / Math.max(1, total)) * 100));
      onProgress({
        percent,
        label: `流式上传到 OpenStack Glance：${percent}%`,
      });
    },
  });
}

const exportStatusLabel: Record<ImageExportTask['status'], string> = {
  exporting: '导出中',
  ready: '可下载',
  failed: '失败',
  cancelled: '已取消',
  expired: '已过期',
};

export function OpenStackImageExportsDialog({
  apiBaseUrl,
  token,
  open,
  initialAsset,
  onOpenChange,
}: {
  apiBaseUrl: string;
  token: string;
  open: boolean;
  initialAsset?: PlatformImageAsset | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [tasks, setTasks] = useState<ImageExportTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  async function loadTasks() {
    const seq = ++loadSeqRef.current;
    try {
      const items = await fetchImageExports(apiBaseUrl, tokenRef.current);
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setTasks(items);
      setError('');
    } catch (failure) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(failure instanceof Error ? failure.message : '加载镜像导出任务失败。');
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    void loadTasks();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [open, apiBaseUrl]);

  useEffect(() => {
    if (!open) return;
    const activeTasks = tasks.filter(task => task.status === 'exporting');
    if (activeTasks.length === 0) return;
    let active = true;
    const cancel = scheduleVisibleTimeout(() => {
      void Promise.all(activeTasks.map(task => fetchImageExport(apiBaseUrl, tokenRef.current, task.id).catch(() => task))).then(
        updated => {
          if (!active || !mountedRef.current) return;
          setTasks(prev => prev.map(item => updated.find(next => next.id === item.id) ?? item));
        },
      );
    }, 3000);
    return () => {
      active = false;
      cancel();
    };
  }, [open, tasks, apiBaseUrl]);

  async function handleStartExport(asset: PlatformImageAsset) {
    if (creating) return;
    setCreating(true);
    setError('');
    try {
      const created = await createImageExport(apiBaseUrl, tokenRef.current, {
        platformImageAssetId: asset.id,
      });
      if (!mountedRef.current) return;
      setTasks(prev => [created, ...prev.filter(item => item.id !== created.id)]);
    } catch (failure) {
      if (mountedRef.current) setError(failure instanceof Error ? failure.message : '发起镜像导出失败。');
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  }

  async function handleCancel(task: ImageExportTask) {
    setBusyId(task.id);
    setError('');
    try {
      const updated = await cancelImageExport(apiBaseUrl, tokenRef.current, task.id);
      if (!mountedRef.current) return;
      setTasks(prev => prev.map(item => (item.id === updated.id ? updated : item)));
    } catch (failure) {
      if (mountedRef.current) setError(failure instanceof Error ? failure.message : '取消导出任务失败。');
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }

  async function handleDownload(task: ImageExportTask) {
    if (task.mode === 'swift_temp_url' && task.downloadUrl) {
      if (!/^https?:\/\//i.test(task.downloadUrl)) {
        setError('下载链接协议无效，请刷新后重试。');
        return;
      }
      window.open(task.downloadUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    setBusyId(task.id);
    setError('');
    try {
      const blob = await downloadImageExportStream(apiBaseUrl, tokenRef.current, task.id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = task.fileName || `${task.displayName}.${task.diskFormat || 'qcow2'}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (failure) {
      if (mountedRef.current) setError(failure instanceof Error ? failure.message : '流式下载镜像失败。');
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  }

  return (
    <AdminDialog
      open={open}
      size="standard"
      title="导出虚拟机镜像"
      onOpenChange={onOpenChange}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void loadTasks()}>
            <RefreshCw aria-hidden="true" className="size-3.5" />
            刷新任务
          </Button>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="grid gap-3">
        {initialAsset ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-border/80 bg-muted/20 p-3">
            <div className="min-w-0">
              <div className="text-sm font-medium">{initialAsset.displayName}</div>
              <div className="font-mono text-xs text-muted-foreground">{initialAsset.imageId}</div>
            </div>
            <Button type="button" size="sm" disabled={creating} onClick={() => void handleStartExport(initialAsset)}>
              <Download aria-hidden="true" className="size-3.5" />
              {creating ? '正在创建导出任务…' : '发起镜像导出'}
            </Button>
          </div>
        ) : null}

        {error ? <AdminNotice tone="error">{error}</AdminNotice> : null}

        {loading ? (
          <p className="text-sm text-muted-foreground">正在加载导出任务…</p>
        ) : tasks.length === 0 ? (
          <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
            <History aria-hidden="true" className="size-4" />
            <span>暂无虚拟机镜像导出记录。</span>
          </div>
        ) : (
          <ul className="grid max-h-80 gap-2 overflow-y-auto">
            {tasks.map(task => (
              <li key={task.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius)] border border-border/70 p-2.5 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{task.displayName}</span>
                    <Badge variant={task.status === 'ready' ? 'default' : 'secondary'}>
                      {exportStatusLabel[task.status] ?? task.status}
                    </Badge>
                    <Badge variant="outline">
                      {task.mode === 'swift_temp_url' ? 'Swift 临时链接' : '流式下载'}
                    </Badge>
                  </div>
                  <div className="mt-1 text-muted-foreground">
                    {task.fileName} · {task.diskFormat.toUpperCase()} · 创建于 {formatAdminDateTime(task.createdAt)}
                  </div>
                  {task.errorMessage ? <p className="mt-1 text-destructive">{task.errorMessage}</p> : null}
                </div>
                <div className="flex items-center gap-1.5">
                  {task.status === 'ready' ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyId === task.id}
                      onClick={() => void handleDownload(task)}
                    >
                      <Download aria-hidden="true" className="size-3.5" />
                      {task.mode === 'swift_temp_url' ? '打开下载链接' : '流式下载'}
                    </Button>
                  ) : null}
                  {task.status === 'exporting' ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busyId === task.id}
                      onClick={() => void handleCancel(task)}
                    >
                      <XCircle aria-hidden="true" className="size-3.5" />
                      取消导出
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AdminDialog>
  );
}
