'use client';

import type { ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

export function RangeActionHint({ reason, children }: { reason?: string; children: ReactNode }) {
  if (!reason) return children;
  return <TooltipProvider>
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex" role="group" aria-label={reason} tabIndex={0}>{children}</span>
      </TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  </TooltipProvider>;
}
