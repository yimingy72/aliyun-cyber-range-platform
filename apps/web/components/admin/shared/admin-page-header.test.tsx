import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { AdminPageHeader } from './admin-page-header';

afterEach(cleanup);

describe('AdminPageHeader', () => {
  it.each([undefined, '', '  '])('does not reserve a description row for %s', description => {
    const { container } = render(<AdminPageHeader title="班级任务" description={description} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('班级任务');
    expect(container.querySelector('.admin-page-header-copy p')).toBeNull();
  });

  it('renders one page heading with its optional content', () => {
    render(
      <AdminPageHeader
        title="靶场编排"
        description="管理可复用的靶场拓扑。"
        action={<button type="button">新建靶场</button>}
      />,
    );

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('靶场编排');
    expect(screen.getByText('管理可复用的靶场拓扑。')).toBeTruthy();
    expect(screen.getByRole('button', { name: '新建靶场' })).toBeTruthy();
  });

  it('shows a description even when the page has no actions', () => {
    render(<AdminPageHeader title="镜像中心" description="按来源查找镜像。" />);

    expect(screen.getByText('按来源查找镜像。').tagName).toBe('P');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps the primary command in a stable right-aligned header action slot', () => {
    render(<AdminPageHeader action={<button type="button">创建实例</button>} title="实例管理" description="查看实例状态。" />);

    const header = screen.getByRole('heading', { level: 1 }).closest('header');
    const actionSlot = screen.getByRole('button', { name: '创建实例' }).parentElement;

    expect(header?.getAttribute('data-slot')).toBe('admin-page-header');
    expect(actionSlot?.getAttribute('data-slot')).toBe('admin-page-header-actions');
    expect(actionSlot?.className).toContain('sm:justify-end');
  });
});
