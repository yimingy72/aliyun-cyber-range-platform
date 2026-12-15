import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { SystemCloudAccountContext } from './system-config.service';
import { signAliyunRpcQuery } from './image-catalog-rpc-signer';
import { sanitizeAliyunErrorCode } from './aliyun-error-code';
import { OpenStackRequestError } from './openstack-client';
import {
  createOpenStackClient,
  extractOpenStackServerIps,
  mapOpenStackServerPowerState,
  resolveOpenStackPowerStopMode,
  verifyOpenStackAccountIdentity,
} from './openstack-account-client';

export type ResetCloudRow = Record<string, any>;
type ResetCloudAction = 'GetCallerIdentity' | 'DescribeInstances' | 'DescribeDisks' | 'DescribeImages' | 'StopInstance' | 'StartInstance' | 'ReInitDisk';
export class NodeResetCloudError extends Error {
  constructor(readonly action: string, readonly code: string, readonly requestId: string | null, readonly rejected: boolean) {
    super(`NODE_RESET_CLOUD:${action}:${code}`);
  }
}

@Injectable()
export class RangeNodeResetCloudClient {
  async verifyAccount(account: SystemCloudAccountContext) {
    if (account.provider === 'openstack') {
      await verifyOpenStackAccountIdentity(account, account.defaultRegion, 'RESET_ACCOUNT_MISMATCH');
      return;
    }
    const body = await this.rpc(account,'GetCallerIdentity',{});
    if (String(body.AccountId) !== account.accountUid) throw new Error('RESET_ACCOUNT_MISMATCH');
  }
  async host(account: SystemCloudAccountContext, id: string) {
    if (account.provider === 'openstack') {
      const client = createOpenStackClient(account);
      let server;
      try {
        server = await client.getServer(id, account.defaultRegion);
      } catch (error) {
        if (error instanceof OpenStackRequestError) {
          throw new NodeResetCloudError('GetServer', error.code, error.requestId ?? null, error.status >= 400 && error.status < 500);
        }
        throw error;
      }
      if (!server || server.id !== id) throw new Error('RESET_HOST_NOT_EXACT');
      let ports: Array<{ id: string; networkId: string; macAddress?: string; fixedIps: Array<{ subnetId: string; ipAddress: string }>; securityGroups: string[] }> = [];
      try {
        ports = await client.listPorts({ device_id: id }, account.defaultRegion);
      } catch (error) {
        if (error instanceof OpenStackRequestError) {
          throw new NodeResetCloudError('ListPorts', error.code, error.requestId ?? null, error.status >= 400 && error.status < 500);
        }
        throw error;
      }
      const mapped = mapOpenStackServerPowerState(server);
      const stopMode = resolveOpenStackPowerStopMode(account);
      const rawStatus = server.status.toUpperCase();
      const stoppedMode =
        mapped.status === 'Stopped'
          ? stopMode === 'os-stop' && rawStatus === 'SHUTOFF'
            ? 'StopCharging'
            : mapped.stoppedMode
          : null;
      const { floatingIps, fixedIps } = extractOpenStackServerIps(server);
      return {
        __provider: 'openstack',
        __rawStatus: rawStatus,
        __taskState: server.taskState ?? null,
        __updated: server.updated ?? null,
        __fault: server.fault ?? null,
        __metadata: { ...server.metadata },
        __addresses: server.addresses,
        __ports: ports,
        __floatingIp: floatingIps[0] ?? null,
        __fixedIps: fixedIps,
        __stopMode: stopMode,
        InstanceId: server.id,
        ImageId: server.imageId ?? null,
        RegionId: account.defaultRegion,
        Status: mapped.status,
        StoppedMode: stoppedMode,
        AutoReleaseTime: null,
      };
    }
    const rows = await this.pages(account,'DescribeInstances',{InstanceIds:JSON.stringify([id])},'Instances','Instance','InstanceId');
    if (rows.length !== 1 || rows[0].InstanceId !== id) throw new Error('RESET_HOST_NOT_EXACT');
    return rows[0];
  }
  async disks(account: SystemCloudAccountContext, hostId: string) {
    if (account.provider === 'openstack') {
      const client = createOpenStackClient(account);
      const attachments = await client.listServerVolumeAttachments(hostId, account.defaultRegion);
      const rootIndex = attachments.findIndex(
        (att) => att.device && /^\/dev\/(?:vda|sda|hda|xvda)$/i.test(att.device.trim()),
      );
      return attachments.map((att, index) => ({
        DiskId: att.volumeId,
        InstanceId: att.serverId,
        Type: (rootIndex >= 0 ? index === rootIndex : index === 0 && !att.device) ? 'system' : 'data',
        DeleteWithInstance: att.deleteOnTermination ?? true,
        Status: 'In_use',
      }));
    }
    return this.pages(account,'DescribeDisks',{InstanceId:hostId},'Disks','Disk','DiskId');
  }
  async disk(account: SystemCloudAccountContext, id: string) {
    if (account.provider === 'openstack') {
      const client = createOpenStackClient(account);
      const volume = await client.getVolume(id, account.defaultRegion);
      if (!volume || volume.id !== id) throw new Error('RESET_DISK_NOT_EXACT');
      return {
        DiskId: volume.id,
        InstanceId: volume.attachments[0]?.serverId ?? null,
        Type: volume.bootable ? 'system' : 'data',
        Status: volume.status === 'in-use' ? 'In_use' : volume.status,
      };
    }
    const rows = await this.pages(account,'DescribeDisks',{DiskIds:JSON.stringify([id])},'Disks','Disk','DiskId');
    if (rows.length !== 1 || rows[0].DiskId !== id) throw new Error('RESET_DISK_NOT_EXACT');
    return rows[0];
  }
  async image(account: SystemCloudAccountContext, id: string) {
    if (account.provider === 'openstack') {
      const client = createOpenStackClient(account);
      const img = await client.getImage(id, account.defaultRegion);
      if (!img || img.id !== id || img.status.toLowerCase() !== 'active') throw new Error('RESET_IMAGE_UNAVAILABLE');
      return { ImageId: img.id, Status: 'Available', __image: img };
    }
    const body=await this.rpc(account,'DescribeImages',{ImageId:id,PageNumber:'1',PageSize:'10'});
    const rows=body.Images?.Image;
    if (!Array.isArray(rows) || rows.length !== 1 || body.TotalCount !== 1&&body.TotalCount !== '1' || rows[0]?.ImageId !== id
      || rows[0].Status !== 'Available') throw new Error('RESET_IMAGE_UNAVAILABLE');
    return rows[0];
  }
  async stop(account: SystemCloudAccountContext, id: string) {
    if (account.provider === 'openstack') {
      const client = createOpenStackClient(account);
      try {
        await client.serverAction(id, 'os-stop', {}, account.defaultRegion);
      } catch (error) {
        if (error instanceof OpenStackRequestError) {
          throw new NodeResetCloudError('StopServer', error.code, error.requestId ?? null, error.status >= 400 && error.status < 500);
        }
        throw error;
      }
      return { requestId: `openstack-os-stop-${randomUUID()}` };
    }
    return this.receipt(await this.rpc(account,'StopInstance',{InstanceId:id,ForceStop:'false',StoppedMode:'KeepCharging'}));
  }
  async start(account: SystemCloudAccountContext, id: string) {
    if (account.provider === 'openstack') {
      const client = createOpenStackClient(account);
      try {
        const current = await client.getServer(id, account.defaultRegion);
        const rawStatus = current?.status?.toUpperCase() ?? '';
        const action = rawStatus === 'SHELVED' || rawStatus === 'SHELVED_OFFLOADED' ? 'unshelve' : 'os-start';
        await client.serverAction(id, action, {}, account.defaultRegion);
        return { requestId: `openstack-${action}-${randomUUID()}` };
      } catch (error) {
        if (error instanceof OpenStackRequestError) {
          throw new NodeResetCloudError('StartServer', error.code, error.requestId ?? null, error.status >= 400 && error.status < 500);
        }
        throw error;
      }
    }
    return this.receipt(await this.rpc(account,'StartInstance',{InstanceId:id}));
  }
  async reinitialize(account: SystemCloudAccountContext, diskId: string, password: string) {
    return this.receipt(await this.rpc(account,'ReInitDisk',{DiskId:diskId,Password:password,AutoStartInstance:'false'}));
  }
  async rebuild(
    account: SystemCloudAccountContext,
    serverId: string,
    options: { imageRef: string; adminPass?: string; userData?: string; metadata?: Record<string, string> },
  ) {
    if (account.provider !== 'openstack') throw new Error('RESET_ACCOUNT_UNVERIFIED');
    const client = createOpenStackClient(account);
    try {
      await client.serverAction(
        serverId,
        'rebuild',
        {
          rebuild: {
            imageRef: options.imageRef,
            ...(options.adminPass ? { adminPass: options.adminPass } : {}),
            ...(options.userData ? { userData: options.userData } : {}),
            ...(options.metadata ? { metadata: options.metadata } : {}),
          },
        },
        account.defaultRegion,
      );
      return { requestId: `openstack-rebuild-${randomUUID()}` };
    } catch (error) {
      if (error instanceof OpenStackRequestError) {
        throw new NodeResetCloudError('RebuildServer', error.code, error.requestId ?? null, error.status >= 400 && error.status < 500);
      }
      throw error;
    }
  }
  private receipt(body: ResetCloudRow) { return {requestId:body.RequestId as string}; }
  private async pages(account: SystemCloudAccountContext, action: 'DescribeInstances'|'DescribeDisks', parameters: Record<string,string>, container: string, set: string, idKey: string) {
    const result: ResetCloudRow[]=[],ids=new Set<string>(),tokens=new Set<string>();
    let token: string|undefined;
    for(let page=0;page<100;page++) {
      const body=await this.rpc(account,action,{...parameters,MaxResults:'100',...(token?{NextToken:token}:{})});
      const rows=body[container]?.[set];
      if(!Array.isArray(rows)||rows.length>100) throw new Error('RESET_INCOMPLETE_CLOUD_PAGE');
      for(const row of rows) {
        if(!row||typeof row[idKey]!=='string'||!row[idKey].trim()||ids.has(row[idKey])) throw new Error('RESET_DUPLICATE_CLOUD_ID');
        ids.add(row[idKey]);result.push(row);
      }
      // These APIs document TotalCount as meaningless for token pagination.
      if(body.NextToken===undefined||body.NextToken===null||body.NextToken==='') return result;
      if(typeof body.NextToken!=='string'||tokens.has(body.NextToken)) throw new Error('RESET_INCOMPLETE_CLOUD_PAGE');
      token=body.NextToken;tokens.add(token);
    }
    throw new Error('RESET_CLOUD_PAGE_LIMIT');
  }
  private async rpc(account: SystemCloudAccountContext, action: ResetCloudAction, parameters: Record<string,string>) {
    if(account.provider!=='alibaba_cloud'||!account.accountUidResolved) throw new Error('RESET_ACCOUNT_UNVERIFIED');
    const sts=action==='GetCallerIdentity';
    const secrets=[account.accessKeyId,account.accessKeySecret,parameters.Password].filter(Boolean);
    const query=signAliyunRpcQuery({Action:action,AccessKeyId:account.accessKeyId,Format:'JSON',RegionId:account.defaultRegion,
      SignatureMethod:'HMAC-SHA1',SignatureNonce:randomUUID(),SignatureVersion:'1.0',Timestamp:new Date().toISOString().replace(/\.\d{3}Z$/,'Z'),
      Version:sts?'2015-04-01':'2014-05-26',...parameters},account.accessKeySecret);
    let response: Response,body: ResetCloudRow;
    try { response=await fetch(`https://${sts?'sts.aliyuncs.com':`ecs.${account.defaultRegion}.aliyuncs.com`}/?${query}`,{signal:AbortSignal.timeout(30_000)}); }
    catch { throw new NodeResetCloudError(action,'REQUEST_UNVERIFIED',null,false); }
    try { body=await response.json(); } catch { throw new NodeResetCloudError(action,'RESPONSE_UNVERIFIED',null,false); }
    const requestId=typeof body?.RequestId==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(body.RequestId)
      && !secrets.some(secret=>body.RequestId.includes(secret)) ? body.RequestId : null;
    const errorCode=body&&typeof body==='object'&&!Array.isArray(body)?sanitizeAliyunErrorCode(body.Code,secrets):null;
    if(!body||typeof body!=='object'||Array.isArray(body)||!response.ok||body.Code&&body.Code!=='Success'||!requestId) {
      throw new NodeResetCloudError(action,errorCode??'RESPONSE_UNVERIFIED',requestId,
        !!requestId&&response.status>=400&&response.status<500);
    }
    return body;
  }
}
