'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import type { CloudProvider } from '@/lib/admin-types';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { AdminSelectField } from '../shared/admin-select-field';
import { OpenStackGlancePropertyFields } from '../openstack-image-dialogs';
import { inferImageFormat, type ImageImportDialogDraft } from './image-center-helpers';

export function ImageImportDialog({
  draft,
  provider,
  providerName,
  objectStorageName,
  canImport,
  pending,
  progress,
  progressLabel,
  errorMessage,
  onUpdate,
  onClose,
  onSubmit,
}: {
  draft: ImageImportDialogDraft;
  provider: CloudProvider;
  providerName: string;
  objectStorageName: string;
  canImport: boolean;
  pending: boolean;
  progress: number | null;
  progressLabel: string;
  errorMessage: string;
  onUpdate: (patch: Partial<ImageImportDialogDraft>) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const isOpenStack = provider === 'openstack';
  const formatOptions = isOpenStack
    ? [{ label: 'QCOW2', value: 'qcow2' }, { label: 'RAW', value: 'raw' }, { label: 'VMDK', value: 'vmdk' }, { label: 'VHD', value: 'vhd' }, { label: 'ISO', value: 'iso' }]
    : [{ label: 'QCOW2', value: 'qcow2' }, { label: 'RAW', value: 'raw' }, { label: 'VHD', value: 'vhd' }];

  return (
    <AdminDialog
      open
      size={isOpenStack ? 'wide' : 'standard'}
      pending={pending}
      title="上传本地镜像"
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button disabled={pending} type="button" variant="outline" onClick={onClose}>取消</Button>
          <Button disabled={pending || !canImport} form="image-import-form" type="submit">
            {pending ? '正在处理…' : '上传并导入'}
          </Button>
        </>
      }
    >
      <form className="grid gap-3" id="image-import-form" onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
        <fieldset className={cn('grid gap-3 border-0 p-0', isOpenStack ? 'sm:grid-cols-2' : 'gap-4')} disabled={pending}>
          <div className={cn('grid min-w-0 gap-1.5', isOpenStack ? 'sm:col-span-2' : undefined)}>
            <Label htmlFor="image-import-file">系统盘镜像文件</Label>
            <Input
              autoFocus
              aria-label="系统盘镜像文件"
              className="h-auto py-2"
              id="image-import-file"
              type="file"
              accept={isOpenStack ? '.qcow2,.raw,.vmdk,.vhd,.iso' : '.qcow2,.raw,.vhd'}
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                const format = file ? inferImageFormat(file.name, provider) : null;
                onUpdate({
                  file,
                  ...(format ? { imageFormat: format } : {}),
                  ...(!draft.displayName.trim() && file ? { displayName: file.name.replace(/\.[^.]+$/, '') } : {}),
                });
              }}
              required
            />
            <small className="text-xs text-muted-foreground">{isOpenStack ? '支持 QCOW2、RAW、VMDK、VHD、ISO。' : '支持 QCOW2、RAW、VHD。'}</small>
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-name">镜像名</Label>
            <Input aria-label="上传镜像名" id="image-import-name" value={draft.displayName} onChange={(e) => onUpdate({ displayName: e.target.value })} required />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-host-name">默认主机名</Label>
            <Input aria-label="上传镜像默认主机名" id="image-import-host-name" value={draft.defaultHostName} onChange={(e) => onUpdate({ defaultHostName: e.target.value })} placeholder="可选，创建实例时使用" />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-password">默认登录密码</Label>
            <Input aria-label="上传镜像默认登录密码" id="image-import-password" type="password" value={draft.defaultPassword} onChange={(e) => onUpdate({ defaultPassword: e.target.value })} autoComplete="new-password" placeholder="可选，保存后不再回显" />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-description">备注</Label>
            <Input aria-label="上传镜像备注" id="image-import-description" value={draft.description} onChange={(e) => onUpdate({ description: e.target.value })} placeholder="镜像用途或来源说明" />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-os-type">操作系统</Label>
            <AdminSelectField ariaLabel="上传镜像操作系统" id="image-import-os-type" onValueChange={(v) => onUpdate({ osType: v as ImageImportDialogDraft['osType'] })} options={[{ label: 'Linux', value: 'linux' }, { label: 'Windows', value: 'windows' }]} value={draft.osType} />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-platform">系统版本 / 平台</Label>
            <Input aria-label="上传镜像系统版本" id="image-import-platform" value={draft.platform} onChange={(e) => onUpdate({ platform: e.target.value })} placeholder="例如 Ubuntu 22.04" />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-architecture">架构</Label>
            <AdminSelectField ariaLabel="上传镜像架构" id="image-import-architecture" onValueChange={(v) => onUpdate({ architecture: v as ImageImportDialogDraft['architecture'] })} options={[{ label: 'x86_64', value: 'x86_64' }, { label: 'arm64', value: 'arm64' }]} value={draft.architecture} />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-boot-mode">启动模式</Label>
            <AdminSelectField ariaLabel="上传镜像启动模式" id="image-import-boot-mode" onValueChange={(v) => onUpdate({ bootMode: v as ImageImportDialogDraft['bootMode'] })} options={[{ label: 'BIOS', value: 'BIOS' }, { label: 'UEFI', value: 'UEFI' }]} value={draft.bootMode} />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-format">镜像格式</Label>
            <AdminSelectField ariaLabel="上传镜像格式" id="image-import-format" onValueChange={(v) => onUpdate({ imageFormat: v as ImageImportDialogDraft['imageFormat'] })} options={formatOptions} value={draft.imageFormat} />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="image-import-system-disk-size">系统盘大小（GiB）</Label>
            <Input aria-label="上传镜像系统盘大小" id="image-import-system-disk-size" type="number" min="1" max="2048" value={draft.systemDiskSize} onChange={(e) => onUpdate({ systemDiskSize: e.target.value })} required />
          </div>
          {isOpenStack ? (
            <div className="sm:col-span-2">
              <OpenStackGlancePropertyFields value={draft.glance} disabled={pending} onChange={(next) => onUpdate({ glance: next })} />
            </div>
          ) : null}
        </fieldset>
        {progress !== null ? (
          <div className="image-import-progress" aria-live="polite">
            <span>
              {progressLabel || (progress < 100 ? `正在上传到 ${objectStorageName}：${progress}%` : `文件上传完成，正在提交${providerName}导入任务…`)}
            </span>
            <progress value={progress} max="100">{progress}%</progress>
          </div>
        ) : null}
        {errorMessage ? <AdminNotice tone="error" className="image-import-dialog-error">{errorMessage}</AdminNotice> : null}
      </form>
    </AdminDialog>
  );
}
