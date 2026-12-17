import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { configuredOssContext } from '../admin/cloud-account-contexts.service';
import { SystemConfigService } from '../admin/system-config.service';
import { attachmentStorage, workspaceKeySegment, type ObjectReference, type Storage } from './practical-attachment-store';

const unavailable = () => new ServiceUnavailableException('请在基础配置中为此阿里云账号指定 OSS 存储桶。');
const workspaceMismatch = () => new ServiceUnavailableException('教学附件不属于当前教学空间。');
const bindingPattern = /^(\d{1,32})\.([a-z0-9-]{2,40})\.([a-z0-9][a-z0-9-]{1,61}[a-z0-9])(?:\.\d{1,15})?$/;

@Injectable()
export class WorkspaceAttachmentStorage {
  constructor(private readonly db: PrismaService, private readonly config: SystemConfigService) {}

  async forUpload(workspaceId: string): Promise<Storage> {
    if (process.env.TEACHING_ATTACHMENT_STORAGE && process.env.TEACHING_ATTACHMENT_STORAGE !== 'cloud-workspace') return attachmentStorage();
    const rows = await runInSystemCloudWorkspaceScope(() => this.db.cloudAccountContext.findMany({
      where: { cloudWorkspaceId: workspaceId, provider: 'alibaba_cloud', status: 'ready', imageImportBucket: { not: '' }, cloudWorkspace: { archivedAt: null } },
      select: { id: true, imageImportBucket: true, bucketStatus: true, cloudWorkspace: { select: { activeCloudAccountContextId: true } } },
    }));
    const row = configuredOssContext(rows, rows[0]?.cloudWorkspace.activeCloudAccountContextId);
    if (!row) throw unavailable();
    return this.storage(row.id, row.imageImportBucket);
  }

  async forFile(file: ObjectReference): Promise<Storage> {
    if (!file.objectKey || file.objectKey.includes('\0') || file.objectKey.includes('\\') || file.objectKey.includes('..')) {
      throw workspaceMismatch();
    }
    const parts = file.objectKey.split('/');
    if (parts.length === 5) {
      if (parts[0] !== 'training' || (parts[2] !== 'question-attachments' && parts[2] !== 'teacher-wp')) throw workspaceMismatch();
      if (file.cloudWorkspaceId && parts[3] !== workspaceKeySegment(file.cloudWorkspaceId)) throw workspaceMismatch();
      return attachmentStorage();
    }
    if (parts.length !== 6 || !file.cloudWorkspaceId || parts[0] !== 'training' || parts[1] !== 'production'
      || parts[3] !== workspaceKeySegment(file.cloudWorkspaceId)) throw unavailable();
    const binding = bindingPattern.exec(parts[4]);
    if (!binding) throw unavailable();
    const [, accountUid, regionId, bucket] = binding;
    const row = await runInSystemCloudWorkspaceScope(() => this.db.cloudAccountContext.findFirst({
      where: { cloudWorkspaceId: file.cloudWorkspaceId, provider: 'alibaba_cloud', accountUid, regionId, status: 'ready', cloudWorkspace: { archivedAt: null } }, select: { id: true },
    }));
    if (!row) throw unavailable();
    return this.storage(row.id, bucket);
  }

  private async storage(id: string, bucket: string): Promise<Storage> {
    const context = await runInSystemCloudWorkspaceScope(() => this.config.getAccountContextById(id));
    const location = `${context.accountUid}.${context.defaultRegion}.${bucket}`;
    const match = bindingPattern.exec(location);
    if (context.provider !== 'alibaba_cloud' || match?.[3] !== bucket) throw unavailable();
    return { environment: 'production', binding: location, bucket, region: context.defaultRegion,
      accessKeyId: context.accessKeyId, secret: context.accessKeySecret, token: undefined };
  }
}
