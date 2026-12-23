import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GLANCE_PROPERTY_FORM,
  OpenStackGlancePropertyFields,
  type GlancePropertyFormValues,
} from './openstack-image-dialogs';
import { OpenStackContainerImagesView } from './openstack-container-images-view';

const {
  listContainerImagesMock,
  syncContainerImagesMock,
  registerContainerImageMock,
  deleteContainerImageMock,
} = vi.hoisted(() => ({
  listContainerImagesMock: vi.fn(),
  syncContainerImagesMock: vi.fn(),
  registerContainerImageMock: vi.fn(),
  deleteContainerImageMock: vi.fn(),
}));

vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  fetchOpenStackContainerImages: listContainerImagesMock,
  syncOpenStackContainerImages: syncContainerImagesMock,
  registerOpenStackContainerImage: registerContainerImageMock,
  deleteOpenStackContainerImage: deleteContainerImageMock,
}));

describe('OpenStack Glance legacy preset & Container Images tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listContainerImagesMock.mockResolvedValue({
      registryUrl: 'https://harbor.school.edu.cn',
      pullHost: '10.37.129.10',
      registryType: 'harbor',
      harborUrl: 'https://harbor.school.edu.cn',
      project: 'cyber-range',
      configured: true,
      items: [
        {
          id: 'ci-1',
          cloudWorkspaceId: 'os-ws-1',
          registryUrl: 'registry.internal:5000',
          repository: 'labs/dvwa',
          tag: 'latest',
          imageReference: 'registry.internal:5000/labs/dvwa:latest',
          digest: 'sha256:abcdef1234567890',
          sizeBytes: '268435456',
          displayName: 'DVWA 漏洞靶机',
          description: null,
          sourceType: 'registry_sync',
          ownerUserId: 'admin',
          visibility: 'platform',
          lastSyncedAt: '2026-12-14T08:00:00Z',
          createdAt: '2026-12-14T08:00:00Z',
          updatedAt: '2026-12-14T08:00:00Z',
        },
      ],
    });
    syncContainerImagesMock.mockResolvedValue({
      registryUrl: 'registry.internal:5000',
      repositoriesScanned: 3,
      syncedCount: 1,
      items: [
        {
          id: 'ci-1',
          cloudWorkspaceId: 'os-ws-1',
          registryUrl: 'registry.internal:5000',
          repository: 'labs/dvwa',
          tag: 'latest',
          imageReference: 'registry.internal:5000/labs/dvwa:latest',
          digest: 'sha256:abcdef1234567890',
          sizeBytes: '268435456',
          displayName: 'DVWA 漏洞靶机',
          description: null,
          sourceType: 'registry_sync',
          ownerUserId: 'admin',
          visibility: 'platform',
          lastSyncedAt: '2026-12-14T08:05:00Z',
          createdAt: '2026-12-14T08:00:00Z',
          updatedAt: '2026-12-14T08:05:00Z',
        },
      ],
    });
  });

  afterEach(cleanup);

  it('fills IDE/e1000/pc/vga Glance hardware properties with one-click legacy OS preset', () => {
    let latest: GlancePropertyFormValues = { ...DEFAULT_GLANCE_PROPERTY_FORM };
    function Harness() {
      const [val, setVal] = React.useState<GlancePropertyFormValues>(DEFAULT_GLANCE_PROPERTY_FORM);
      return (
        <OpenStackGlancePropertyFields
          value={val}
          onChange={next => {
            latest = next;
            setVal(next);
          }}
        />
      );
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /老系统兼容/ }));
    expect(latest.compatibilityPreset).toBe('legacy_os');
    expect(latest.hwDiskBus).toBe('ide');
    expect(latest.hwVifModel).toBe('e1000');
    expect(latest.hwMachineType).toBe('pc');
    expect(latest.hwVideoModel).toBe('vga');
    expect(latest.hwQemuGuestAgent).toBe('no');

    // Modifying a single hardware attribute resets compatibilityPreset back to 'default'
    fireEvent.click(screen.getByRole('combobox', { name: 'hw_disk_bus' }));
    fireEvent.click(screen.getByRole('option', { name: 'virtio' }));
    expect(latest.hwDiskBus).toBe('virtio');
    expect(latest.compatibilityPreset).toBe('default');
  });

  it('renders OpenStack container images with creator before status, reloads full list after Registry sync, and enforces RBAC', async () => {
    render(
      <OpenStackContainerImagesView
        apiBaseUrl="https://api.test"
        token="test-token"
        search=""
        actionHost={null}
        readOnly={false}
        canWrite
        canDelete
        canSync
        canManagePlatform
        currentUserId="admin"
        logout={vi.fn()}
      />,
    );

    expect(await screen.findByText('DVWA 漏洞靶机')).toBeTruthy();
    const harborBtn = screen.getByRole('link', { name: /打开 Harbor/ }) as HTMLAnchorElement;
    expect(harborBtn.href).toBe('https://harbor.school.edu.cn/');
    expect(harborBtn.target).toBe('_blank');
    expect(harborBtn.rel).toContain('noopener');
    const headers = Array.from(document.querySelectorAll('thead th')).map(th => th.textContent?.trim());
    expect(headers).toEqual(['镜像名', '镜像引用', '大小', '来源', '创建人', '状态', '操作']);
    expect(headers).not.toContain('摘要');
    expect(screen.getByRole('button', { name: '查看镜像详情 DVWA 漏洞靶机' })).toBeTruthy();
    expect(screen.getByText('已发布')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '同步镜像' }));
    await waitFor(() => expect(syncContainerImagesMock).toHaveBeenCalledWith('https://api.test', 'test-token'));
    await waitFor(() => expect(listContainerImagesMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/已从镜像仓库同步 1 个容器镜像/)).toBeTruthy();

    cleanup();
    // Non-platform manager cannot delete another user's container image
    render(
      <OpenStackContainerImagesView
        apiBaseUrl="https://api.test"
        token="test-token"
        search=""
        actionHost={null}
        readOnly={false}
        canWrite
        canDelete
        canSync={false}
        canManagePlatform={false}
        currentUserId="teacher-2"
        logout={vi.fn()}
      />,
    );
    expect(await screen.findByText('DVWA 漏洞靶机')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '同步镜像' })).toBeNull();
    expect(screen.queryByRole('button', { name: /删除容器镜像/ })).toBeNull();
  });
});
