import { BadGatewayException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { readAliyunOssBucketIdentity } from '../admin/billing-oss-binding-proof';
import { SystemConfigService } from '../admin/system-config.service';
import { attachmentStorage, type ObjectReference, type Storage } from './practical-attachment-store';

const unavailable = () => new ServiceUnavailableException('请在基础配置中为此阿里云账号设置已验证的私有 OSS 存储桶。');

@Injectable()
export class WorkspaceAttachmentStorage {
  constructor(private readonly db: PrismaService, private readonly config: SystemConfigService) {}

  async forUpload(workspaceId: string): Promise<Storage> {
    if (process.env.TEACHING_ATTACHMENT_STORAGE && process.env.TEACHING_ATTACHMENT_STORAGE !== 'cloud-workspace') return attachmentStorage();
    const rows = await runInSystemCloudWorkspaceScope(() => this.db.cloudAccountContext.findMany({
      where: { cloudWorkspaceId: workspaceId, provider: 'alibaba_cloud', status: 'ready', bucketStatus: 'ready', imageImportBucket: { not: '' }, cloudWorkspace: { archivedAt: null } },
      select: { id: true, imageImportBucket: true, cloudWorkspace: { select: { activeCloudAccountContextId: true } } },
    }));
    const row = rows.find(item => item.id === item.cloudWorkspace.activeCloudAccountContextId) ?? (rows.length === 1 ? rows[0] : null);
    if (!row) throw unavailable();
    return this.verified(row.id, row.imageImportBucket);
  }

  async forFile(file: ObjectReference): Promise<Storage> {
    const parts = file.objectKey.split('/');
    if (parts.length === 5) return attachmentStorage();
    if (parts.length !== 6 || !file.cloudWorkspaceId || parts[0] !== 'training' || parts[1] !== 'production'
      || parts[3] !== createHash('sha256').update(file.cloudWorkspaceId).digest('hex').slice(0, 32)) throw unavailable();
    const binding = /^(\d{1,32})\.([a-z0-9-]{2,40})\.([a-z0-9-]{3,63})\.(\d{1,15})$/.exec(parts[4]);
    if (!binding) throw unavailable();
    const [, accountUid, regionId, bucket] = binding;
    const row = await runInSystemCloudWorkspaceScope(() => this.db.cloudAccountContext.findFirst({
      where: { cloudWorkspaceId: file.cloudWorkspaceId, provider: 'alibaba_cloud', accountUid, regionId, status: 'ready', cloudWorkspace: { archivedAt: null } }, select: { id: true },
    }));
    if (!row) throw unavailable();
    return this.verified(row.id, bucket, parts[4]);
  }

  private async verified(id: string, bucket: string, expectedBinding?: string): Promise<Storage> {
    const context = await runInSystemCloudWorkspaceScope(() => this.config.getAccountContextById(id));
    const identity = await readAliyunOssBucketIdentity(context, bucket, 'training/production/').catch(() => { throw new BadGatewayException('无法核实教学文件存储桶的归属、区域和私有访问权限。'); });
    const binding = `${context.accountUid}.${context.defaultRegion}.${bucket}.${Date.parse(identity.bucketCreatedAt)}`;
    if (expectedBinding && binding !== expectedBinding) throw unavailable();
    return { environment: 'production', binding, bucket, region: context.defaultRegion, accessKeyId: context.accessKeyId, secret: context.accessKeySecret, token: undefined };
  }
}
