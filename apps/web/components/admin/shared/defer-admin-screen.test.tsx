import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { deferAdminScreen } from './defer-admin-screen';

afterEach(cleanup);

describe('deferAdminScreen', () => {
  it('recovers from a failed resource import through the page retry action', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('Chunk request failed'))
      .mockResolvedValue(({ name }: { name: string }) => <h1>{name}</h1>);
    const Screen = deferAdminScreen<{ name: string }>(load);

    render(<Screen name="镜像目录" />);
    await screen.findByRole('heading', { name: '页面加载失败' });
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重试加载' }));

    await screen.findByRole('heading', { name: '镜像目录' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reuses a pending speculative import when the page mounts', async () => {
    let complete!: (component: () => React.JSX.Element) => void;
    const load = vi.fn(() => new Promise<() => React.JSX.Element>(resolve => { complete = resolve; }));
    const Screen = deferAdminScreen(load);
    const request = Screen.preload();

    render(<Screen />);
    const status = screen.getByRole('status', { name: '正在打开页面' });
    expect(status.textContent).toBe('');
    expect(status.getAttribute('aria-busy')).toBe('true');
    complete(() => <h1>已加载的页面</h1>);

    await screen.findByRole('heading', { name: '已加载的页面' });
    expect(status.isConnected).toBe(false);
    await request;
    expect(load).toHaveBeenCalledTimes(1);
  });
});
