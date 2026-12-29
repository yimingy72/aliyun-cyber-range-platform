'use client';

import type React from 'react';
import { RefreshCw, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { CloudProvider, ImageImportJob, PlatformImageTag } from '@/lib/admin-types';
import { AdminNotice } from '../shared/admin-notice';
import { AdminSelectField } from '../shared/admin-select-field';
import { formatImportStatus, type ActiveTab } from './image-center-helpers';

export function ImageImportJobBanner(p: {
  jobs: ImageImportJob[]; canUploadImages: boolean; canImportImages: boolean; pendingActionKeys: string[]; onRetry: (job: ImageImportJob) => void;
}) {
  if (!p.jobs.length) return null;
  return (
    <div className="image-import-job-list" aria-live="polite">
      {p.jobs.slice(0, 3).map((job) => (
        <div key={job.id} className={`image-import-job image-import-job--${job.status}`}>
          <strong>{job.displayName}</strong>
          <span>{job.status === 'available' && job.errorMessage ? '临时文件清理重试中' : formatImportStatus(job.status)}</span>
          {job.errorMessage ? <AdminNotice tone="error">{job.errorMessage}</AdminNotice> : null}
          {p.canUploadImages && job.status === 'failed' && !job.imageId ? (
            <Button disabled={!p.canImportImages || p.pendingActionKeys.includes(`retry:image-import:${job.id}`)} onClick={() => p.onRetry(job)} size="sm" type="button" variant="outline">重试导入</Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function ImageCenterToolbarControls(p: {
  showOpenStackContainers: boolean; isCloudView: boolean; isOpenStack: boolean; activeTab: ActiveTab; provider: CloudProvider;
  providerName: string; showAcr: boolean; showRegionFilter: boolean; regionControl: React.ReactNode;
  platformTypeFilter: string; platformCreatedByFilter: string; platformTagFilter: string; myTagFilter: string;
  platformCreators: string[]; platformImageTags: PlatformImageTag[];
  onSelectCloudSource: (value: string) => void; onPlatformTypeChange: (value: string) => void;
  onPlatformCreatedByChange: (value: string) => void; onPlatformTagChange: (value: string) => void; onMyTagChange: (value: string) => void;
}) {
  if (p.showOpenStackContainers) return null;
  if (p.isCloudView) {
    const cloudSourceOptions = [
      { label: `${p.providerName}自定义镜像`, value: 'custom' },
      { label: `${p.providerName}公共镜像`, value: 'public' },
      ...(p.provider === 'alibaba_cloud' ? [{ label: 'ACR 容器镜像', value: 'acr' }] : []),
    ];
    const cloudSource = p.showAcr ? 'acr' : p.activeTab === 'public' ? 'public' : 'custom';
    return (
      <>
        <div className="inline-flex max-w-full overflow-x-auto" data-cel-view-buttons="" role="group" aria-label="云上镜像来源切换">
          {cloudSourceOptions.map(({ label, value }) => (
            <Button aria-pressed={cloudSource === value} key={value} onClick={() => p.onSelectCloudSource(value)} size="sm" type="button" variant="ghost">{label}</Button>
          ))}
        </div>
        {p.regionControl}
      </>
    );
  }
  const tagOptions = p.platformImageTags.map((t) => ({ label: t.name, value: t.id }));
  return (
    <div className={cn('w-full max-w-full [&_[data-slot=select-value]]:block! [&_[data-slot=select-value]]:truncate', p.activeTab === 'platform' ? (p.showRegionFilter ? 'sm:w-[32rem]' : 'sm:w-[24rem]') : 'sm:w-[19rem]')}>
      {p.activeTab === 'platform' ? (
        <div className={cn('grid w-full grid-cols-2 gap-2', p.showRegionFilter ? 'sm:grid-cols-4' : 'sm:grid-cols-3')}>
          {!p.isOpenStack ? <AdminSelectField ariaLabel="按镜像类型筛选" emptyOptionLabel="全部类型" onValueChange={p.onPlatformTypeChange} options={[{ label: '虚拟机', value: 'vm' }, { label: '容器', value: 'container' }]} value={p.platformTypeFilter} /> : null}
          <AdminSelectField ariaLabel="按创建人筛选" className="w-full" emptyOptionLabel="全部创建人" onValueChange={p.onPlatformCreatedByChange} options={p.platformCreators.map((c) => ({ label: c, value: c }))} value={p.platformCreatedByFilter} />
          <AdminSelectField ariaLabel="按标签筛选" className="w-full" emptyOptionLabel="全部标签" onValueChange={p.onPlatformTagChange} options={tagOptions} value={p.platformTagFilter} />
          {p.regionControl}
        </div>
      ) : p.activeTab === 'mine' ? (
        <div className="grid w-full grid-cols-2 gap-2">
          <AdminSelectField ariaLabel="按标签筛选" className="w-full" emptyOptionLabel="全部标签" onValueChange={p.onMyTagChange} options={tagOptions} value={p.myTagFilter} />
          {p.regionControl}
        </div>
      ) : null}
    </div>
  );
}

export function ImageCenterToolbarActions(p: {
  isAdmin: boolean; showOpenStackContainers: boolean; showAcr: boolean; activeTab: ActiveTab;
  canManageCloud: boolean; canUploadImages: boolean; canImportImages: boolean; isReadOnly: boolean;
  pendingActionKeys: string[]; imageImportUnavailableMessage: string | null;
  onOpenStackHostRef: (el: HTMLDivElement | null) => void; onAcrHostRef: (el: HTMLDivElement | null) => void;
  onOpenTagManager: () => void; onOpenImport: () => void; onSyncScope: (scope: 'public' | 'custom') => void;
}) {
  return (
    <div className={p.isAdmin ? 'cel-image-toolbar-actions flex w-56 flex-wrap items-center gap-2' : 'flex flex-wrap items-center gap-2'}>
      {p.showOpenStackContainers ? <div data-slot="image-toolbar-portal" ref={p.onOpenStackHostRef} /> : null}
      {!p.showOpenStackContainers && p.canManageCloud && p.activeTab !== 'mine' ? (
        <Button disabled={p.isReadOnly || p.pendingActionKeys.length > 0} onClick={p.onOpenTagManager} size="sm" type="button" variant="outline">管理标签</Button>
      ) : null}
      {p.showOpenStackContainers ? null : p.showAcr ? (
        <div data-slot="image-toolbar-portal" ref={p.onAcrHostRef} />
      ) : p.canUploadImages && (p.activeTab === 'mine' || (p.activeTab === 'platform' && p.isAdmin)) ? (
        <Button disabled={!p.canImportImages || p.pendingActionKeys.includes('create:image-import')} title={p.imageImportUnavailableMessage ?? undefined} onClick={p.onOpenImport} size="sm" type="button">
          <Upload aria-hidden="true" />上传镜像
        </Button>
      ) : (p.activeTab === 'custom' || p.activeTab === 'public') && p.canManageCloud ? (
        <Button disabled={p.isReadOnly || p.pendingActionKeys.includes(`sync:${p.activeTab}`)} onClick={() => p.onSyncScope(p.activeTab as 'custom' | 'public')} size="sm" type="button" variant="outline">
          <RefreshCw aria-hidden="true" />{p.activeTab === 'custom' ? '同步镜像' : '同步公共镜像'}
        </Button>
      ) : undefined}
    </div>
  );
}
