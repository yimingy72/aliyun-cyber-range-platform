import { BadRequestException, ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { request as http } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';

import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { PrismaService } from '../database/prisma.service';
import { CloudAccountContextsService } from './cloud-account-contexts.service';
import type { BackupBucketDto } from './dto/cloud-account-context.dto';
import { probeOpenStackObjectStorage } from './openstack-swift-client';
import type { OpenStackProviderConfig } from './openstack-types';

const execFileAsync = promisify(execFile);
const TIMESTAMP_DIR_RE = /^\d{8}T\d{6}Z$/;

type BackupLocation = { bucket: string; regionId: string };
export type OpenStackBackupEntry = {
  timestamp: string;
  hasManifest: boolean;
  hasSha256Sums: boolean;
  swiftUploaded: boolean;
  cinderSnapshotRecorded: boolean;
  createdAt: string;
};
export type BackupState = {
  state: 'idle' | 'checking' | 'saving' | 'restoring' | 'saved' | 'restored' | 'empty' | 'existing' | 'failed';
  message: string;
  location: BackupLocation | null;
  updatedAt?: string;
  storageMode?: 'oss' | 'local' | 'swift';
  backupDir?: string;
  swiftContainer?: string | null;
  backups?: OpenStackBackupEntry[];
};
const states = new Set(['idle', 'checking', 'saving', 'restoring', 'saved', 'restored', 'empty', 'existing', 'failed']);

function resolveOpenStackBackupDir(): string {
  const explicit = process.env.PLATFORM_BACKUP_LOCAL_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const dataDir = process.env.CYBER_RANGE_DATA_DIR?.trim() || '/data/cyber-range';
  return path.resolve(dataDir, 'backups');
}

function scanLocalOpenStackBackups(backupDir: string): OpenStackBackupEntry[] {
  if (!existsSync(backupDir)) return [];
  const entries: OpenStackBackupEntry[] = [];
  for (const name of readdirSync(backupDir)) {
    if (!TIMESTAMP_DIR_RE.test(name)) continue;
    const full = path.join(backupDir, name);
    try {
      const stat = statSync(full);
      if (!stat.isDirectory()) continue;
      const hasManifest = existsSync(path.join(full, 'deployment-manifest.json'));
      const hasSha256Sums = existsSync(path.join(full, 'SHA256SUMS'));
      const swiftUploaded = existsSync(path.join(backupDir, `${name}.swift-backup.json`));
      const cinderSnapshotRecorded = existsSync(path.join(backupDir, `${name}.cinder-snapshot.txt`));
      let createdAt = stat.mtime.toISOString();
      if (hasManifest) {
        try {
          const parsed = JSON.parse(readFileSync(path.join(full, 'deployment-manifest.json'), 'utf8')) as {
            timestampUtc?: string;
          };
          if (typeof parsed.timestampUtc === 'string' && TIMESTAMP_DIR_RE.test(parsed.timestampUtc)) {
            const ts = parsed.timestampUtc;
            createdAt = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}Z`;
          }
        } catch {
          // Keep mtime fallback.
        }
      }
      entries.push({
        timestamp: name,
        hasManifest,
        hasSha256Sums,
        swiftUploaded,
        cinderSnapshotRecorded,
        createdAt,
      });
    } catch {
      // Ignore unreadable entries.
    }
  }
  return entries.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

@Injectable()
export class PlatformBackupService {
  constructor(private readonly db: PrismaService, private readonly accounts: CloudAccountContextsService) {}

  async run(
    workspaceId: string,
    action: 'status' | 'bind' | 'backup' | 'discover',
    actor: { id: string; isPlatformManager?: boolean },
    target?: BackupBucketDto,
  ): Promise<BackupState> {
    if (!actor.isPlatformManager) throw new ForbiddenException('仅平台管理员可以备份或导入平台数据。');
    if (action === 'bind' && (!target?.bucket || !target.regionId)) throw new BadRequestException('请填写备份桶名称和地域。');
    if (action !== 'bind' && (target?.bucket !== undefined || target?.regionId !== undefined)) throw new BadRequestException('请先绑定要使用的备份桶。');

    return runInSystemCloudWorkspaceScope(async () => {
      const space = await this.db.cloudWorkspace.findFirst({
        where: { id: workspaceId, provider: { in: ['alibaba_cloud', 'openstack'] }, archivedAt: null, isReadOnly: false },
        select: {
          provider: true,
          accountUid: true,
          activeCloudAccountContextId: true,
          cloudAccountContextRows: { where: { status: 'ready' }, orderBy: { id: 'asc' }, select: { id: true, regionId: true } },
        },
      });
      if (!space?.accountUid || !space.cloudAccountContextRows.length) {
        throw new BadRequestException('请先绑定并验证云账号。');
      }

      if (space.provider === 'openstack') {
        return this.runOpenStackBackup(workspaceId, space, action, target);
      }

      if (action === 'status') return this.call({ action, accountUid: space.accountUid });
      const row = space.cloudAccountContextRows.find((c) => c.id === space.activeCloudAccountContextId) ?? space.cloudAccountContextRows[0];
      const context = await this.accounts.getCredentials(row.id, { requireReady: true });
      if (context.accountUid !== space.accountUid || context.provider !== 'alibaba_cloud' || context.cloudWorkspaceId !== workspaceId) {
        throw new ForbiddenException();
      }
      return this.call({
        action,
        actorId: actor.id,
        accountUid: space.accountUid,
        ...(action === 'bind' && { bucket: target!.bucket, regionId: target!.regionId }),
        accessKeyId: context.accessKeyId,
        accessKeySecret: context.accessKeySecret,
      });
    });
  }

  private async runOpenStackBackup(
    workspaceId: string,
    space: {
      accountUid: string | null;
      activeCloudAccountContextId: string | null;
      cloudAccountContextRows: Array<{ id: string; regionId: string }>;
    },
    action: 'status' | 'bind' | 'backup' | 'discover',
    target?: BackupBucketDto,
  ): Promise<BackupState> {
    const row = space.cloudAccountContextRows.find((c) => c.id === space.activeCloudAccountContextId) ?? space.cloudAccountContextRows[0]!;
    const backupDir = resolveOpenStackBackupDir();
    const swiftContainer = process.env.OPENSTACK_BACKUP_SWIFT_CONTAINER?.trim() || 'cyber-range-backups';
    const targetMode = (process.env.OPENSTACK_BACKUP_TARGET?.trim() || 'auto').toLowerCase();

    let swiftAvailable = false;
    if (targetMode !== 'local') {
      try {
        const creds = await this.accounts.getCredentials(row.id, { requireReady: true });
        if (creds.provider === 'openstack' && creds.cloudWorkspaceId === workspaceId && creds.providerConfig) {
          swiftAvailable = await probeOpenStackObjectStorage(
            {
              ...(creds.providerConfig as OpenStackProviderConfig),
              accessKeyId: creds.accessKeyId,
              accessKeySecret: creds.accessKeySecret,
              regionId: creds.regionId,
            },
            creds.regionId,
          );
        }
      } catch {
        swiftAvailable = false;
      }
    }

    const storageMode: 'swift' | 'local' = swiftAvailable ? 'swift' : 'local';
    const location: BackupLocation = {
      bucket: storageMode === 'swift' ? swiftContainer : backupDir,
      regionId: row.regionId,
    };

    if (action === 'bind') {
      const container = (target?.bucket ?? '').trim();
      const regionId = (target?.regionId ?? row.regionId).trim();
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(container)) {
        throw new BadRequestException('OpenStack Swift 备份容器名称格式无效。');
      }
      return {
        state: 'idle',
        message: `已记录 OpenStack 备份目标容器 ${container}（${regionId}），实际执行时请同步更新 OPENSTACK_BACKUP_SWIFT_CONTAINER 环境变量。`,
        location: { bucket: container, regionId },
        updatedAt: new Date().toISOString(),
        storageMode,
        backupDir,
        swiftContainer: container,
        backups: scanLocalOpenStackBackups(backupDir),
      };
    }

    if (action === 'backup') {
      const scriptPath = process.env.OPENSTACK_BACKUP_SCRIPT_PATH?.trim() ||
        path.resolve(process.cwd(), 'deploy/current-system/scripts/openstack-backup.sh');
      if (!existsSync(scriptPath)) {
        throw new ServiceUnavailableException('未找到 OpenStack 备份脚本（openstack-backup.sh），请在宿主机部署目录执行定时备份。');
      }
      const dataDir = process.env.CYBER_RANGE_DATA_DIR?.trim() || path.dirname(backupDir);
      const args = [
        scriptPath,
        '--data-dir',
        dataDir,
        '--backup-dir',
        backupDir,
        '--target',
        storageMode,
        '--swift-container',
        swiftContainer,
      ];
      if (process.env.OPENSTACK_BACKUP_SKIP_DB === '1') {
        args.push('--skip-db');
      }
      try {
        await execFileAsync('bash', args, { timeout: 120_000, maxBuffer: 1024 * 1024 });
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 300) : '备份脚本执行失败';
        return {
          state: 'failed',
          message: `OpenStack 备份执行失败：${message}`,
          location,
          updatedAt: new Date().toISOString(),
          storageMode,
          backupDir,
          swiftContainer: storageMode === 'swift' ? swiftContainer : null,
          backups: scanLocalOpenStackBackups(backupDir),
        };
      }
      const updated = scanLocalOpenStackBackups(backupDir);
      return {
        state: 'saved',
        message:
          storageMode === 'swift'
            ? `OpenStack 备份已完成并同步至 Swift 容器 ${swiftContainer}（本地保留 ${updated.length} 份）。`
            : `OpenStack 本地备份已完成（目录 ${backupDir}，共 ${updated.length} 份）。`,
        location,
        updatedAt: updated[0]?.createdAt ?? new Date().toISOString(),
        storageMode,
        backupDir,
        swiftContainer: storageMode === 'swift' ? swiftContainer : null,
        backups: updated,
      };
    }

    const backups = scanLocalOpenStackBackups(backupDir);
    const latest = backups[0];
    return {
      state: latest ? (action === 'discover' ? 'existing' : 'saved') : 'empty',
      message: latest
        ? storageMode === 'swift'
          ? `检测到 ${backups.length} 份 OpenStack 备份（最新 ${latest.timestamp}，Swift 容器 ${swiftContainer} 可用）。`
          : `检测到 ${backups.length} 份 OpenStack 本地备份（最新 ${latest.timestamp}，目录 ${backupDir}）。`
        : storageMode === 'swift'
          ? `备份目录 ${backupDir} 暂无本地快照；Swift 容器 ${swiftContainer} 已就绪，可触发手动备份。`
          : `备份目录 ${backupDir} 暂无本地快照，可执行 openstack-backup.sh 或点击立即备份。`,
      location,
      updatedAt: latest?.createdAt,
      storageMode,
      backupDir,
      swiftContainer: storageMode === 'swift' ? swiftContainer : null,
      backups,
    };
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
