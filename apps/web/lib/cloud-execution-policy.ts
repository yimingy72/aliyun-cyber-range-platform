import type { CloudProvider, PlatformImageAsset } from './admin-types';
import { AdminApiError } from './admin-api';

export function instanceTypeLookupError(error: unknown) {
  return error instanceof AdminApiError && error.status === 403
    ? '当前账号没有查询 CPU / 内存规格的权限。'
    : '暂时无法查询 CPU / 内存规格，请稍后重试。';
}

export function minimumSystemDiskSize(provider: CloudProvider, image?: Pick<PlatformImageAsset, 'minimumSystemDiskSize'> | null) {
  const floor = provider === 'openstack' ? 1 : 20;
  return Math.max(floor, Math.ceil(image?.minimumSystemDiskSize ?? 0));
}

export function cloudExpiryError(expiresAt: string, _provider?: CloudProvider, now = Date.now()) {
  const time = new Date(expiresAt).getTime();
  if (!Number.isFinite(time)) return '请选择有效的到期时间。';
  if (time <= now) return '到期时间必须晚于当前时间。';
  return null;
}
