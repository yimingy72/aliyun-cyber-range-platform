'use client';

import type { ReactNode } from 'react';
import { AdminDialog } from './shared/admin-dialog';

export function TeachingConfigSheet({ onClose, ...props }: {
  title: string; description?: string; pending?: boolean; onClose: () => void; returnFocusId?: string;
  headerActions?: ReactNode; footer?: ReactNode; children: ReactNode; className?: string;
}) {
  return <AdminDialog open size="wide" closeLabel={`关闭${props.title}`} {...props} onOpenChange={open => { if (!open) onClose(); }} />;
}
