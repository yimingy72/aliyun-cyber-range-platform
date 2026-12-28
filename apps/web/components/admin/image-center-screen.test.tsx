import React from 'react';
Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: class { observe() {} unobserve() {} disconnect() {} } });
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminApiError } from '../../lib/admin-api';
import type { AdminProfile, PlatformImageAsset } from '../../lib/admin-types';

const workspaceState = vi.hoisted(() => ({ value: null as any }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => workspaceState.value, cloudProviderLabel: (p: string) => (p === 'tencent_cloud' ? '腾讯云' : '阿里云') }));
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });

const mocks = vi.hoisted(() => ({
  fetchPublicScope: vi.fn(), fetchCustomScope: vi.fn(), fetchMogong: vi.fn(),
  fetchContainers: vi.fn(), fetchAcr: vi.fn(), syncAcr: vi.fn(), removeContainer: vi.fn(),
  fetchPlatformImages: vi.fn(), fetchTags: vi.fn(), fetchContexts: vi.fn(),
  fetchImportJobs: vi.fn(), createImport: vi.fn(), completeImport: vi.fn(), retryImport: vi.fn(),
  syncPublic: vi.fn(), syncCustom: vi.fn(), syncMogong: vi.fn(),
  collect: vi.fn(), createTag: vi.fn(), deleteTag: vi.fn(), rename: vi.fn(),
  publish: vi.fn(), unpublish: vi.fn(), remove: vi.fn(), deleteOwned: vi.fn(),
  setTags: vi.fn(), deleteSnapshot: vi.fn(), logout: vi.fn(), push: vi.fn(),
}));
const sessionState = vi.hoisted<{ profile: AdminProfile }>(() => ({
  profile: { id: 'admin-user', username: 'admin', role: 'admin' },
}));

vi.mock('../../lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('../../lib/admin-api')>('../../lib/admin-api')),
  fetchPublicImageCatalogScope: mocks.fetchPublicScope,
  fetchCustomImageCatalogScope: mocks.fetchCustomScope,
  fetchMogongImageCatalog: mocks.fetchMogong,
  fetchPlatformContainerImages: mocks.fetchContainers,
  fetchAcrImageCatalog: mocks.fetchAcr,
  syncAcrImageCatalog: mocks.syncAcr,
  removePlatformContainerImage: mocks.removeContainer,
  fetchPlatformImages: mocks.fetchPlatformImages,
  fetchPlatformImageTags: mocks.fetchTags,
  fetchCloudAccountContexts: mocks.fetchContexts,
  fetchImageImportJobs: mocks.fetchImportJobs,
  createImageImport: mocks.createImport,
  completeImageImport: mocks.completeImport,
  retryImageImport: mocks.retryImport,
  syncPublicImages: mocks.syncPublic,
  syncCustomImages: mocks.syncCustom,
  syncMogongImages: mocks.syncMogong,
  collectPlatformImage: mocks.collect,
  createPlatformImageTag: mocks.createTag,
  deletePlatformImageTag: mocks.deleteTag,
  renamePlatformImage: mocks.rename,
  publishPlatformImage: mocks.publish,
  unpublishPlatformImage: mocks.unpublish,
  removePlatformImage: mocks.remove,
  deleteOwnedPlatformImage: mocks.deleteOwned,
  setPlatformImageTags: mocks.setTags,
  deleteCustomImageSnapshot: mocks.deleteSnapshot,
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(window.location.search), useRouter: () => ({ push: mocks.push }) }));
vi.mock('./use-admin-session', () => ({
  useAdminSession: () => ({ isReady: true, token: 'dev-admin-token', profile: sessionState.profile, isAdmin: sessionState.profile.role === 'admin', logout: mocks.logout }),
}));

import { ImageCenterScreen } from './image-center-screen';

function asset(overrides: Partial<PlatformImageAsset> & Pick<PlatformImageAsset, 'id' | 'imageId' | 'displayName'>): PlatformImageAsset {
  return {
    provider: 'alibaba_cloud', accountUid: null, accountScopeKey: 'aliyun:cn-hangzhou', regionId: 'cn-hangzhou',
    sourceScope: 'custom', sourceSnapshotId: 'source-available', sourceSnapshotAvailable: true, sourceSnapshotStatus: 'Available',
    enabled: true, tags: [], createdAt: '2026-07-03T00:00:00.000Z', updatedAt: '2026-07-03T00:00:00.000Z', ...overrides,
  };
}

