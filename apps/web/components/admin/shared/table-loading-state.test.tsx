import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Table, TableBody } from '@/components/ui/table';

import { TableLoadingState } from './table-loading-state';

afterEach(cleanup);

describe('TableLoadingState', () => {
  it('reserves blank table space with one accessible status while rows are pending', () => {
    render(
      <Table>
        <TableBody>
          <TableLoadingState columnCount={5} rowCount={3} label="正在加载靶场编排" />
        </TableBody>
      </Table>,
    );

    const row = screen.getByRole('row');
    expect(within(row).getByRole('status', { name: '正在加载靶场编排' }).classList.contains('sr-only')).toBe(true);
    expect(row.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(within(row).getByRole('cell').getAttribute('colspan')).toBe('5');
  });
});
