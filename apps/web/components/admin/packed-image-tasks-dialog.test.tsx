import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PackedImageTask } from '@/lib/admin-types';

const api = vi.hoisted(() => ({ list: vi.fn(), verify: vi.fn() }));
vi.mock('@/lib/admin-api', () => ({ fetchPackedImageTasks: api.list, verifyPackedImageTask: api.verify }));
vi.mock('./cloud-workspace-provider', () => ({ useCloudWorkspace: () => null, cloudProviderLabel: () => '阿里云' }));
import { PackedImageTasksDialog } from './packed-image-tasks-dialog';

const task: PackedImageTask = {
  id: 'original-task', status: 'creating', state: 'blocked', displayName: '临时打包镜像',
  sourceRangeInstanceId: 'temporary-instance', sourceHostKey: 'host', sourceInstanceId: 'i-temp',
  sourceName: '临时实例', instanceMode: 'single', cloudProvider: 'alibaba_cloud', regionId: 'cn-beijing',
  imageId: 'm-original', sourceSnapshotId: 'catalog-original', platformImageAssetId: 'asset-original',
  cloudImageStatus: 'Creating 50%', backingSnapshotIds: ['s-original'], deletedSnapshotIds: [],
  createdAt: '2026-10-21T00:00:00Z', updatedAt: '2026-10-21T00:01:00Z', lastPolledAt: '2026-10-21T00:01:00Z',
  completedAt: null, diagnostic: { phase: 'describe_image', cloudErrorCode: 'Forbidden.RAM', cloudRequestId: 'request-original' },
  message: '原任务核验受阻。', nextStep: '补齐权限后核验原任务，不要重新打包。', canVerify: true,
};
const props = { apiBaseUrl: 'http://localhost:3001', token: 'fixture-token', open: true, onOpenChange: vi.fn(), sourceRangeInstanceId: 'temporary-instance', initialTaskId: task.id };

beforeEach(() => {
  vi.clearAllMocks(); window.localStorage.clear(); api.list.mockResolvedValue([task]);
  api.verify.mockResolvedValue({ ...task, status: 'available', state: 'available', diagnostic: null, cloudImageStatus: 'Available', canVerify: false });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('PackedImageTasksDialog reconciliation and scope safety', () => {
  it('reconciles the same task at most once while in-flight and clears diagnostic on completion', async () => {
    let finish!: (value: PackedImageTask) => void;
    api.verify.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(<PackedImageTasksDialog {...props} />);
    const button = await screen.findByRole('button', { name: '核验并恢复' });
    fireEvent.click(button); fireEvent.click(button);
    expect(api.verify).toHaveBeenCalledTimes(1);
    expect(api.verify).toHaveBeenCalledWith(props.apiBaseUrl, props.token, task.id);
    await act(async () => finish({ ...task, status: 'available', state: 'available', diagnostic: null, cloudImageStatus: 'Available', canVerify: false }));
    expect(screen.queryByRole('button', { name: '核验并恢复' })).toBeNull();
  });

  it.each(['rejected', 'deleted', 'deleting', 'needs_review'] as const)('never offers verify reconciliation for terminal/review state %s', async state => {
    api.list.mockResolvedValue([{ ...task, state, status: state === 'rejected' ? 'failed' : state, canVerify: false }]);
    render(<PackedImageTasksDialog {...props} />);
    await screen.findByRole('region', { name: '镜像导出详情' });
    expect(screen.queryByRole('button', { name: '核验并恢复' })).toBeNull();
    expect(api.verify).not.toHaveBeenCalled();
  });

  it('discards a late verification after authenticated scope changes and hides verify when read-only', async () => {
    let finish!: (value: PackedImageTask) => void;
    api.verify.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<PackedImageTasksDialog {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: '核验并恢复' }));
    api.list.mockResolvedValue([]);
    view.rerender(<PackedImageTasksDialog {...props} token="new-user-token" initialTaskId={null} />);
    await waitFor(() => expect(api.list).toHaveBeenCalledWith(props.apiBaseUrl, 'new-user-token', 'temporary-instance'));
    await act(async () => finish({ ...task, displayName: 'must-not-leak', state: 'available' }));
    expect(screen.queryByText('must-not-leak')).toBeNull();
    cleanup();

    api.list.mockResolvedValue([task]);
    render(<PackedImageTasksDialog {...props} canVerifyImages={false} />);
    expect(await screen.findByText('Forbidden.RAM')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '核验并恢复' })).toBeNull();
  });
});