const activeContext = { id: 'cloud-context-1', displayName: '测试阿里云账号', provider: 'alibaba_cloud', accountUid: '1234567890', regionId: 'cn-hangzhou', zoneId: 'cn-hangzhou-h', imageImportBucket: 'lab-bucket', isActive: true, status: 'ready', bucketStatus: 'ready' };

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/admin/image-center');
  workspaceState.value = null;
  sessionState.profile = { id: 'admin-user', username: 'admin', role: 'admin' };
  mocks.fetchPublicScope.mockResolvedValue({ scope: 'public', snapshots: [], catalogItems: [] });
  mocks.fetchCustomScope.mockResolvedValue({ scope: 'custom', snapshots: [], catalogItems: [] });
  mocks.fetchMogong.mockResolvedValue({ capturedAt: '2026-07-03T00:00:00Z', total: 0, containersCollectable: false, syncAllowed: false, items: [] });
  mocks.fetchContainers.mockResolvedValue({ items: [] });
  mocks.fetchTags.mockResolvedValue({ items: [] });
  mocks.fetchContexts.mockResolvedValue([activeContext]);
  mocks.fetchImportJobs.mockResolvedValue({ items: [] });
  mocks.fetchPlatformImages.mockResolvedValue({
    items: [asset({ id: 'img-1', imageId: 'm-1', displayName: 'Ubuntu 靶机', ownerUserId: 'admin-user', visibility: 'private' })],
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ImageCenterScreen core workflows & safety invariants', () => {
  it('blocks mismatched image format extensions before creating an import job and completes valid direct-OSS uploads', async () => {
    render(<ImageCenterScreen apiBaseUrl="http://localhost:3001" />);
    fireEvent.click(await screen.findByRole('button', { name: '上传镜像' }));
    fireEvent.change(screen.getByLabelText('系统盘镜像文件'), { target: { files: [new File(['disk'], 'ubuntu.qcow2', { type: 'application/octet-stream' })] } });
    fireEvent.click(screen.getByRole('combobox', { name: '上传镜像格式' }));
    fireEvent.click(screen.getByRole('option', { name: 'RAW' }));
    fireEvent.submit((screen.getByRole('button', { name: '上传并导入' }) as HTMLButtonElement).form!);
    expect((await screen.findByRole('alert')).textContent).toContain('所选镜像格式与文件扩展名不一致');
    expect(mocks.createImport).not.toHaveBeenCalled();

    class OkXhr {
      status = 200; upload = { onprogress: null as any }; onload: (() => void) | null = null;
      open = vi.fn(); setRequestHeader = vi.fn();
      send() { this.onload?.(); }
    }
    vi.stubGlobal('XMLHttpRequest', OkXhr);
    const createdJob = { id: 'job-1', cloudAccountContextId: 'cloud-context-1', ownerUserId: 'admin-user', displayName: 'ubuntu', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'ubuntu.qcow2', sourceContentType: 'application/octet-stream', sourceSizeBytes: 4, uploadExpiresAt: '2026-07-20T00:30:00Z', status: 'awaiting_upload' as const };
    mocks.createImport.mockResolvedValue({ job: createdJob, upload: { method: 'PUT', url: 'https://example.oss/ubuntu.qcow2', headers: { 'Content-Type': 'application/octet-stream' }, expiresAt: '2026-07-20T00:30:00Z' } });
    mocks.completeImport.mockResolvedValue({ ...createdJob, status: 'importing' });

    fireEvent.click(screen.getByRole('combobox', { name: '上传镜像格式' }));
    fireEvent.click(screen.getByRole('option', { name: 'QCOW2' }));
    fireEvent.submit((screen.getByRole('button', { name: '上传并导入' }) as HTMLButtonElement).form!);
    await waitFor(() => expect(mocks.completeImport).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'job-1'));
  });

  it('retries failed import jobs before ImageId assignment and disables upload when bucket is unconfigured', async () => {
    mocks.fetchImportJobs.mockResolvedValue({ items: [{ id: 'job-retry', cloudAccountContextId: 'cloud-context-1', ownerUserId: 'admin-user', displayName: 'Retry Ubuntu', osType: 'linux', architecture: 'x86_64', bootMode: 'BIOS', imageFormat: 'qcow2', systemDiskSize: 40, sourceFileName: 'retry.qcow2', sourceContentType: 'application/octet-stream', sourceSizeBytes: 4096, uploadExpiresAt: '2026-07-20T00:30:00Z', status: 'failed', imageId: null, errorMessage: 'Throttled' }] });
    mocks.retryImport.mockResolvedValue({ id: 'job-retry', status: 'importing' });
    render(<ImageCenterScreen apiBaseUrl="http://localhost:3001" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '我的镜像' }), { button: 0 });
    fireEvent.click(await screen.findByRole('button', { name: '重试导入' }));
    await waitFor(() => expect(mocks.retryImport).toHaveBeenCalledWith('http://localhost:3001', 'dev-admin-token', 'job-retry'));
    cleanup();

    mocks.fetchContexts.mockResolvedValue([{ ...activeContext, imageImportBucket: '', bucketStatus: 'unconfigured' }]);
    render(<ImageCenterScreen apiBaseUrl="http://localhost:3001" />);
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '我的镜像' }), { button: 0 });
    expect((await screen.findByRole('button', { name: '上传镜像' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('hides write/publish controls for read-only RBAC users and logs out on 401', async () => {
    sessionState.profile = {
      id: 'viewer', username: 'viewer', role: 'user', rbacMode: 'enforce', modules: ['range'], cloudWorkspaceId: 'ws-a',
      permissionGrants: [{ scopeType: 'workspace', scopeId: 'ws-a', permissions: ['module.range.access', 'range.image.read'] }],
    };
    render(<ImageCenterScreen apiBaseUrl="http://localhost:3001" />);
    await screen.findByText('Ubuntu 靶机');
    expect(screen.queryByRole('button', { name: '上传镜像' })).toBeNull();
    expect(screen.queryByRole('tab', { name: '云上镜像来源' })).toBeNull();
    cleanup();

    mocks.fetchPlatformImages.mockRejectedValueOnce(new AdminApiError(401, 'Unauthorized'));
    render(<ImageCenterScreen apiBaseUrl="http://localhost:3001" />);
    await waitFor(() => expect(mocks.logout).toHaveBeenCalled());
  });
});
