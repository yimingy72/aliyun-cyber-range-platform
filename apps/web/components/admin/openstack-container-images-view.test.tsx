import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenStackContainerImage } from '@/lib/admin-types';
import { OpenStackContainerImagesView } from './openstack-container-images-view';

const { fetchMock, registerMock, deleteMock, syncMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  registerMock: vi.fn(),
  deleteMock: vi.fn(),
  syncMock: vi.fn(),
}));

vi.mock('@/lib/admin-api', async () => ({
  ...(await vi.importActual<typeof import('@/lib/admin-api')>('@/lib/admin-api')),
  fetchOpenStackContainerImages: fetchMock,
  registerOpenStackContainerImage: registerMock,
  deleteOpenStackContainerImage: deleteMock,
  syncOpenStackContainerImages: syncMock,
}));

function imageFixture(id: string, repository: string): OpenStackContainerImage {
  return {
    id,
    cloudWorkspaceId: 'ws-os',
    registryUrl: 'harbor.local',
    repository,
    tag: 'latest',
    imageReference: `harbor.local/${repository}:latest`,
    displayName: repository,
    description: '',
    sourceType: 'manual',
    digest: null,
    sizeBytes: null,
    lastSyncedAt: null,
    visibility: 'private',
    ownerUserId: 'u-1',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
  };
}

describe('OpenStackContainerImagesView stale-fetch guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    cleanup();
  });

  it('ignores a slow initial fetch that resolves after a newer registration', async () => {
    let resolveInitial!: (value: { registryUrl: string; items: OpenStackContainerImage[] }) => void;
    fetchMock.mockReturnValueOnce(
      new Promise(resolve => {
        resolveInitial = resolve;
      }),
    );
    registerMock.mockResolvedValueOnce(imageFixture('img-new', 'lab/fresh-app'));

    render(
      <OpenStackContainerImagesView
        apiBaseUrl="https://api.test"
        token="jwt"
        search=""
        actionHost={null}
        readOnly={false}
        canWrite
        canDelete
        canSync
        canManagePlatform={false}
        logout={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /登记容器镜像/ }));
    fireEvent.change(screen.getByLabelText(/镜像仓库/), { target: { value: 'lab/fresh-app' } });
    fireEvent.submit(document.getElementById('register-openstack-container-image-form')!);

    expect(await screen.findByText('lab/fresh-app')).toBeTruthy();

    await act(async () => {
      resolveInitial({ registryUrl: 'harbor.local', items: [imageFixture('img-stale', 'lab/stale-old')] });
    });

    await waitFor(() => {
      expect(screen.getByText('lab/fresh-app')).toBeTruthy();
      expect(screen.queryByText('lab/stale-old')).toBeNull();
    });
  });
});
