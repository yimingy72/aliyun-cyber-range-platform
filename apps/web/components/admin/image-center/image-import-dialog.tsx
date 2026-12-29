'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import type { CloudProvider } from '@/lib/admin-types';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminNotice } from '../shared/admin-notice';
import { AdminTextField, LabeledSelectField } from '../shared/form-fields';
import { OpenStackGlancePropertyFields } from '../openstack-image-dialogs';
import { inferImageFormat, type ImageImportDialogDraft } from './image-center-helpers';

type ImageImportDialogProps = {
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
};

export function ImageImportDialog(p: ImageImportDialogProps) {
  const { draft, provider, pending, progress, onUpdate } = p;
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
      onOpenChange={(open) => !open && p.onClose()}
      footer={
        <>
          <Button disabled={pending} type="button" variant="outline" onClick={p.onClose}>取消</Button>
          <Button disabled={pending || !p.canImport} form="image-import-form" type="submit">{pending ? '正在处理…' : '上传并导入'}</Button>
        </>
      }
    >
      <form className="grid gap-3" id="image-import-form" onSubmit={(e) => { e.preventDefault(); p.onSubmit(); }}>
        <fieldset className={cn('grid gap-3 border-0 p-0', isOpenStack ? 'sm:grid-cols-2' : 'gap-4')} disabled={pending}>
          <div className={cn('grid min-w-0 gap-1.5', isOpenStack ? 'sm:col-span-2' : undefined)}>
            <Label htmlFor="image-import-file">系统盘镜像文件</Label>
            <Input
              autoFocus aria-label="系统盘镜像文件" className="h-auto py-2" id="image-import-file" type="file"
              accept={isOpenStack ? '.qcow2,.raw,.vmdk,.vhd,.iso' : '.qcow2,.raw,.vhd'} required
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                const format = file ? inferImageFormat(file.name, provider) : null;
                onUpdate({ file, ...(format ? { imageFormat: format } : {}), ...(!draft.displayName.trim() && file ? { displayName: file.name.replace(/\.[^.]+$/, '') } : {}) });
              }}
            />
            <small className="text-xs text-muted-foreground">{isOpenStack ? '支持 QCOW2、RAW、VMDK、VHD、ISO。' : '支持 QCOW2、RAW、VHD。'}</small>
          </div>
          <AdminTextField id="image-import-name" label="镜像名" aria-label="上传镜像名" value={draft.displayName} onChange={(displayName) => onUpdate({ displayName })} required />
          <AdminTextField
            id="image-import-host-name" label="默认主机名" aria-label="上传镜像默认主机名"
            value={draft.defaultHostName} onChange={(defaultHostName) => onUpdate({ defaultHostName })} placeholder="可选，创建实例时使用"
          />
          <AdminTextField
            id="image-import-password" label="默认登录密码" aria-label="上传镜像默认登录密码" type="password"
            value={draft.defaultPassword} onChange={(defaultPassword) => onUpdate({ defaultPassword })} autoComplete="new-password" placeholder="可选，保存后不再回显"
          />
          <AdminTextField
            id="image-import-description" label="备注" aria-label="上传镜像备注"
            value={draft.description} onChange={(description) => onUpdate({ description })} placeholder="镜像用途或来源说明"
          />
          <LabeledSelectField
            id="image-import-os-type" label="操作系统" ariaLabel="上传镜像操作系统" value={draft.osType}
            options={[{ label: 'Linux', value: 'linux' }, { label: 'Windows', value: 'windows' }]}
            onValueChange={(v) => onUpdate({ osType: v as ImageImportDialogDraft['osType'] })}
          />
          <AdminTextField
            id="image-import-platform" label="系统版本 / 平台" aria-label="上传镜像系统版本"
            value={draft.platform} onChange={(platform) => onUpdate({ platform })} placeholder="例如 Ubuntu 22.04"
          />
          <LabeledSelectField
            id="image-import-architecture" label="架构" ariaLabel="上传镜像架构" value={draft.architecture}
            options={[{ label: 'x86_64', value: 'x86_64' }, { label: 'arm64', value: 'arm64' }]}
            onValueChange={(v) => onUpdate({ architecture: v as ImageImportDialogDraft['architecture'] })}
          />
          <LabeledSelectField
            id="image-import-boot-mode" label="启动模式" ariaLabel="上传镜像启动模式" value={draft.bootMode}
            options={[{ label: 'BIOS', value: 'BIOS' }, { label: 'UEFI', value: 'UEFI' }]}
            onValueChange={(v) => onUpdate({ bootMode: v as ImageImportDialogDraft['bootMode'] })}
          />
          <LabeledSelectField
            id="image-import-format" label="镜像格式" ariaLabel="上传镜像格式" value={draft.imageFormat}
            options={formatOptions} onValueChange={(v) => onUpdate({ imageFormat: v as ImageImportDialogDraft['imageFormat'] })}
          />
          <AdminTextField
            id="image-import-system-disk-size" label="系统盘大小（GiB）" aria-label="上传镜像系统盘大小"
            type="number" min="1" max="2048" value={draft.systemDiskSize}
            onChange={(systemDiskSize) => onUpdate({ systemDiskSize })} required
          />
          {isOpenStack ? (
            <div className="sm:col-span-2">
              <OpenStackGlancePropertyFields value={draft.glance} disabled={pending} onChange={(glance) => onUpdate({ glance })} />
            </div>
          ) : null}
        </fieldset>
        {progress !== null ? (
          <div className="image-import-progress" aria-live="polite">
            <span>{p.progressLabel || (progress < 100 ? `正在上传到 ${p.objectStorageName}：${progress}%` : `文件上传完成，正在提交${p.providerName}导入任务…`)}</span>
            <progress value={progress} max="100">{progress}%</progress>
          </div>
        ) : null}
        {p.errorMessage ? <AdminNotice tone="error" className="image-import-dialog-error">{p.errorMessage}</AdminNotice> : null}
      </form>
    </AdminDialog>
  );
}
