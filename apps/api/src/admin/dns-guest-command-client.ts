import { ConflictException } from '@nestjs/common';
import { imageRpc, cloudItems, cloudTags } from './aliyun-image-rpc';
import type { RangeInstanceRecord } from './admin-record.types';
import type { SystemCloudAccountContext } from './system-config.service';

export const OPENSTACK_DNS_UNSUPPORTED_CODE = 'DNS_OPENSTACK_AGENT_UNSUPPORTED';
export const OPENSTACK_DNS_UNSUPPORTED_MESSAGE =
  'OpenStack 私有云无原生云助手 Agent，不支持在线下发或回读 DNS 命令；DNS 由实例创建期通过 cloud-init 与子网 dns_nameservers 注入。';

function throwOpenStackDnsUnsupported(): never {
  throw new ConflictException({
    code: OPENSTACK_DNS_UNSUPPORTED_CODE,
    message: OPENSTACK_DNS_UNSUPPORTED_MESSAGE,
  });
}

const receipt = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(value)) throw new Error('DNS_CLOUD_RECEIPT_INVALID');
  return value;
};
export type GuestCommandResult = { status: 'pending' | 'success' | 'failed'; output?: string; exitCode?: number; requestId: string };

// Only the platform's fixed DNS reader is submitted; no caller-supplied command or cloud ID is accepted.
export class DnsGuestCommandClient {
  async assertOwned(instance: RangeInstanceRecord, nodeId: string, id: string, account: SystemCloudAccountContext) {
    if (account.provider === 'openstack') {
      throwOpenStackDnsUnsupported();
    }
    const source = instance.resourceSummary?.executionContext;
    if (!source || source.provider !== account.provider || source.cloudAccountContextId !== account.cloudAccountContextId
      || source.cloudAccountUid !== account.accountUid || source.regionId !== account.defaultRegion || !account.accountUidResolved)
      throw new Error('DNS_FROZEN_ACCOUNT_MISMATCH');
    if (account.provider !== 'alibaba_cloud' || !/^i-[a-z0-9]+$/.test(id)) throw new Error('DNS_INSTANCE_ID_INVALID');
    const response = await this.ali(account, 'DescribeInstances', { InstanceIds: JSON.stringify([id]), PageSize: '100', PageNumber: '1' });
    receipt(response.RequestId);
    const rows = cloudItems<Record<string, any>>(response, 'Instances', 'Instance');
    if (Number(response.TotalCount) !== 1 || rows.length !== 1 || rows[0].InstanceId !== id
      || rows[0].RegionId !== account.defaultRegion || rows[0].Status !== 'Running') throw new Error('DNS_INSTANCE_NOT_RUNNING');
    const tags = cloudTags(rows[0].Tags);
    if (tags.CreatedBy !== 'cyber-range-platform' || tags.CloudAccountUid !== account.accountUid
      || tags.CloudAccountContextId !== account.cloudAccountContextId || tags.PlatformHostKey !== nodeId
      || ![tags.RangeInstanceId, tags.PlatformRangeInstanceId, tags.range_instance_id].includes(instance.id)
      || instance.ownerUserId && tags.PlatformUserId !== instance.ownerUserId) throw new Error('DNS_INSTANCE_OWNERSHIP_UNPROVEN');
  }

  async submit(account: SystemCloudAccountContext, id: string, script: string, nonce: string) {
    if (account.provider === 'openstack') {
      throwOpenStackDnsUnsupported();
    }
    const encoded = Buffer.from(script, 'utf8').toString('base64');
    if (encoded.length > 64 * 1024) throw new Error('DNS_COMMAND_TOO_LARGE');
    const result = await this.ali(account, 'RunCommand', { 'InstanceId.1': id, CommandContent: encoded,
      Type: 'RunPowerShellScript', Name: `dns-check-${nonce.slice(0, 24)}`, Timeout: '60', KeepCommand: 'false',
      ContentEncoding: 'Base64', RepeatMode: 'Once', EnableParameter: 'false' });
    return { invocationId: receipt(result.InvokeId), requestId: receipt(result.RequestId) };
  }

  async read(account: SystemCloudAccountContext, invocationId: string, id: string): Promise<GuestCommandResult> {
    if (account.provider === 'openstack') {
      throwOpenStackDnsUnsupported();
    }
    receipt(invocationId);
    const result = await this.ali(account, 'DescribeInvocationResults', { InvokeId: invocationId, 'InstanceId.1': id,
      ContentEncoding: 'Base64', PageSize: '1', PageNumber: '1' });
    const requestId = receipt(result.RequestId), page = result.Invocation;
    if (!page || page.NextToken || result.NextToken) throw new Error('DNS_COMMAND_RESULT_INCOMPLETE');
    const rows = cloudItems<Record<string, any>>(page, 'InvocationResults', 'InvocationResult');
    if (Number(page.TotalCount) !== rows.length || rows.length > 1) throw new Error('DNS_COMMAND_RESULT_INCOMPLETE');
    if (!rows.length) return { status: 'pending', requestId };
    const row = rows[0];
    if (row.InstanceId !== id || row.InvokeId !== invocationId) throw new Error('DNS_COMMAND_RESULT_MISMATCH');
    if (['Pending', 'Running', 'Scheduled'].includes(row.InvocationStatus)) return { status: 'pending', requestId };
    if (row.Dropped !== 0) throw new Error('DNS_COMMAND_RESULT_INCOMPLETE');
    return { status: row.InvocationStatus === 'Success' ? 'success' : 'failed', requestId, output: this.decode(row.Output), exitCode: row.ExitCode };
  }

  private decode(value: unknown) {
    if (typeof value !== 'string' || value.length > 32 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
      throw new Error('DNS_COMMAND_OUTPUT_INVALID');
    const data = Buffer.from(value, 'base64');
    if (data.length > 24 * 1024 || data.toString('base64') !== value) throw new Error('DNS_COMMAND_OUTPUT_INVALID');
    return data.toString('utf8');
  }
  private ali(account: SystemCloudAccountContext, action: string, parameters: Record<string, string>) {
    return imageRpc<Record<string, any>>({ provider: account.provider, accessKeyId: account.accessKeyId,
      accessKeySecret: account.accessKeySecret, regionId: account.defaultRegion }, action, parameters);
  }
}
