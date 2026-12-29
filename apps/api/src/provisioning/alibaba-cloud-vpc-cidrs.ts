import {
  cidrRangeContains,
  cidrRangesOverlap,
  ipv4ToUint32,
  isRfc1918Ipv4Cidr,
  parseIpv4CidrRange,
  type ParsedIpv4CidrRange,
} from '@aliyun-cyber-range/scenario-runtime/compiled';

export const DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS = [
  '172.16.0.0/16',
  '192.168.0.0/16',
] as const;

type ResolveAlibabaCloudVpcCidrsInput = {
  vpcCidr: string;
  networkZoneCidrs: string[];
};

export function resolveAlibabaCloudVpcCidrs(
  input: ResolveAlibabaCloudVpcCidrsInput,
): string[] {
  const primaryVpcCidr = parseRequiredNetworkCidr(input.vpcCidr, 'VPC CIDR');
  assertPrivateCidr(primaryVpcCidr, 'VPC CIDR');
  const secondaryVpcCidrs = DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS.map((cidr) =>
    parseRequiredNetworkCidr(cidr, '附加 VPC CIDR'),
  );
  const networkZoneCidrs = input.networkZoneCidrs.map((cidr, index) =>
    parseRequiredNetworkCidr(cidr, `交换机网段 ${index + 1}`),
  );

  for (const secondaryVpcCidr of secondaryVpcCidrs) {
    if (cidrRangesOverlap(primaryVpcCidr, secondaryVpcCidr)) {
      throw new Error(
        `VPC CIDR ${primaryVpcCidr.cidr} 与默认附加 VPC CIDR ${secondaryVpcCidr.cidr} 重叠`,
      );
    }
  }

  assertNetworkZonesDoNotOverlap(networkZoneCidrs);

  const invalidNetworkZoneCidrs = networkZoneCidrs.filter(
    (networkZoneCidr) =>
      !cidrRangeContains(primaryVpcCidr, networkZoneCidr) &&
      !secondaryVpcCidrs.some((cidr) => cidrRangeContains(cidr, networkZoneCidr)),
  );

  if (invalidNetworkZoneCidrs.length > 0) {
    throw new Error(
      `交换机网段 ${invalidNetworkZoneCidrs.map((cidr) => cidr.cidr).join('、')} 不属于固定 VPC 网段（${[
        primaryVpcCidr.cidr,
        ...DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS,
      ].join('、')}）`,
    );
  }

  return [...DEFAULT_ALIBABA_CLOUD_SECONDARY_VPC_CIDRS];
}

export function resolveOpenStackVpcCidrs(
  input: ResolveAlibabaCloudVpcCidrsInput,
): string[] {
  const primaryVpcCidr = parseRequiredNetworkCidr(input.vpcCidr, 'VPC CIDR');
  assertPrivateCidr(primaryVpcCidr, 'VPC CIDR');
  const networkZoneCidrs = input.networkZoneCidrs.map((cidr, index) => {
    const parsed = parseRequiredNetworkCidr(cidr, `交换机网段 ${index + 1}`);
    assertPrivateCidr(parsed, `交换机网段 ${index + 1}`);
    return parsed;
  });
  assertNetworkZonesDoNotOverlap(networkZoneCidrs);
  return [
    ...new Set(
      networkZoneCidrs
        .filter((zoneCidr) => !cidrRangeContains(primaryVpcCidr, zoneCidr))
        .map((zoneCidr) => zoneCidr.cidr),
    ),
  ];
}

export function assertIpv4AddressInCidr(
  ipAddress: string,
  cidr: string,
  fieldName: string,
) {
  const address = ipv4ToUint32(ipAddress);
  if (address === null) {
    throw new Error(`${fieldName} 必须是 IPv4 地址`);
  }
  const parsedCidr = parseRequiredNetworkCidr(cidr, '交换机网段');

  if (address < parsedCidr.network || address > parsedCidr.broadcast) {
    throw new Error(`${fieldName} ${ipAddress} 不属于交换机网段 ${parsedCidr.cidr}`);
  }
}

function assertNetworkZonesDoNotOverlap(networkZoneCidrs: ParsedIpv4CidrRange[]) {
  for (let index = 0; index < networkZoneCidrs.length; index += 1) {
    const current = networkZoneCidrs[index]!;

    for (const candidate of networkZoneCidrs.slice(index + 1)) {
      if (cidrRangesOverlap(current, candidate)) {
        throw new Error(`交换机网段 ${current.cidr} 与 ${candidate.cidr} 重叠`);
      }
    }
  }
}

function assertPrivateCidr(cidr: ParsedIpv4CidrRange, fieldName: string) {
  if (!isRfc1918Ipv4Cidr(cidr)) {
    throw new Error(`${fieldName} ${cidr.cidr} 不属于支持的私有 IPv4 地址范围（RFC1918）`);
  }
}

function parseRequiredNetworkCidr(value: string, fieldName: string): ParsedIpv4CidrRange {
  const anyParsed = parseIpv4CidrRange(value);
  if (!anyParsed) {
    throw new Error(`${fieldName} 必须是 IPv4 CIDR`);
  }
  const networkParsed = parseIpv4CidrRange(value, { requireNetworkAddress: true });
  if (!networkParsed) {
    throw new Error(`${fieldName} 必须使用网络地址`);
  }
  return networkParsed;
}
