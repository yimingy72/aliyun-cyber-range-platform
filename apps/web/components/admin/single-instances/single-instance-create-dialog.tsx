'use client';

import { Button } from '@/components/ui/button';
import { Combobox } from '@/components/ui/combobox';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import { minimumSystemDiskSize } from '@/lib/cloud-execution-policy';
import { buildContainerImageSelectOptions } from '@/lib/container-image-options';
import type { CloudProvider } from '@/lib/admin-types';
import { AdminDialog } from '../shared/admin-dialog';
import { AdminFormField } from '../shared/admin-form-field';
import { AdminNotice } from '../shared/admin-notice';
import { AdminSelectField } from '../shared/admin-select-field';
import { ContentActivity } from '../shared/content-activity';
import { AdminTextField, LabeledSelectField } from '../shared/form-fields';
import {
  buildPlatformImageOptionLabel, findPlatformImageAsset,
  type ContainerCreateFormState, type CreateInstanceKind,
} from './single-instance-helpers';
import type { useContainerLeases } from './use-container-leases';
import type { useSingleInstanceCreate } from './use-single-instance-create';

export function SingleInstanceCreateDialog(p: {
  provider: CloudProvider; supportsSingleContainers: boolean; createInstanceKind: CreateInstanceKind;
  onCreateInstanceKindChange: (kind: CreateInstanceKind) => void; canProvision: boolean; isPlatformPortMappingWorkspace: boolean;
  vmCreate: ReturnType<typeof useSingleInstanceCreate>; ctr: ReturnType<typeof useContainerLeases>; onClose: () => void;
}) {
  const { vmCreate: vm, ctr, canProvision } = p;
  const { createForm, isSubmitting, canReplayLaunch, enabledPlatformImages, useOpenStackFlavorPicker, selectedOpenStackFlavor, instanceTypeAvailability } = vm;
  const { containerCreateForm, containerCreateBusy } = ctr;
  const isContainerMode = p.supportsSingleContainers && p.createInstanceKind === 'container';
  const minDisk = minimumSystemDiskSize(p.provider, findPlatformImageAsset(createForm.platformImageQuery, enabledPlatformImages));
  const setCtr = <K extends keyof ContainerCreateFormState>(k: K, v: ContainerCreateFormState[K]) =>
    ctr.setContainerCreateForm((prev) => ({ ...prev, [k]: v }));

  return (
    <AdminDialog open size="wide" pending={isContainerMode ? containerCreateBusy : isSubmitting} title="创建实例"
      onOpenChange={(open) => { if (!open && !isSubmitting && !containerCreateBusy) p.onClose(); }}
      footer={isContainerMode ? (
        <>
          <Button disabled={containerCreateBusy} type="button" variant="outline" onClick={p.onClose}>取消</Button>
          <Button disabled={!canProvision || containerCreateBusy} form="create-single-container-form" type="submit">{containerCreateBusy ? '正在提交…' : '确认启动容器'}</Button>
        </>
      ) : (
        <>
          <Button disabled={isSubmitting} type="button" variant="outline" onClick={p.onClose}>取消</Button>
          <Button
            disabled={!canProvision || isSubmitting || (!canReplayLaunch && (!enabledPlatformImages.length || (useOpenStackFlavorPicker ? !selectedOpenStackFlavor : !instanceTypeAvailability?.exactAvailable)))}
            form="single-instance-create-form" formNoValidate={canReplayLaunch} type="submit"
          >
            {canReplayLaunch && !isSubmitting ? '查询原请求' : '确认创建'}
          </Button>
        </>
      )}>
      {p.supportsSingleContainers ? (
        <div className="mb-3 flex items-center gap-2 border-b pb-3" role="tablist" aria-label="实例类型">
          {([['vm', '虚拟机 (VM)'], ['container', '容器']] as const).map(([kind, label]) => (
            <Button
              key={kind} type="button" role="tab" size="sm"
              aria-selected={p.createInstanceKind === kind}
              variant={p.createInstanceKind === kind ? 'default' : 'outline'}
              disabled={isSubmitting || containerCreateBusy}
              onClick={() => p.onCreateInstanceKindChange(kind)}
            >
              {label}
            </Button>
          ))}
        </div>
      ) : null}

      {isContainerMode ? (
        <form
          id="create-single-container-form" className="grid gap-3 sm:grid-cols-2"
          aria-label="创建容器实例表单" aria-busy={containerCreateBusy}
          onSubmit={(e) => void ctr.handleCreateContainerSubmit(e)}
        >
          <AdminTextField
            className="sm:col-span-2" id="ctr-name" label="容器实例名称" autoFocus required disabled={containerCreateBusy}
            placeholder="例如：DVWA Web 实操容器" value={containerCreateForm.name} onChange={(v) => setCtr('name', v)}
          />
          {ctr.containerImages.length > 0 ? (
            <LabeledSelectField
              className="sm:col-span-2" id="ctr-image" label="容器镜像" ariaLabel="容器镜像" disabled={containerCreateBusy}
              emptyOptionLabel="请选择容器镜像" value={containerCreateForm.image}
              options={buildContainerImageSelectOptions(ctr.containerImages)} onValueChange={(v) => setCtr('image', v)}
            />
          ) : (
            <AdminTextField
              className="sm:col-span-2" id="ctr-image" label="容器镜像" required disabled={containerCreateBusy}
              placeholder="例如：registry.internal:5000/labs/dvwa:latest" value={containerCreateForm.image} onChange={(v) => setCtr('image', v)}
            />
          )}
          <LabeledSelectField
            id="ctr-access-mode" label="暴露方式" ariaLabel="暴露方式" disabled={containerCreateBusy}
            value={containerCreateForm.accessMode}
            options={[
              { label: 'HTTP 鉴权反代', value: 'http_proxy' },
              { label: '纯 TCP 端口转发', value: 'tcp_port_forward' },
              { label: '仅内网隔离', value: 'none' },
            ]}
            onValueChange={(v) => setCtr('accessMode', v as ContainerCreateFormState['accessMode'])}
          />
          <AdminTextField
            id="ctr-port" label="容器服务端口" type="number" min="1" max="65535"
            disabled={containerCreateBusy || containerCreateForm.accessMode === 'none'}
            value={containerCreateForm.containerPort} onChange={(v) => setCtr('containerPort', v)}
          />
          <div className="grid gap-3 sm:col-span-2 sm:grid-cols-3">
            <AdminTextField
              id="ctr-cpu" label="CPU 配额（核）" type="number" min="0.25" step="0.25" disabled={containerCreateBusy}
              value={containerCreateForm.cpuLimit} onChange={(v) => setCtr('cpuLimit', v)}
            />
            <AdminTextField
              id="ctr-mem" label="内存配额（MiB）" type="number" min="64" step="64" disabled={containerCreateBusy}
              value={containerCreateForm.memoryLimitMb} onChange={(v) => setCtr('memoryLimitMb', v)}
            />
            <AdminTextField
              id="ctr-disk" label="磁盘配额（GiB）" type="number" min="1" max="200" disabled={containerCreateBusy}
              value={containerCreateForm.diskQuotaGb} onChange={(v) => setCtr('diskQuotaGb', v)}
            />
          </div>
          <div className="grid gap-1.5 sm:col-span-2">
            <Label htmlFor="ctr-env">环境变量（每行 KEY=VALUE，可选）</Label>
            <Textarea
              id="ctr-env" rows={3} disabled={containerCreateBusy} className="font-mono text-xs"
              placeholder={'FLAG=flag{demo}\nAPP_ENV=training'} value={containerCreateForm.envText} onChange={(e) => setCtr('envText', e.target.value)}
            />
          </div>
          {ctr.containerCreateError ? <AdminNotice tone="error" className="sm:col-span-2">{ctr.containerCreateError}</AdminNotice> : null}
        </form>
      ) : (
        <form
          id="single-instance-create-form" className="grid gap-3 sm:grid-cols-6"
          aria-label="创建实例表单" aria-busy={isSubmitting} onSubmit={(e) => void vm.handleCreateSubmit(e)}
        >
          <AdminFormField className="sm:col-span-3" label="实例名" htmlFor="single-instance-name" required>
            <Input
              autoFocus id="single-instance-name" aria-label="实例名" placeholder="例如：训练环境"
              value={createForm.name} onChange={(e) => vm.updateCreateForm('name', e.target.value)} required
            />
          </AdminFormField>
          <AdminFormField className="sm:col-span-3" label="主机名" htmlFor="single-instance-host-name">
            <Input
              id="single-instance-host-name" aria-label="主机名" placeholder="可选，使用镜像默认值"
              value={createForm.hostName} onChange={(e) => vm.updateCreateForm('hostName', e.target.value)}
            />
          </AdminFormField>
          <AdminFormField className="sm:col-span-6" label="镜像" htmlFor="single-instance-image" required>
            <Combobox
              id="single-instance-image" ariaLabel="镜像" placeholder="搜索或选择平台镜像" disabled={!enabledPlatformImages.length} required
              options={enabledPlatformImages.map((img) => ({
                value: buildPlatformImageOptionLabel(img),
                label: img.regionId ? `${img.displayName} · ${cloudRegionLabel(img.regionId)}` : img.displayName,
                description: img.imageId,
              }))}
              value={createForm.platformImageQuery} onValueChange={(v) => vm.updateCreateForm('platformImageQuery', v)}
            />
          </AdminFormField>
          {useOpenStackFlavorPicker ? (
            <AdminFormField className="sm:col-span-3" label="OpenStack 规格（Flavor）" htmlFor="single-instance-openstack-flavor" required>
              <AdminSelectField
                id="single-instance-openstack-flavor" ariaLabel="OpenStack 规格" value={selectedOpenStackFlavor?.id ?? ''}
                options={vm.enabledOpenStackFlavors.map((f) => ({
                  label: `${f.name} · ${f.vcpus} vCPU / ${Math.max(1, Math.round((Number.isFinite(f.ram) ? f.ram : 1024) / 1024))} GiB`,
                  value: f.id,
                }))}
                onValueChange={vm.selectOpenStackFlavor}
              />
            </AdminFormField>
          ) : (
            <AdminFormField className="sm:col-span-3" label="CPU / 内存" required>
              <div className="grid grid-cols-2 gap-2">
                <div className="relative">
                  <Input className="pr-8" aria-label="CPU" type="number" min="1" value={createForm.cpu} onChange={(e) => vm.updateCreateForm('cpu', e.target.value)} required />
                  <span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">核</span>
                </div>
                <div className="relative">
                  <Input className="pr-8" aria-label="内存" type="number" min="1" value={createForm.memory} onChange={(e) => vm.updateCreateForm('memory', e.target.value)} required />
                  <span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span>
                </div>
              </div>
            </AdminFormField>
          )}
          <AdminFormField className="sm:col-span-2" label="磁盘大小" htmlFor="single-instance-disk">
            <div className="relative">
              <Input
                className="pr-8" id="single-instance-disk" aria-label="磁盘大小" type="number"
                min={useOpenStackFlavorPicker ? Math.max(10, minDisk) : minDisk} max={useOpenStackFlavorPicker ? 2048 : undefined}
                value={createForm.systemDiskSize} onChange={(e) => vm.updateCreateForm('systemDiskSize', e.target.value)}
              />
              <span className="pointer-events-none absolute top-2 right-3 text-xs text-muted-foreground">G</span>
            </div>
          </AdminFormField>
          <AdminFormField label="启动数量" htmlFor="single-instance-quantity" required>
            <Input
              className="max-w-28" id="single-instance-quantity" aria-label="启动实例数量" type="number" min="1" max="99"
              value={createForm.quantity} onChange={(e) => vm.updateCreateForm('quantity', e.target.value)} required
            />
          </AdminFormField>
          <AdminFormField className="sm:col-span-3" label="到期时间" htmlFor="single-instance-expire" required>
            <DateTimePicker id="single-instance-expire" aria-label="到期时间" value={createForm.expiresAt} onValueChange={(v) => vm.updateCreateForm('expiresAt', v)} required />
          </AdminFormField>
          <AdminFormField className="sm:col-span-3" label="密码" htmlFor="single-instance-password">
            <Input
              id="single-instance-password" aria-describedby="single-instance-password-help" autoComplete="new-password" type="password"
              placeholder="留空每台随机生成，自填 8–30 位、至少 3 类字符" value={createForm.password} onChange={(e) => vm.updateCreateForm('password', e.target.value)}
            />
            <span id="single-instance-password-help" className="sr-only">
              留空会为每台实例生成独立随机密码。自定义密码须为 8–30 位，并包含大写字母、小写字母、数字、特殊字符中的至少三类。
            </span>
          </AdminFormField>
          {p.isPlatformPortMappingWorkspace ? (
            <AdminFormField className="sm:col-span-6" label="额外映射端口（可选）" htmlFor="single-instance-extra-ports">
              <Input
                id="single-instance-extra-ports" aria-label="额外映射端口（可选）"
                placeholder="逗号分隔，如 80, 8080（最多 5 个，默认已映射 SSH 22 / RDP 3389）"
                value={createForm.extraMappedPorts} onChange={(e) => vm.updateCreateForm('extraMappedPorts', e.target.value)}
              />
            </AdminFormField>
          ) : null}
          <AdminFormField className="sm:col-span-6" label="备注" htmlFor="single-instance-remark">
            <Textarea
              className="min-h-14" id="single-instance-remark" aria-label="备注" placeholder="可选，填写用途或备注"
              value={createForm.remark} onChange={(e) => vm.updateCreateForm('remark', e.target.value)} rows={2}
            />
          </AdminFormField>
          {vm.createFormError ? <AdminNotice tone="error" className="sm:col-span-6">{vm.createFormError}</AdminNotice> : null}
          {vm.imageLoadError ? (
            <AdminNotice tone="error" className="sm:col-span-6" actions={<Button type="button" size="sm" variant="outline" onClick={vm.retryImageLoad}>重试</Button>}>
              镜像加载失败。
            </AdminNotice>
          ) : !vm.hasLoadedPlatformImages ? (
            <ContentActivity label="正在加载可用镜像" />
          ) : !enabledPlatformImages.length ? (
            <p className="text-xs text-muted-foreground sm:col-span-6">请先前往镜像中心收录或启用平台镜像后，再创建实例。</p>
          ) : null}
          {!useOpenStackFlavorPicker ? (
            vm.lookupError ? (
              <AdminNotice tone="warning" className="sm:col-span-6" actions={<Button type="button" size="sm" variant="outline" onClick={vm.retrySpecCheck}>重新查询</Button>}>
                {vm.lookupError}
              </AdminNotice>
            ) : instanceTypeAvailability?.exactAvailable === false ? (
              <AdminNotice tone="warning" className="sm:col-span-6">
                当前暂无 {instanceTypeAvailability.cpu} 核 / {instanceTypeAvailability.memory} G 的可用规格，请调整 CPU 或内存。
              </AdminNotice>
            ) : !vm.currentCheck && enabledPlatformImages.length > 0 ? (
              <p className="text-xs text-muted-foreground sm:col-span-6" role="status">
                {vm.validSpec ? '正在查询可用规格…' : 'CPU 核数和内存大小须为正整数。'}
              </p>
            ) : null
          ) : null}
        </form>
      )}
    </AdminDialog>
  );
}
