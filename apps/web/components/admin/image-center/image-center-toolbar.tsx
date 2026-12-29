'use client';

import type React from 'react';
import { RefreshCw, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { CloudProvider, ImageImportJob, PlatformImageTag } from '@/lib/admin-types';
import { AdminNotice } from '../shared/admin-notice';
import { AdminSelectField } from '../shared/admin-select-field';
import { formatImportStatus, type ActiveTab } from './image-center-helpers';

export function ImageImportJobBanner({
  jobs,
  canUploadImages,
  canImportImages,
  pendingActionKeys,
  onRetry,
}: {
  jobs: ImageImportJob[];
  canUploadImages: boolean;
  canImportImages: boolean;
  pendingActionKeys: string[];
  onRetry: (job: ImageImportJob) => void;
}) {
  if (!jobs.length) return null;
  return (
    <div className="image-import-job-list" aria-live="polite">
      {jobs.slice(0, 3).map((job) => (
        <div key={job.id} className={`image-import-job image-import-job--${job.status}`}>
          <strong>{job.displayName}</strong>
          <span>{job.status === 'available' && job.errorMessage ? '临时文件清理重试中' : formatImportStatus(job.status)}</span>
          {job.errorMessage ? <AdminNotice tone="error">{job.errorMessage}</AdminNotice> : null}
          {canUploadImages && job.status === 'failed' && !job.imageId ? (
            <Button disabled={!canImportImages || pendingActionKeys.includes(`retry:image-import:${job.id}`)} onClick={() => onRetry(job)} size="sm" type="button" variant="outline">重试导入</Button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function ImageCenterToolbarControls({
  showOpenStackContainers,
  isCloudView,
  isOpenStack,
  activeTab,
  provider,
  providerName,
  showAcr,
  showRegionFilter,
  regionControl,
  platformTypeFilter,
  platformCreatedByFilter,
  platformTagFilter,
  myTagFilter,
  platformCreators,
  platformImageTags,
  onSelectCloudSource,
  onPlatformTypeChange,
  onPlatformCreatedByChange,
  onPlatformTagChange,
  onMyTagChange,
}: {
  showOpenStackContainers: boolean;
  isCloudView: boolean;
  isOpenStack: boolean;
  activeTab: ActiveTab;
  provider: CloudProvider;
  providerName: string;
  showAcr: boolean;
  showRegionFilter: boolean;
  regionControl: React.ReactNode;
  platformTypeFilter: string;
  platformCreatedByFilter: string;
  platformTagFilter: string;
  myTagFilter: string;
  platformCreators: string[];
  platformImageTags: PlatformImageTag[];
  onSelectCloudSource: (value: string) => void;
  onPlatformTypeChange: (value: string) => void;
  onPlatformCreatedByChange: (value: string) => void;
  onPlatformTagChange: (value: string) => void;
  onMyTagChange: (value: string) => void;
}) {
  if (showOpenStackContainers) return null;
  if (isCloudView) {
    const cloudSourceOptions = [
      { label: `${providerName}自定义镜像`, value: 'custom' },
      { label: `${providerName}公共镜像`, value: 'public' },
      ...(provider === 'alibaba_cloud' ? [{ label: 'ACR 容器镜像', value: 'acr' }] : []),
    ];
    const cloudSource = showAcr ? 'acr' : activeTab === 'public' ? 'public' : 'custom';
    return (
      <>
        <div className="inline-flex max-w-full overflow-x-auto" data-cel-view-buttons="" role="group" aria-label="云上镜像来源切换">
          {cloudSourceOptions.map(({ label, value }) => (
            <Button aria-pressed={cloudSource === value} key={value} onClick={() => onSelectCloudSource(value)} size="sm" type="button" variant="ghost">{label}</Button>
          ))}
        </div>
        {regionControl}
      </>
    );
  }
  return (
    <div className={cn('w-full max-w-full [&_[data-slot=select-value]]:block! [&_[data-slot=select-value]]:truncate', activeTab === 'platform' ? (showRegionFilter ? 'sm:w-[32rem]' : 'sm:w-[24rem]') : 'sm:w-[19rem]')}>
      {activeTab === 'platform' ? (
        <div className={cn('grid w-full grid-cols-2 gap-2', showRegionFilter ? 'sm:grid-cols-4' : 'sm:grid-cols-3')}>
          {!isOpenStack ? <AdminSelectField ariaLabel="按镜像类型筛选" emptyOptionLabel="全部类型" onValueChange={onPlatformTypeChange} options={[{ label: '虚拟机', value: 'vm' }, { label: '容器', value: 'container' }]} value={platformTypeFilter} /> : null}
          <AdminSelectField ariaLabel="按创建人筛选" className="w-full" emptyOptionLabel="全部创建人" onValueChange={onPlatformCreatedByChange} options={platformCreators.map((c) => ({ label: c, value: c }))} value={platformCreatedByFilter} />
          <AdminSelectField ariaLabel="按标签筛选" className="w-full" emptyOptionLabel="全部标签" onValueChange={onPlatformTagChange} options={platformImageTags.map((t) => ({ label: t.name, value: t.id }))} value={platformTagFilter} />
          {regionControl}
        </div>
      ) : activeTab === 'mine' ? (
        <div className="grid w-full grid-cols-2 gap-2">
          <AdminSelectField ariaLabel="按标签筛选" className="w-full" emptyOptionLabel="全部标签" onValueChange={onMyTagChange} options={platformImageTags.map((t) => ({ label: t.name, value: t.id }))} value={myTagFilter} />
          {regionControl}
        </div>
      ) : null}
    </div>
  );
}

export function ImageCenterToolbarActions({
  isAdmin,
  showOpenStackContainers,
  showAcr,
  activeTab,
  canManageCloud,
  canUploadImages,
  canImportImages,
  isReadOnly,
  pendingActionKeys,
  imageImportUnavailableMessage,
  onOpenStackHostRef,
  onAcrHostRef,
  onOpenTagManager,
  onOpenImport,
  onSyncScope,
}: {
  isAdmin: boolean;
  showOpenStackContainers: boolean;
  showAcr: boolean;
  activeTab: ActiveTab;
  canManageCloud: boolean;
  canUploadImages: boolean;
  canImportImages: boolean;
  isReadOnly: boolean;
  pendingActionKeys: string[];
  imageImportUnavailableMessage: string | null;
  onOpenStackHostRef: (el: HTMLDivElement | null) => void;
  onAcrHostRef: (el: HTMLDivElement | null) => void;
  onOpenTagManager: () => void;
  onOpenImport: () => void;
  onSyncScope: (scope: 'public' | 'custom') => void;
}) {
  return (
    <div className={isAdmin ? 'cel-image-toolbar-actions flex w-56 flex-wrap items-center gap-2' : 'flex flex-wrap items-center gap-2'}>
      {showOpenStackContainers ? <div data-slot="image-toolbar-portal" ref={onOpenStackHostRef} /> : null}
      {!showOpenStackContainers && canManageCloud && activeTab !== 'mine' ? (
        <Button disabled={isReadOnly || pendingActionKeys.length > 0} onClick={onOpenTagManager} size="sm" type="button" variant="outline">管理标签</Button>
      ) : null}
      {showOpenStackContainers ? null : showAcr ? (
        <div data-slot="image-toolbar-portal" ref={onAcrHostRef} />
      ) : canUploadImages && (activeTab === 'mine' || (activeTab === 'platform' && isAdmin)) ? (
        <Button disabled={!canImportImages || pendingActionKeys.includes('create:image-import')} title={imageImportUnavailableMessage ?? undefined} onClick={onOpenImport} size="sm" type="button">
          <Upload aria-hidden="true" />上传镜像
        </Button>
      ) : activeTab === 'custom' && canManageCloud ? (
        <Button disabled={isReadOnly || pendingActionKeys.includes('sync:custom')} onClick={() => onSyncScope('custom')} size="sm" type="button" variant="outline"><RefreshCw aria-hidden="true" />同步镜像</Button>
      ) : activeTab === 'public' && canManageCloud ? (
        <Button disabled={isReadOnly || pendingActionKeys.includes('sync:public')} onClick={() => onSyncScope('public')} size="sm" type="button" variant="outline"><RefreshCw aria-hidden="true" />同步公共镜像</Button>
      ) : undefined}
    </div>
  );
}
