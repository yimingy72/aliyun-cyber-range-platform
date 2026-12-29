'use client';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AdminDialog } from './admin-dialog';
import { AdminNotice } from './admin-notice';

export type PackImageFormValues = {
  displayName: string;
  defaultHostName: string;
  defaultPassword: string;
  description: string;
};

const PACK_IMAGE_FIELDS = [
  { key: 'displayName', idSuffix: 'name', label: '镜像名', autoFocus: true },
  { key: 'defaultHostName', idSuffix: 'hostname', label: '默认主机名', placeholder: '留空则使用当前主机名' },
  { key: 'defaultPassword', idSuffix: 'password', label: '默认密码', placeholder: '留空则沿用原实例密码' },
  { key: 'description', idSuffix: 'description', label: '镜像备注', placeholder: '选填' },
] as const;

export function PackImageDialog({
  variant,
  values,
  pending,
  error,
  unconfirmed,
  showExportTasksButton = true,
  onChange,
  onClose,
  onOpenExportTasks,
  onConfirm,
}: {
  variant: 'single' | 'range';
  values: PackImageFormValues;
  pending: boolean;
  error: string | null;
  unconfirmed: boolean;
  showExportTasksButton?: boolean;
  onChange: (patch: Partial<PackImageFormValues>) => void;
  onClose: () => void;
  onOpenExportTasks?: () => void;
  onConfirm: () => void;
}) {
  const isSingle = variant === 'single';
  const controls = (
    <>
      {error ? <AdminNotice tone="error" className="mb-3">{error}</AdminNotice> : null}
      {error && showExportTasksButton && onOpenExportTasks ? (
        <Button type="button" variant="outline" disabled={pending} onClick={onOpenExportTasks}>
          查看导出记录
        </Button>
      ) : null}
      {isSingle ? (
        <div className="single-instance-dialog-grid">
          {PACK_IMAGE_FIELDS.map(({ key, idSuffix, label, ...rest }) => {
            const id = `single-instance-pack-image-${idSuffix}`;
            return (
              <div key={id} className="single-instance-form-row single-instance-form-row-full">
                <label className="single-instance-form-label" htmlFor={id}>{label}</label>
                <div className="single-instance-form-control">
                  <Input id={id} aria-label={label} value={values[key]} onChange={(e) => onChange({ [key]: e.target.value })} {...rest} />
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="template-workbench-dialog-grid">
          {PACK_IMAGE_FIELDS.map(({ key, label, ...rest }) => (
            <label key={key}>
              <span>{label}</span>
              <Input aria-label={label} value={values[key]} onChange={(e) => onChange({ [key]: e.target.value })} {...rest} />
            </label>
          ))}
        </div>
      )}
    </>
  );

  return (
    <AdminDialog
      open
      pending={pending}
      size={isSingle ? 'standard' : 'wide'}
      title={isSingle ? '打包为镜像' : '二次打包镜像'}
      onOpenChange={(open) => { if (!open) onClose(); }}
      footer={
        <>
          <Button disabled={pending} type="button" variant="outline" onClick={onClose}>取消</Button>
          <Button disabled={pending || unconfirmed || !values.displayName.trim()} type="button" onClick={onConfirm}>
            {pending ? '处理中...' : '确认打包'}
          </Button>
        </>
      }
    >
      {isSingle ? <div className="single-instance-dialog-body">{controls}</div> : controls}
    </AdminDialog>
  );
}
