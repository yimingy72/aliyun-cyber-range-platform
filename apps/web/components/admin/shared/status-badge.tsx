import { Badge } from '@/components/ui/badge';
import { INSTANCE_STATUS_META, type BatchStatusBadgeVariant } from '@/lib/range-instance-batches';

export type StatusBadgeStatus = string;

const statusConfig: Record<string, { label: string; variant: BatchStatusBadgeVariant }> = {
  ...INSTANCE_STATUS_META,
  published: { label: '已发布', variant: 'default' },
  private: { label: '私有', variant: 'secondary' },
  draft: { label: '草稿', variant: 'outline' },
  pending: { label: '处理中', variant: 'secondary' },
  cancelled: { label: '已取消', variant: 'outline' },
  failed: { label: '失败', variant: 'destructive' },
  succeeded: { label: '已完成', variant: 'default' },
  active: { label: '已激活', variant: 'default' },
  enabled: { label: '已启用', variant: 'default' },
  disabled: { label: '已停用', variant: 'secondary' },
};

const unknownStatus = { label: '状态未知', variant: 'outline' } as const;

export function StatusBadge({ status }: { status: StatusBadgeStatus }) {
  const { label, variant } = Object.hasOwn(statusConfig, status) ? statusConfig[status]! : unknownStatus;
  return (
    <Badge aria-label={`状态：${label}`} data-status={status} variant={variant}>
      {label}
    </Badge>
  );
}
