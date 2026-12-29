import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { NavigationBlocker } from '@/lib/admin-navigation-guard';

const mocks = vi.hoisted(() => ({
  registered: null as NavigationBlocker | null,
  close: vi.fn(), follow: vi.fn(), unregister: vi.fn(),
}));
vi.mock('@/lib/admin-navigation-guard', () => ({ createAdminNavigationGuard: () => ({
  register: (guard: NavigationBlocker) => { mocks.registered = guard; return mocks.unregister; },
}) }));

import { useUnsavedChanges } from './use-unsaved-changes';

function DraftForm() {
  const [value, setValue] = useState('');
  const draft = useUnsavedChanges({ when: () => value !== '', onClose: mocks.close });
  return <><input aria-label="管理草稿" value={value} onChange={event => setValue(event.target.value)} /><button onClick={draft.close}>返回列表</button>
    <a href="/admin/workbench/accounts" onClick={event => { event.preventDefault(); mocks.follow(); }}>另一个管理页</a>{draft.confirmation}</>;
}

beforeEach(() => {
  vi.clearAllMocks(); mocks.registered = null;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete document.documentElement.dataset.platformTheme; });

describe('shared unsaved change confirmation', () => {
  it.each(['kontur-paper', 'data-dense'])('keeps the draft on cancel and performs the confirmed traversal exactly once in %s', async theme => {
    document.documentElement.dataset.platformTheme = theme;
    render(<DraftForm />); fireEvent.change(screen.getByLabelText('管理草稿'), { target: { value: '未保存内容' } });
    const proceed = vi.fn(); const cancel = vi.fn();
    act(() => mocks.registered!.confirm(proceed, cancel));
    expect(screen.getByRole('dialog', { name: '放弃未保存的修改' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(cancel).toHaveBeenCalledTimes(1); expect(proceed).not.toHaveBeenCalled();
    expect(screen.getByLabelText('管理草稿')).toHaveProperty('value', '未保存内容');
    act(() => mocks.registered!.confirm(proceed, cancel));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(proceed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('guards a link through the same dialog and replays only the confirmed click', async () => {
    render(<DraftForm />); fireEvent.change(screen.getByLabelText('管理草稿'), { target: { value: '未保存内容' } });
    fireEvent.click(screen.getByRole('link', { name: '另一个管理页' }));
    expect(mocks.follow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.getByLabelText('管理草稿')).toHaveProperty('value', '未保存内容');
    fireEvent.click(screen.getByRole('link', { name: '另一个管理页' }));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    await waitFor(() => expect(mocks.follow).toHaveBeenCalledTimes(1));
  });

  it('allows a clean return and removes the guard on unmount', () => {
    const view = render(<DraftForm />); expect(mocks.registered!.shouldBlock()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(mocks.close).toHaveBeenCalledTimes(1); expect(screen.queryByRole('dialog')).toBeNull();
    view.unmount(); expect(mocks.unregister).toHaveBeenCalledTimes(1);
  });

  it('protects a document unload only while the current draft is dirty', () => {
    render(<DraftForm />);
    const clean = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(clean); expect(clean.defaultPrevented).toBe(false);
    fireEvent.change(screen.getByLabelText('管理草稿'), { target: { value: '未保存内容' } });
    const dirty = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(dirty); expect(dirty.defaultPrevented).toBe(true);
    fireEvent.change(screen.getByLabelText('管理草稿'), { target: { value: '' } });
    const saved = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(saved); expect(saved.defaultPrevented).toBe(false);
  });

  it('keeps a navigation error next to the confirmation and retains the draft for retry', async () => {
    render(<DraftForm />); fireEvent.change(screen.getByLabelText('管理草稿'), { target: { value: '未保存内容' } });
    act(() => mocks.registered!.confirm(() => { throw new Error('历史目标已变化'); }));
    fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }));
    expect(await screen.findByText('历史目标已变化')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy(); expect(screen.getByLabelText('管理草稿')).toHaveProperty('value', '未保存内容');
  });
});
