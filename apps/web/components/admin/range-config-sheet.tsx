'use client';

import type { ComponentProps } from 'react';
import { AdminConfigSheet } from './shared/admin-config-sheet';

export function RangeConfigSheet(props: ComponentProps<typeof AdminConfigSheet>) {
  return <AdminConfigSheet compact closeLabel="关闭弹窗" {...props} />;
}
