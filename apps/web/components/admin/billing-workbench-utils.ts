import type { BillingRange } from '@/lib/billing-lifecycle-api';

const preciseMoneyFormatter = new Intl.NumberFormat('zh-CN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 18,
});

export function getDefaultRange(): BillingRange {
  const endAt = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())}T00:00:00.000Z`);
  const startAt = new Date(endAt);
  startAt.setUTCDate(startAt.getUTCDate() - 29);

  return {
    startAt: startAt.toISOString().slice(0, 10),
    endAt: endAt.toISOString().slice(0, 10),
  };
}

export function formatMoney(value: number | string | null | undefined, currency = 'CNY') {
  if (value === null) return '按币种查看';
  if (typeof value === 'string' ? value.length > 128 || !/^-?\d+(?:\.\d{1,18})?$/.test(value) : typeof value !== 'number' || !Number.isFinite(value)) return '未知';
  // Intl accepts decimal strings without converting them to a rounded Number.
  const amount = value as number;

  if (currency === 'CNY') {
    return `¥ ${preciseMoneyFormatter.format(amount)}`;
  }

  try {
    return new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency,
      currencyDisplay: 'code',
      minimumFractionDigits: 2,
      maximumFractionDigits: 18,
    }).format(amount);
  } catch {
    return `${currency} ${preciseMoneyFormatter.format(amount)}`;
  }
}

export { downloadCsv } from '@/lib/ui-utils';

const BILLING_RESOURCE_TYPE_LABELS: Record<string, string> = {
  ecs: 'ECS 实例',
  disk: '系统盘 / 数据盘',
  eip: '弹性公网 IP',
  nat_gateway: 'NAT 网关',
  snat_entry: 'SNAT 条目',
  dnat_entry: 'DNAT 条目',
  image: '自定义镜像',
  snapshot: '快照',
  snapshot_region: '快照链容量',
  oss_bucket: '对象存储桶',
  container_host: '容器宿主机',
  container_instance: '容器实例',
  container_reserved_port: '容器预留端口',
  unknown: '未知类型',
};

export function formatBillingResourceType(type: string) {
  return BILLING_RESOURCE_TYPE_LABELS[type] ?? type;
}
