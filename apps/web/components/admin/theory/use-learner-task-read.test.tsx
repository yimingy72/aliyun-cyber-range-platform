import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AdminApiError } from '@/lib/admin-api';
import { useLearnerTaskRead } from './use-learner-task-read';

afterEach(() => { cleanup(); vi.useRealTimers(); });

it('keeps the last verified data during background failures and retries until it recovers', async () => {
  const original = { id: 'attempt', revision: 1 };
  const recovered = { id: 'attempt', revision: 2 };
  const request = vi.fn().mockResolvedValueOnce(original)
    .mockRejectedValueOnce(new AdminApiError(503, '暂时离线'))
    .mockRejectedValueOnce(new AdminApiError(503, '暂时离线'))
    .mockResolvedValueOnce(recovered);
  const { result } = renderHook(() => useLearnerTaskRead<typeof original>(request, '/attempts/attempt'));
  await waitFor(() => expect(result.current.data).toBe(original));
  vi.useFakeTimers();
  await act(async () => result.current.retry());
  expect(result.current.data).toBe(original);
  expect(result.current.refreshError).toBe('暂时离线');
  expect(result.current.error).toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(request).toHaveBeenCalledTimes(3);
  expect(result.current.data).toBe(original);
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(result.current.data).toBe(recovered);
  expect(result.current.refreshError).toBe('');
});

it.each([401, 403, 404])('removes cached data when the server revokes access with %s', async status => {
  const original = { id: 'attempt' };
  const request = vi.fn().mockResolvedValueOnce(original).mockRejectedValueOnce(new AdminApiError(status, '任务不可访问'));
  const { result } = renderHook(() => useLearnerTaskRead<typeof original>(request, '/attempts/attempt'));
  await waitFor(() => expect(result.current.data).toBe(original));
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.error).toBe('任务不可访问'));
  expect(result.current.data).toBeUndefined();
  expect(result.current.refreshError).toBe('');
});

it('shows the initial failure without returning data from another path', async () => {
  const request = vi.fn().mockResolvedValueOnce({ id: 'first' }).mockRejectedValueOnce(new Error('暂不可用'));
  const { result, rerender } = renderHook(({ path }) => useLearnerTaskRead<{ id: string }>(request, path), { initialProps: { path: '/first' } });
  await waitFor(() => expect(result.current.data?.id).toBe('first'));
  rerender({ path: '/second' });
  await waitFor(() => expect(result.current.error).toBe('暂不可用'));
  expect(result.current.data).toBeUndefined();
});
