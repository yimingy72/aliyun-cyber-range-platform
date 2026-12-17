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
import { requestTencentCloud } from './tencent-cloud-client';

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
  return provider === 'alibaba_cloud'
    ? /^-?[a-z][a-z0-9-]*$/.test(value.slice(regionId.length))
    : /^-[1-9]\d*$/.test(value.slice(regionId.length));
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
  } else if (provider === 'tencent_cloud') {
    const response = await requestTencentCloud<{ TotalCount: number; RegionSet: { Region: string; RegionState: string }[] }>({
      service: 'region', version: '2022-06-27', action: 'DescribeRegions', accessKeyId: keys.accessKeyId, accessKeySecret: keys.accessKeySecret,
      parameters: { Product: 'cvm', Scene: 1 },
    });
    if (!Array.isArray(response.RegionSet) || response.RegionSet.length !== response.TotalCount
      || response.RegionSet.some(row => !row || !isRegionId(row.Region, provider) || typeof row.RegionState !== 'string')) {
      throw new BadGatewayException('腾讯云返回的区域目录不完整。');
    }
    // A region closed for new purchases can still contain readable images. DescribeImages determines access.
    ids = response.RegionSet.map(row => row.Region);
  } else {
    const response = await imageRpc({ ...keys, regionId: endpointRegion }, 'DescribeRegions');
    ids = cloudItems<{ RegionId: string }>(response, 'Regions', 'Region').map(row => row.RegionId);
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
  } else if (provider === 'tencent_cloud') {
    const response = await requestTencentCloud<{ TotalCount: number; ZoneSet: { Zone: string; ZoneState: string }[] }>({
      service: 'cvm', version: '2017-03-12', action: 'DescribeZones', regionId, accessKeyId: keys.accessKeyId, accessKeySecret: keys.accessKeySecret,
    });
    if (!Array.isArray(response.ZoneSet) || response.ZoneSet.length !== response.TotalCount || response.ZoneSet.some(row => !row || typeof row.ZoneState !== 'string')) {
      throw new BadGatewayException('腾讯云返回的可用区目录不完整。');
    }
    zones = response.ZoneSet.filter(row => row.ZoneState === 'AVAILABLE').map(row => row.Zone);
  } else {
    const response = await imageRpc({ ...keys, regionId }, 'DescribeZones');
    zones = cloudItems<{ ZoneId: string }>(response, 'Zones', 'Zone').map(row => row.ZoneId);
  }
  if (!zones.every((zone): zone is string => isZoneId(zone, regionId, provider))
    || new Set(zones).size !== zones.length) throw new BadGatewayException('云厂商返回的可用区与查询区域不匹配。');
  return zones;
}
