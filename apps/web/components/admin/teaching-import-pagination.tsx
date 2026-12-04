'use client';

import { FixedPagePagination } from './admin-pagination';

export function ImportPagination({ page, total, pageSize, loading, onPage, label = '导入记录分页', unknownLabel = '总数暂不可用' }: {
  page: number; total?: number; pageSize: number; loading: boolean; onPage: (value: number) => void; label?: string; unknownLabel?: string;
}) {
  return <FixedPagePagination label={label} page={page} pageSize={pageSize} total={total} isPending={loading}
    unknownLabel={unknownLabel} onPageSelect={onPage} />;
}
