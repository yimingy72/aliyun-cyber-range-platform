import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { sha256Hex, workspaceKeySegment } from './deterministic-id';
import type { AttachmentSyncManifestEntry } from './types';

const OBJECT_KEY_PATTERN =
  /^training\/([a-z0-9][a-z0-9-]{0,30})\/(question-attachments|teacher-wp)\/([a-f0-9]{32})\/(?:[0-9]{1,32}\.[a-z0-9-]{2,40}\.[a-z0-9-]{3,63}(?:\.\d{1,15})?\/)?([a-f0-9]{64})$/;

/**
 * Rewrites a source workspace attachment objectKey into the target workspace's
 * namespace (5-segment format compatible with both local OpenStack attachment
 * storage and workspace-scoped storage).
 */
export function rewriteAttachmentObjectKey(
  sourceObjectKey: string,
  targetWorkspaceId: string,
  purposeFallback: 'question-attachments' | 'teacher-wp',
  sha256Fallback: string,
): string {
  const targetSegment = workspaceKeySegment(targetWorkspaceId);
  const match = OBJECT_KEY_PATTERN.exec(sourceObjectKey);
  if (match) {
    const [, environment, purpose, , ownerFileHash] = match;
    return `training/${environment}/${purpose}/${targetSegment}/${ownerFileHash}`;
  }
  const safeHash = /^[a-f0-9]{64}$/.test(sha256Fallback) ? sha256Fallback : sha256Hex(sourceObjectKey);
  return `training/production/${purposeFallback}/${targetSegment}/${safeHash}`;
}

function isSafeAbsoluteRoot(root: string): boolean {
  return Boolean(root.trim()) && !root.includes('\0') && isAbsolute(root) && !root.split(/[\\/]/).includes('..');
}

async function assertNoSymlinkAncestors(
  realRoot: string,
  objectKey: string,
  mode: 'read' | 'write',
): Promise<string> {
  const segments = objectKey.split('/');
  let cursor = realRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = join(cursor, segments[i]!);
    let entryStat;
    try {
      entryStat = await lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (mode === 'write') {
          await mkdir(cursor, { mode: 0o700 }).catch((mkdirError) => {
            if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
          });
          entryStat = await lstat(cursor);
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }
    if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
      throw new Error(`Attachment parent path is a symlink or non-directory: ${cursor}`);
    }
  }
  const realParent = await realpath(cursor);
  if (realParent !== cursor || !realParent.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Attachment parent realpath escaped root: ${objectKey}`);
  }
  return join(realParent, segments[segments.length - 1]!);
}

async function resolveSafePathUnderRoot(
  rootDir: string,
  objectKey: string,
  mode: 'read' | 'write',
): Promise<{ realRoot: string; target: string }> {
  if (!isSafeAbsoluteRoot(rootDir)) {
    throw new Error(`Unsafe local attachment root: ${rootDir}`);
  }
  if (
    !objectKey ||
    objectKey.includes('\0') ||
    objectKey.includes('\\') ||
    objectKey.includes('..') ||
    !OBJECT_KEY_PATTERN.test(objectKey)
  ) {
    throw new Error(`Unsafe or invalid attachment objectKey: ${objectKey}`);
  }
  const realRoot = await realpath(rootDir);
  const rootStat = await stat(realRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Local attachment root is not a directory: ${rootDir}`);
  }
  const candidate = resolve(realRoot, objectKey);
  const rel = relative(realRoot, candidate);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !candidate.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Attachment path escapes root boundary: ${objectKey}`);
  }
  const target = await assertNoSymlinkAncestors(realRoot, objectKey, mode);
  return { realRoot, target };
}

export async function syncLocalAttachmentBlob(params: {
  kind: 'question-attachment' | 'teacher-wp';
  sourceId: string;
  targetId: string;
  name: string;
  size: number;
  sha256: string;
  sourceObjectKey: string;
  targetObjectKey: string;
  localAttachmentRoot?: string;
  copyLocalAttachments: boolean;
  dryRun: boolean;
}): Promise<AttachmentSyncManifestEntry> {
  const base: Omit<AttachmentSyncManifestEntry, 'status' | 'detail'> = {
    kind: params.kind,
    sourceId: params.sourceId,
    targetId: params.targetId,
    name: params.name,
    size: params.size,
    sha256: params.sha256,
    sourceObjectKey: params.sourceObjectKey,
    targetObjectKey: params.targetObjectKey,
  };

  if (!params.localAttachmentRoot || !params.copyLocalAttachments) {
    return {
      ...base,
      status: params.dryRun ? 'dry_run_planned' : 'pending_external_sync',
      detail: '未启用本地附件自动复制，请按清单将源对象同步至目标工作空间存储路径。',
    };
  }

  if (params.dryRun) {
    return {
      ...base,
      status: 'dry_run_planned',
      detail: `dry-run 计划复制本地附件：${params.sourceObjectKey} -> ${params.targetObjectKey}`,
    };
  }

  let sourceResolved: { realRoot: string; target: string };
  let targetResolved: { realRoot: string; target: string };
  try {
    sourceResolved = await resolveSafePathUnderRoot(params.localAttachmentRoot, params.sourceObjectKey, 'read');
    targetResolved = await resolveSafePathUnderRoot(params.localAttachmentRoot, params.targetObjectKey, 'write');
  } catch (error) {
    return {
      ...base,
      status: 'missing_source_file',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const sourcePath = sourceResolved.target;
  const targetPath = targetResolved.target;

  // Idempotent check: if destination already exists with verified size + sha256, reuse it.
  try {
    const existingStat = await lstat(targetPath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error(`Destination attachment path is a symlink or non-file: ${params.targetObjectKey}`);
    }
    const realDest = await realpath(targetPath);
    if (!realDest.startsWith(`${targetResolved.realRoot}${sep}`)) {
      throw new Error(`Destination attachment realpath escaped root: ${params.targetObjectKey}`);
    }
    if (existingStat.size === params.size) {
      const existingBytes = await readFile(realDest);
      if (sha256Hex(existingBytes) === params.sha256) {
        return { ...base, status: 'already_present' };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  // Read and verify source blob (ensuring source itself is not a symlink and realpath stays inside root)
  let bytes: Buffer;
  try {
    const srcStat = await lstat(sourcePath);
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      return { ...base, status: 'missing_source_file', detail: '源附件路径不是普通文件或为符号链接。' };
    }
    const realSrc = await realpath(sourcePath);
    if (!realSrc.startsWith(`${sourceResolved.realRoot}${sep}`)) {
      return { ...base, status: 'missing_source_file', detail: '源附件真实路径越界，已拒绝读取。' };
    }
    bytes = await readFile(realSrc);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...base, status: 'missing_source_file', detail: `未在本地存储根目录找到源文件：${params.sourceObjectKey}` };
    }
    throw error;
  }

  if (bytes.length !== params.size || sha256Hex(bytes) !== params.sha256) {
    throw new Error(
      `Attachment integrity mismatch for ${params.sourceObjectKey}: expected size=${params.size} sha256=${params.sha256}`,
    );
  }

  const realTargetParent = await realpath(dirname(targetPath));
  if (!realTargetParent.startsWith(`${targetResolved.realRoot}${sep}`)) {
    throw new Error(`Destination parent realpath escaped root: ${params.targetObjectKey}`);
  }
  const tempPath = `${targetPath}.${randomUUID()}.migrate`;
  let renamed = false;
  try {
    await writeFile(tempPath, bytes, { mode: 0o600, flag: 'wx' });
    await rename(tempPath, targetPath);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  return { ...base, status: 'copied' };
}
