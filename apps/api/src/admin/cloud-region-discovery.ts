import { BadGatewayException, BadRequestException } from '@nestjs/common';
import type { CloudWorkspaceProvider } from '../auth/cloud-workspace-scope';
import { cloudItems, imageRpc } from './aliyun-image-rpc';
import { OpenStackClient, OpenStackRequestError } from './openstack-client';
import {
  buildOpenStackAccountUid,
  isOpenStackIdentifier,
  isOpenStackRegionId,
  isOpenStackUuidV4,
  isOpenStackZoneId,
  normalizeOpenStackAuthUrl,
  type OpenStackProviderConfig,
} from './openstack-types';

export {
  buildOpenStackAccountUid,
  isOpenStackIdentifier,
  isOpenStackRegionId,
  isOpenStackUuidV4,
  isOpenStackZoneId,
  normalizeOpenStackAuthUrl,
};

type Keys = {
  accessKeyId: string;
  accessKeySecret: string;
  providerConfig?: OpenStackProviderConfig | null;
};
const regionPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
export const discoveryRegion: Record<CloudWorkspaceProvider, string> = {
  alibaba_cloud: 'cn-hangzhou',
  tencent_cloud: 'ap-guangzhou',
  openstack: 'RegionOne',
};

export function isRegionId(value: unknown, provider?: CloudWorkspaceProvider): value is string {
  if (provider === 'openstack') {
    return isOpenStackRegionId(value);
  }
  return typeof value === 'string' && value.length <= 64 && regionPattern.test(value);
}

export function isZoneId(value: unknown, regionId: string, provider: CloudWorkspaceProvider = 'alibaba_cloud'): value is string {
  if (typeof value !== 'string' || !value) return false;
  if (provider === 'openstack') {
    return isOpenStackZoneId(value);
  }
  if (!value.startsWith(regionId)) return false;
  return /^-?[a-z][a-z0-9-]*$/.test(value.slice(regionId.length));
}

export async function listCloudRegions(provider: CloudWorkspaceProvider, keys: Keys, endpointRegion = discoveryRegion[provider]): Promise<string[]> {
  let ids: unknown[];
  if (provider === 'openstack') {
    if (!keys.providerConfig) {
      throw new BadRequestException('OpenStack 区域发现缺少 providerConfig 端点配置。');
    }
    try {
      const client = new OpenStackClient({
        ...keys.providerConfig,
        accessKeyId: keys.accessKeyId,
        accessKeySecret: keys.accessKeySecret,
        regionId: endpointRegion || undefined,
      });
      ids = (await client.listRegions()).map((region) => region.id);
    } catch (error) {
      if (error instanceof OpenStackRequestError) {
        throw new BadGatewayException(`OpenStack 区域目录查询失败（${error.code}）。`);
      }
      throw error;
    }
  } else if (provider === 'alibaba_cloud') {
    const response = await imageRpc({ ...keys, regionId: endpointRegion }, 'DescribeRegions');
    ids = cloudItems<{ RegionId: string }>(response, 'Regions', 'Region').map(row => row.RegionId);
  } else {
    throw new BadRequestException(`不支持的云服务商：${provider}`);
  }
  if (!ids.length || !ids.every(id => isRegionId(id, provider)) || new Set(ids).size !== ids.length) throw new BadGatewayException('云厂商未返回有效的区域目录。');
  return ids;
}

export async function listCloudZones(provider: CloudWorkspaceProvider, keys: Keys, regionId: string): Promise<string[]> {
  if (!isRegionId(regionId, provider)) throw new BadRequestException('区域标识无效。');
  let zones: unknown[];
  if (provider === 'openstack') {
    if (!keys.providerConfig) {
      throw new BadRequestException('OpenStack 可用区发现缺少 providerConfig 端点配置。');
    }
    try {
      const client = new OpenStackClient({
        ...keys.providerConfig,
        accessKeyId: keys.accessKeyId,
        accessKeySecret: keys.accessKeySecret,
        regionId,
      });
      zones = (await client.listAvailabilityZones(regionId))
        .filter((zone) => zone.available)
        .map((zone) => zone.zoneName);
    } catch (error) {
      if (error instanceof OpenStackRequestError) {
        throw new BadGatewayException(`OpenStack 可用区目录查询失败（${error.code}）。`);
      }
      throw error;
    }
  } else if (provider === 'alibaba_cloud') {
    const response = await imageRpc({ ...keys, regionId }, 'DescribeZones');
    zones = cloudItems<{ ZoneId: string }>(response, 'Zones', 'Zone').map(row => row.ZoneId);
  } else {
    throw new BadRequestException(`不支持的云服务商：${provider}`);
  }
  if (!zones.every((zone): zone is string => isZoneId(zone, regionId, provider))
    || new Set(zones).size !== zones.length) throw new BadGatewayException('云厂商返回的可用区与查询区域不匹配。');
  return zones;
}
