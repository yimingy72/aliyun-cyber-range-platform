import { BadRequestException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { request as http } from 'node:http';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { CloudAccountContextsService } from './cloud-account-contexts.service';

export type BackupState = { state: 'idle' | 'checking' | 'saving' | 'restoring' | 'saved' | 'restored' | 'empty' | 'existing' | 'failed'; message: string; updatedAt?: string };
const states = new Set(['idle', 'checking', 'saving', 'restoring', 'saved', 'restored', 'empty', 'existing', 'failed']);

@Injectable()
export class PlatformBackupService {
  constructor(private readonly db: PrismaService, private readonly accounts: CloudAccountContextsService) {}

  async run(workspaceId: string, action: 'status' | 'backup' | 'discover', actor: { id: string; isPlatformManager?: boolean }) {
    if (!actor.isPlatformManager) throw new ForbiddenException('仅平台管理员可以备份或导入平台数据。');
    return runInSystemCloudWorkspaceScope(async () => {
      const space = await this.db.cloudWorkspace.findFirst({ where: { id: workspaceId, provider: 'alibaba_cloud', archivedAt: null, isReadOnly: false },
        select: { accountUid: true, activeCloudAccountContextId: true, cloudAccountContextRows: { where: { status: 'ready' }, select: { id: true, regionId: true, imageImportBucket: true, bucketStatus: true } } } });
      if (!space?.accountUid || !space.cloudAccountContextRows.length) throw new BadRequestException('请先绑定并验证阿里云账号。');
      if (action === 'status') return this.call({ action, accountUid: space.accountUid });
      const configured = space.cloudAccountContextRows.filter(c => c.bucketStatus === 'ready' && c.imageImportBucket);
      const row = configured.find(c => c.id === space.activeCloudAccountContextId) ?? (configured.length === 1 ? configured[0] : undefined);
      if (action === 'backup' && !row) throw new BadRequestException('请在该账号的基础配置中指定已验证的私有 OSS 存储桶。');
      const context = await this.accounts.getCredentials((row ?? space.cloudAccountContextRows.find(c => c.id === space.activeCloudAccountContextId) ?? space.cloudAccountContextRows[0]).id, { requireReady: true });
      if (context.accountUid !== space.accountUid || context.provider !== 'alibaba_cloud' || context.cloudWorkspaceId !== workspaceId) throw new ForbiddenException();
      return this.call({ action, actorId: actor.id, accountUid: space.accountUid, regionId: context.regionId, bucket: row?.imageImportBucket,
        accessKeyId: context.accessKeyId, accessKeySecret: context.accessKeySecret });
    });
  }

  private call(input: object): Promise<BackupState> {
    const socketPath = process.env.PLATFORM_BACKUP_SOCKET;
    if (!socketPath) throw new ServiceUnavailableException('平台备份服务尚未连接。');
    return new Promise((resolve, reject) => {
      const fail = () => reject(new ServiceUnavailableException('平台备份服务暂不可用，请重新检查备份状态。'));
      const req = http({ socketPath, path: '/operations', method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { text += chunk; if (text.length > 8192) res.destroy(); });
        res.on('error', fail);
        res.on('end', () => {
          try {
            const status = JSON.parse(text) as BackupState;
            if (res.statusCode !== 200 || !states.has(status.state) || typeof status.message !== 'string' || status.message.length > 500) return fail();
            resolve({ state: status.state, message: status.message, updatedAt: status.updatedAt });
          } catch { fail(); }
        });
      });
      req.setTimeout(5000, () => req.destroy()); req.on('error', fail); req.end(JSON.stringify(input));
    });
  }
}
