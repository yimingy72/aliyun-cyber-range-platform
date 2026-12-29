'use client';

import type React from 'react';
import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import { minimumSystemDiskSize } from '@/lib/cloud-execution-policy';
import { buildContainerImageSelectOptions } from '@/lib/container-image-options';
import type {
  CloudProvider,
  InstanceTypeAvailabilitySnapshot,
  OpenStackContainerImage,
  OpenStackDiscoveryPayload,
  PlatformImageAsset,
} from '@/lib/admin-types';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminFormField } from '../shared/admin-form-field';
import { AdminNotice } from '../shared/admin-notice';
import { AdminSelectField } from '../shared/admin-select-field';
import { ContentActivity } from '../shared/content-activity';
import {
  buildPlatformImageOptionLabel,
  findPlatformImageAsset,
  type ContainerCreateFormState,
  type CreateDialogState,
  type CreateInstanceKind,
  type InstanceTypeCheck,
} from './single-instance-helpers';

export function SingleInstanceCreateDialog({
  provider,
  supportsSingleContainers,
  createInstanceKind,
  onCreateInstanceKindChange,
  canProvision,
  isSubmitting,
  canReplayLaunch,
  createForm,
  onUpdateCreateForm,
  createFormError,
  enabledPlatformImages,
  hasLoadedPlatformImages,
  imageLoadError,
  onRetryImageLoad,
  useOpenStackFlavorPicker,
  enabledOpenStackFlavors,
  selectedOpenStackFlavor,
  onSelectOpenStackFlavor,
  instanceTypeAvailability,
  lookupError,
  currentCheck,
  validSpec,
  onRetrySpecCheck,
  isPlatformPortMappingWorkspace,
  onSubmitVm,
  containerImages,
  containerCreateForm,
  onContainerFormChange,
  containerCreateBusy,
  containerCreateError,
  onSubmitContainer,
  onClose,
}: {
  provider: CloudProvider;
  supportsSingleContainers: boolean;
  createInstanceKind: CreateInstanceKind;
  onCreateInstanceKindChange: (kind: CreateInstanceKind) => void;
  canProvision: boolean;
  isSubmitting: boolean;
  canReplayLaunch: boolean;
  createForm: CreateDialogState;
  onUpdateCreateForm: <K extends keyof CreateDialogState>(field: K, value: CreateDialogState[K]) => void;
  createFormError: string | null;
  enabledPlatformImages: PlatformImageAsset[];
  hasLoadedPlatformImages: boolean;
  imageLoadError: boolean;
  onRetryImageLoad: () => void;
  useOpenStackFlavorPicker: boolean;
  enabledOpenStackFlavors: OpenStackDiscoveryPayload['flavors'];
  selectedOpenStackFlavor: OpenStackDiscoveryPayload['flavors'][number] | null;
  onSelectOpenStackFlavor: (flavorId: string) => void;
  instanceTypeAvailability: InstanceTypeAvailabilitySnapshot | null;
  lookupError: string | null;
  currentCheck: InstanceTypeCheck | null;
  validSpec: boolean;
  onRetrySpecCheck: () => void;
  isPlatformPortMappingWorkspace: boolean;
  onSubmitVm: (event: React.FormEvent<HTMLFormElement>) => void;
  containerImages: OpenStackContainerImage[];
  containerCreateForm: ContainerCreateFormState;
  onContainerFormChange: (updater: (prev: ContainerCreateFormState) => ContainerCreateFormState) => void;
  containerCreateBusy: boolean;
  containerCreateError: string | null;
  onSubmitContainer: (event: React.FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
}) {
  const isContainerMode = supportsSingleContainers && createInstanceKind === 'container';
  const minDisk = minimumSystemDiskSize(provider, findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages));

  return (
    <AdminDialog
      open
      size="wide"
      pending={isContainerMode ? containerCreateBusy : isSubmitting}
      title="创建实例"
      onOpenChange={(open) => { if (!open && !isSubmitting && !containerCreateBusy) onClose(); }}
      footer={isContainerMode ? (
        <>
          <Button disabled={containerCreateBusy} type="button" variant="outline" onClick={onClose}>取消</Button>
          <Button disabled={!canProvision || containerCreateBusy} form="create-single-container-form" type="submit">
            {containerCreateBusy ? '正在提交…' : '确认启动容器'}
          </Button>
        </>
      ) : (
        <>
          <Button disabled={isSubmitting} type="button" variant="outline" onClick={onClose}>取消</Button>
          <Button
            disabled={!canProvision || isSubmitting || (!canReplayLaunch && (!enabledPlatformImages.length || (useOpenStackFlavorPicker ? !selectedOpenStackFlavor : !instanceTypeAvailability?.exactAvailable)))}
            form="single-instance-create-form"
            formNoValidate={canReplayLaunch}
            type="submit"
          >
            {canReplayLaunch && !isSubmitting ? '查询原请求' : '确认创建'}
          </Button>
        </>
      )}
    >
      {supportsSingleContainers ? (
        <div className="mb-3 flex items-center gap-2 border-b pb-3" role="tablist" aria-label="实例类型">
          <Button type="button" role="tab" size="sm" aria-selected={createInstanceKind === 'vm'} variant={createInstanceKind === 'vm' ? 'default' : 'outline'} disabled={isSubmitting || containerCreateBusy} onClick={() => onCreateInstanceKindChange('vm')}>虚拟机 (VM)</Button>
          <Button type="button" role="tab" size="sm" aria-selected={createInstanceKind === 'container'} variant={createInstanceKind === 'container' ? 'default' : 'outline'} disabled={isSubmitting || containerCreateBusy} onClick={() => onCreateInstanceKindChange('container')}>容器</Button>
        </div>
      ) : null}

      {isContainerMode ? (
        <form id="create-single-container-form" className="grid gap-3 sm:grid-cols-2" aria-label="创建容器实例表单" aria-busy={containerCreateBusy} onSubmit={onSubmitContainer}>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="ctr-name">容器实例名称</Label>
            <Input autoFocus id="ctr-name" required disabled={containerCreateBusy} placeholder="例如：DVWA Web 实操容器" value={containerCreateForm.name} onChange={(e) => onContainerFormChange((p) => ({ ...p, name: e.target.value }))} />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="ctr-image">容器镜像</Label>
            {containerImages.length > 0 ? (
              <AdminSelectField id="ctr-image" ariaLabel="容器镜像" disabled={containerCreateBusy} emptyOptionLabel="请选择容器镜像" value={containerCreateForm.image} options={buildContainerImageSelectOptions(containerImages)} onValueChange={(v) => onContainerFormChange((p) => ({ ...p, image: v }))} />
            ) : (
              <Input id="ctr-image" required disabled={containerCreateBusy} placeholder="例如：registry.internal:5000/labs/dvwa:latest" value={containerCreateForm.image} onChange={(e) => onContainerFormChange((p) => ({ ...p, image: e.target.value }))} />
            )}
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="ctr-access-mode">暴露方式</Label>
            <AdminSelectField id="ctr-access-mode" ariaLabel="暴露方式" disabled={containerCreateBusy} value={containerCreateForm.accessMode} options={[{ label: 'HTTP 鉴权反代', value: 'http_proxy' }, { label: '纯 TCP 端口转发', value: 'tcp_port_forward' }, { label: '仅内网隔离', value: 'none' }]} onValueChange={(v) => onContainerFormChange((p) => ({ ...p, accessMode: v as ContainerCreateFormState['accessMode'] }))} />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor="ctr-port">容器服务端口</Label>
            <Input id="ctr-port" type="number" min="1" max="65535" disabled={containerCreateBusy || containerCreateForm.accessMode === 'none'} value={containerCreateForm.containerPort} onChange={(e) => onContainerFormChange((p) => ({ ...p, containerPort: e.target.value }))} />
          </div>
          <div className="grid gap-3 sm:col-span-2 sm:grid-cols-3">
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="ctr-cpu">CPU 配额（核）</Label>
              <Input id="ctr-cpu" type="number" min="0.25" step="0.25" disabled={containerCreateBusy} value={containerCreateForm.cpuLimit} onChange={(e) => onContainerFormChange((p) => ({ ...p, cpuLimit: e.target.value }))} />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="ctr-mem">内存配额（MiB）</Label>
              <Input id="ctr-mem" type="number" min="64" step="64" disabled={containerCreateBusy} value={containerCreateForm.memoryLimitMb} onChange={(e) => onContainerFormChange((p) => ({ ...p, memoryLimitMb: e.target.value }))} />
            </div>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor="ctr-disk">磁盘配额（GiB）</Label>
              <Input id="ctr-disk" type="number" min="1" max="200" disabled={containerCreateBusy} value={containerCreateForm.diskQuotaGb} onChange={(e) => onContainerFormChange((p) => ({ ...p, diskQuotaGb: e.target.value }))} />
            </div>
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="ctr-env">环境变量（每行 KEY=VALUE，可选）</Label>
            <Textarea id="ctr-env" rows={3} disabled={containerCreateBusy} className="font-mono text-xs" placeholder={'FLAG=flag{demo}\nAPP_ENV=training'} value={containerCreateForm.envText} onChange={(e) => onContainerFormChange((p) => ({ ...p, envText: e.target.value }))} />
          </div>
          {containerCreateError ? <AdminNotice tone="error" className="sm:col-span-2">{containerCreateError}</AdminNotice> : null}
        </form>
      ) : (
        <form id="single-instance-create-form" className="grid gap-3 sm:grid-cols-6" aria-label="创建实例表单" aria-busy={isSubmitting} onSubmit={onSubmitVm}>
          <AdminFormField className="sm:col-span-3" label="实例名" htmlFor="single-instance-name" required>
            <Input autoFocus id="single-instance-name" aria-label="实例名" placeholder="例如：训练环境" value={createForm.name} onChange={(e) => onUpdateCreateForm('name', e.target.value)} required />
          </AdminFormField>
          <AdminFormField className="sm:col-span-3" label="主机名" htmlFor="single-instance-host-name">
            <Input id="single-instance-host-name" aria-label="主机名" placeholder="可选，使用镜像默认值" value={createForm.hostName} onChange={(e) => onUpdateCreateForm('hostName', e.target.value)} />
          </AdminFormField>
          <AdminFormField className="sm:col-span-6" label="镜像" htmlFor="single-instance-image" required>
            <Combobox
              id="single-instance-image"
              ariaLabel="镜像"
              options={enabledPlatformImages.map((img) => ({
                value: buildPlatformImageOptionLabel(img),
                label: img.regionId ? `${img.displayName} · ${cloudRegionLabel(img.regionId)}` : img.displayName,
                description: img.imageId,
              }))}
              value={createForm.platformImageQuery}
              onValueChange={(v) => onUpdateCreateForm('platformImageQuery', v)}
              placeholder="搜索或选择平台镜像"
              disabled={!enabledPlatformImages.length}
              required
            />
          </AdminFormField>
          {useOpenStackFlavorPicker ? (
            <>
              <AdminFormField className="sm:col-span-3" label="OpenStack 规格（Flavor）" htmlFor="single-instance-openstack-flavor" required>
                <AdminSelectField
                  id="single-instance-openstack-flavor"
                  ariaLabel="OpenStack 规格"
                  value={selectedOpenStackFlavor?.id ?? ''}
                  options={enabledOpenStackFlavors.map((f) => ({ label: `${f.name} · ${f.vcpus} vCPU / ${Math.max(1, Math.round((Number.isFinite(f.ram) ? f.ram : 1024) / 1024))} GiB`, value: f.id }))}
                  onValueChange={onSelectOpenStackFlavor}
                />
              </AdminFormField>
              <AdminFormField className="sm:col-span-2" label="磁盘大小" htmlFor="single-instance-disk">
                <div className="relative">
                  <Input className="pr-8" id="single-instance-disk" aria-label="磁盘大小" type="number" min={Math.max(10, minDisk)} max={2048} value={createForm.systemDiskSize} onChange={(e) => onUpdateCreateForm('systemDiskSize', e.target.value)} />
                  <span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span>
                </div>
              </AdminFormField>
            </>
          ) : (
            <>
              <AdminFormField className="sm:col-span-3" label="CPU / 内存" required>
                <div className="grid grid-cols-2 gap-2">
                  <div className="relative"><Input className="pr-8" aria-label="CPU" type="number" min="1" value={createForm.cpu} onChange={(e) => onUpdateCreateForm('cpu', e.target.value)} required /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">核</span></div>
                  <div className="relative"><Input className="pr-8" aria-label="内存" type="number" min="1" value={createForm.memory} onChange={(e) => onUpdateCreateForm('memory', e.target.value)} required /><span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span></div>
                </div>
              </AdminFormField>
              <AdminFormField className="sm:col-span-2" label="磁盘大小" htmlFor="single-instance-disk">
                <div className="relative">
                  <Input className="pr-8" id="single-instance-disk" aria-label="磁盘大小" type="number" min={minDisk} value={createForm.systemDiskSize} onChange={(e) => onUpdateCreateForm('systemDiskSize', e.target.value)} />
                  <span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span>
                </div>
              </AdminFormField>
            </>
          )}
          <AdminFormField label="启动数量" htmlFor="single-instance-quantity" required>
            <Input className="max-w-28" id="single-instance-quantity" aria-label="启动实例数量" type="number" min="1" max="99" value={createForm.quantity} onChange={(e) => onUpdateCreateForm('quantity', e.target.value)} required />
          </AdminFormField>
          <AdminFormField className="sm:col-span-3" label="到期时间" htmlFor="single-instance-expire" required>
            <DateTimePicker id="single-instance-expire" aria-label="到期时间" value={createForm.expiresAt} onValueChange={(v) => onUpdateCreateForm('expiresAt', v)} required />
          </AdminFormField>
          <AdminFormField className="sm:col-span-3" label="密码" htmlFor="single-instance-password">
            <Input id="single-instance-password" aria-describedby="single-instance-password-help" autoComplete="new-password" type="password" placeholder="留空每台随机生成，自填 8–30 位、至少 3 类字符" value={createForm.password} onChange={(e) => onUpdateCreateForm('password', e.target.value)} />
            <span id="single-instance-password-help" className="sr-only">留空会为每台实例生成独立随机密码。自定义密码须为 8–30 位，并包含大写字母、小写字母、数字、特殊字符中的至少三类。</span>
          </AdminFormField>
          {isPlatformPortMappingWorkspace ? (
            <AdminFormField className="sm:col-span-6" label="额外映射端口（可选）" htmlFor="single-instance-extra-ports">
              <Input id="single-instance-extra-ports" aria-label="额外映射端口（可选）" placeholder="逗号分隔，如 80, 8080（最多 5 个，默认已映射 SSH 22 / RDP 3389）" value={createForm.extraMappedPorts} onChange={(e) => onUpdateCreateForm('extraMappedPorts', e.target.value)} />
            </AdminFormField>
          ) : null}
          <AdminFormField className="sm:col-span-6" label="备注" htmlFor="single-instance-remark">
            <Textarea className="min-h-14" id="single-instance-remark" aria-label="备注" placeholder="可选，填写用途或备注" value={createForm.remark} onChange={(e) => onUpdateCreateForm('remark', e.target.value)} rows={2} />
          </AdminFormField>
          {createFormError ? <AdminNotice tone="error" className="sm:col-span-6">{createFormError}</AdminNotice> : null}
          {imageLoadError ? (
            <AdminNotice tone="error" className="sm:col-span-6" actions={<Button type="button" size="sm" variant="outline" onClick={onRetryImageLoad}>重试</Button>}>镜像加载失败。</AdminNotice>
          ) : !hasLoadedPlatformImages ? (
            <ContentActivity label="正在加载可用镜像" />
          ) : !enabledPlatformImages.length ? (
            <p className="text-xs text-muted-foreground sm:col-span-6">请先前往镜像中心收录或启用平台镜像后，再创建实例。</p>
          ) : null}
          {!useOpenStackFlavorPicker ? (
            lookupError ? (
              <AdminNotice tone="warning" className="sm:col-span-6" actions={<Button type="button" size="sm" variant="outline" onClick={onRetrySpecCheck}>重新查询</Button>}>{lookupError}</AdminNotice>
            ) : instanceTypeAvailability?.exactAvailable === false ? (
              <AdminNotice tone="warning" className="sm:col-span-6">当前暂无 {instanceTypeAvailability.cpu} 核 / {instanceTypeAvailability.memory} G 的可用规格，请调整 CPU 或内存。</AdminNotice>
            ) : !currentCheck && enabledPlatformImages.length > 0 ? (
              <p className="text-xs text-muted-foreground sm:col-span-6" role="status">{validSpec ? '正在查询可用规格…' : 'CPU 核数和内存大小须为正整数。'}</p>
            ) : null
          ) : null}
        </form>
      )}
    </AdminDialog>
  );
}
