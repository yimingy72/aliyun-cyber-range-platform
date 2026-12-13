import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, assert, describe, expect, it } from 'vitest';

import { Input } from '@/components/ui/input';
import { TableRow } from '@/components/ui/table';
import { AdminConfigSheet } from './admin-config-sheet';
import { AdminDataTable, AdminDataTableCell, AdminDataTableText } from './admin-data-table';
import { AdminDialog } from './admin-dialog';
import { AdminFormField } from './admin-form-field';
import { AdminPageHeader } from './admin-page-header';
import { AdminWorkbenchControls } from './admin-workbench-controls';

const styles = readFileSync(resolve(process.cwd(), 'app/globals.css'), 'utf8');

afterEach(cleanup);

describe('shared admin typography', () => {
  it('gives both ways to render a list title the same heading role and styling', () => {
    render(<>
      <AdminPageHeader title="教学管理" description="班级概览" overview={{ listTitle: '班级列表', metrics: [] }} />
      <AdminWorkbenchControls title="学员列表" />
    </>);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('教学管理');
    const headings = screen.getAllByRole('heading', { level: 2 });
    expect(headings).toHaveLength(2);
    expect(headings[0].classList.contains('cel-workbench-list-title')).toBe(true);
    expect(headings[1].className).toBe(headings[0].className);
  });

  it.each([['dialog', AdminDialog], ['sheet', AdminConfigSheet]] as const)(
    'uses the same label style for wrapped and standalone fields in a portalled %s',
    (slot, Overlay) => {
      render(<Overlay open title="编辑" description="填写信息" onOpenChange={() => {}}>
        <AdminFormField label="名称" htmlFor="name" hint="必填项"><Input id="name" /></AdminFormField>
        <label className="grid text-sm">编号<Input /></label>
        <label className="flex"><input type="checkbox" />启用</label>
      </Overlay>);

      expect(screen.getByRole('heading', { name: '编辑' }).dataset.slot).toBe(`${slot}-title`);
      expect(screen.getByText('填写信息').dataset.slot).toBe(`${slot}-description`);
      expect(screen.getByText('必填项').dataset.slot).toBe('admin-form-hint');
      const labelSelector = styles.match(/([^{}]*label\.grid:has[^{}]+)\{\s*font-size: var\(--ui-font-meta\);/)?.[1];
      assert(labelSelector);
      expect(Array.from(document.querySelectorAll(labelSelector), label => label.textContent)).toEqual(['名称', '编号']);
    },
  );

  it('includes clickable and plain names in the row title rule while preserving hints and actions', () => {
    const columns = [{ id: 'displayName', label: '名称', priority: 'primary' as const }];
    render(<AdminDataTable columns={columns} label="镜像">
      {() => <TableRow><AdminDataTableCell column={columns[0]}>
        <AdminDataTableText className="font-semibold">镜像名</AdminDataTableText>
        <AdminDataTableText asChild><button className="font-semibold">查看镜像</button></AdminDataTableText>
        <AdminDataTableText className="text-xs font-normal text-muted-foreground">来源</AdminDataTableText>
        <button data-platform-button="" className="font-medium">操作</button>
      </AdminDataTableCell></TableRow>}
    </AdminDataTable>);

    const titleRule = styles.match(/([^{}]+)\{\s*font-weight: var\(--ui-weight-row-title\);\s*& ([^{}]+)\{\s*font-weight: var\(--ui-weight-row-title\);/);
    assert(titleRule);
    const titleSelector = `${titleRule[1]} ${titleRule[2]}`;
    expect(Array.from(document.querySelectorAll(titleSelector), title => title.textContent)).toEqual(['镜像名', '查看镜像']);
  });
});
