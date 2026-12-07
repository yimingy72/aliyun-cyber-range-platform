import { BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { request as http } from 'node:http';
import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { CloudAccountContextsService } from './cloud-account-contexts.service';
import type { BackupBucketDto } from './dto/cloud-account-context.dto';

type BackupLocation = { bucket: string; regionId: string };
export type BackupState = { state: 'idle' | 'checking' | 'saving' | 'restoring' | 'saved' | 'restored' | 'empty' | 'existing' | 'failed'; message: string; location: BackupLocation | null; updatedAt?: string };
const states = new Set(['idle', 'checking', 'saving', 'restoring', 'saved', 'restored', 'empty', 'existing', 'failed']);

@Injectable()
export class PlatformBackupService {
  constructor(private readonly db: PrismaService, private readonly accounts: CloudAccountContextsService) {}

  async run(workspaceId: string, action: 'status' | 'bind' | 'backup' | 'discover', actor: { id: string; isPlatformManager?: boolean }, target?: BackupBucketDto) {
    if (!actor.isPlatformManager) throw new ForbiddenException('仅平台管理员可以备份或导入平台数据。');
    if (action === 'bind' && (!target?.bucket || !target.regionId)) throw new BadRequestException('请填写备份桶名称和地域。');
    if (action !== 'bind' && (target?.bucket !== undefined || target?.regionId !== undefined)) throw new BadRequestException('请先绑定要使用的备份桶。');
    return runInSystemCloudWorkspaceScope(async () => {
      const space = await this.db.cloudWorkspace.findFirst({ where: { id: workspaceId, provider: 'alibaba_cloud', archivedAt: null, isReadOnly: false },
        select: { accountUid: true, activeCloudAccountContextId: true, cloudAccountContextRows: { where: { status: 'ready' }, orderBy: { id: 'asc' }, select: { id: true } } } });
      if (!space?.accountUid || !space.cloudAccountContextRows.length) throw new BadRequestException('请先绑定并验证阿里云账号。');
      if (action === 'status') return this.call({ action, accountUid: space.accountUid });
      const row = space.cloudAccountContextRows.find(c => c.id === space.activeCloudAccountContextId) ?? space.cloudAccountContextRows[0];
      const context = await this.accounts.getCredentials(row.id, { requireReady: true });
      if (context.accountUid !== space.accountUid || context.provider !== 'alibaba_cloud' || context.cloudWorkspaceId !== workspaceId) throw new ForbiddenException();
      return this.call({ action, actorId: actor.id, accountUid: space.accountUid, ...(action === 'bind' && { bucket: target!.bucket, regionId: target!.regionId }),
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
            if (typeof status.message !== 'string' || status.message.length > 500) return fail();
            if (res.statusCode === 400) return reject(new BadRequestException(status.message));
            if (res.statusCode === 409) return reject(new ConflictException(status.message));
            if (res.statusCode !== 200 || !states.has(status.state)) return fail();
            const location = status.location;
            if (location != null && (typeof location.bucket !== 'string' || typeof location.regionId !== 'string')) return fail();
            resolve({ state: status.state, message: status.message, updatedAt: status.updatedAt, location: location ? { bucket: location.bucket, regionId: location.regionId } : null });
          } catch { fail(); }
        });
      });
      req.setTimeout(5000, () => req.destroy()); req.on('error', fail); req.end(JSON.stringify(input));
    });
  }
}
