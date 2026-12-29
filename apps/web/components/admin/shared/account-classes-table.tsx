'use client';

import type { AccountClass } from '@/lib/platform-accounts-api';
import { formatAccountTime } from '../platform-audit-display';

function classRelationStatus(expiresAt?: string | null) {
  if (!expiresAt) return { label: '有效', tone: 'success' as const };
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime()) || date.getTime() > Date.now()) return { label: '有效', tone: 'success' as const };
  return { label: '已过期', tone: 'neutral' as const };
}

export function AccountClassesTable({
  classes,
  emptyLabel = '此账号尚未关联班级',
  rounded = true,
}: {
  classes: AccountClass[];
  emptyLabel?: string;
  rounded?: boolean;
}) {
  if (!classes.length) {
    return (
      <div className={`flex flex-1 items-center justify-center border border-border text-sm text-muted-foreground ${rounded ? 'rounded-[var(--radius)] bg-card/50' : ''}`}>
        {emptyLabel}
      </div>
    );
  }
  return (
    <div className={`min-h-0 flex-1 overflow-y-auto border border-border ${rounded ? 'rounded-[var(--radius)] bg-card' : ''}`}>
      <table className="w-full border-collapse text-left text-sm" aria-label="关联班级">
        <thead>
          <tr className="border-b border-border bg-muted/40 text-xs text-muted-foreground">
            <th className="px-3.5 py-2.5 font-medium">班级名称</th>
            <th className="px-3.5 py-2.5 font-medium">关系身份</th>
            <th className="px-3.5 py-2.5 font-medium">状态</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {classes.map((item) => {
            const state = classRelationStatus(item.expiresAt);
            const relationLabel = item.relation === 'teacher' ? '任课老师' : item.relation === 'learner' ? '所属学员' : '关联班级';
            return (
              <tr key={`${item.id}:${item.relation ?? ''}`}>
                <td className="px-3.5 py-2.5">
                  <div className="font-medium text-foreground">{item.name}</div>
                  {item.code ? <div className="font-mono text-xs text-muted-foreground">{item.code}</div> : null}
                </td>
                <td className="px-3.5 py-2.5 text-muted-foreground">{relationLabel}</td>
                <td className="px-3.5 py-2.5">
                  <span className={`admin-pill admin-pill-${state.tone}`}>{state.label}</span>
                  {item.expiresAt ? (
                    <span className="ml-2 font-mono text-xs text-muted-foreground tabular-nums">{formatAccountTime(item.expiresAt)}</span>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
