import { BadGatewayException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_LOCAL_ATTACHMENT_ROOT = '/var/lib/cyber-range/teaching-attachments';
export const DEFAULT_LOCAL_ATTACHMENT_ENVIRONMENT = 'production';
export const MIN_ATTACHMENT_TOKEN_SECRET_BYTES = 32;
export const MAX_ATTACHMENT_TOKEN_TTL_SECONDS = 3600;

export type AttachmentAccessAction = 'download' | 'upload';
export type ObjectReference = { cloudWorkspaceId?: string; objectKey: string; size: number; sha256: string };
export type LocalStorage = { environment: string; root: string; mode?: 'local' | 'local-preview' };
export type OssStorage = { environment: string; binding?: string; bucket: string; region: string; accessKeyId: string; secret: string; token: string | undefined };
export type Storage = LocalStorage | OssStorage;
export const objectSelect = { cloudWorkspaceId: true, objectKey: true, sha256: true } as const;

const namespacePattern = /^[a-z0-9][a-z0-9-]{0,30}$/;
const keyPattern = /^training\/[a-z0-9][a-z0-9-]{0,30}\/(?:question-attachments|teacher-wp)\/[a-f0-9]{32}\/(?:[0-9]{1,32}\.[a-z0-9-]{2,40}\.[a-z0-9-]{3,63}(?:\.\d{1,15})?\/)?[a-f0-9]{64}$/;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;

export function attachmentStorage(): Storage {
  const mode = process.env.TEACHING_ATTACHMENT_STORAGE;
  const rawEnvironment = process.env.TEACHING_ATTACHMENT_ENVIRONMENT;
  if (mode === 'local') {
    const environment = rawEnvironment === undefined || rawEnvironment === '' ? DEFAULT_LOCAL_ATTACHMENT_ENVIRONMENT : rawEnvironment;
    if (!namespacePattern.test(environment)) throw new ServiceUnavailableException('尚未配置教学附件存储。');
    const rawRoot = process.env.TEACHING_ATTACHMENT_LOCAL_ROOT;
    const root = rawRoot === undefined || rawRoot === '' ? DEFAULT_LOCAL_ATTACHMENT_ROOT : rawRoot;
    if (!isSafeAbsoluteRoot(root)) throw new ServiceUnavailableException('尚未配置教学附件存储。');
    return { mode: 'local', environment, root: resolve(root) };
  }
  const environment = rawEnvironment;
  if (!environment || !namespacePattern.test(environment)) throw new ServiceUnavailableException('尚未配置教学附件存储。');
  if (mode === 'local-preview') {
    const root = process.env.TEACHING_ATTACHMENT_LOCAL_ROOT;
    if (root && isSafeAbsoluteRoot(root) && environment === 'local-preview') return { mode: 'local-preview', environment, root: resolve(root) };
  }
  if (mode === 'oss') {
    const { TEACHING_ATTACHMENT_OSS_BUCKET: bucket, TEACHING_ATTACHMENT_OSS_REGION: region,
      TEACHING_ATTACHMENT_OSS_ACCESS_KEY_ID: accessKeyId, TEACHING_ATTACHMENT_OSS_ACCESS_KEY_SECRET: secret,
      TEACHING_ATTACHMENT_OSS_SESSION_TOKEN: token } = process.env;
    if (bucket && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) && region && /^[a-z]{2}-[a-z0-9-]+$/.test(region)
      && accessKeyId && /^[a-zA-Z0-9]+$/.test(accessKeyId) && secret) {
      return { environment, bucket, region, accessKeyId, secret, token };
    }
  }
  throw new ServiceUnavailableException('尚未配置教学附件存储。');
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function workspaceKeySegment(workspaceId: string) {
  return sha256(workspaceId).slice(0, 32);
}

function isSafeAbsoluteRoot(root: string) {
  return Boolean(root.trim()) && !root.includes('\0') && isAbsolute(root) && !root.split(/[\\/]/).includes('..');
}

export function attachmentObject(storage: Storage, workspaceId: string, actorId: string, name: string, bytes: Buffer,
  purpose: 'question-attachments' | 'teacher-wp' = 'question-attachments'): ObjectReference {
  const digest = sha256(bytes);
  const ownerAndFile = sha256(JSON.stringify([actorId, name, digest]));
  const binding = 'bucket' in storage && storage.binding ? `${storage.binding}/` : '';
  return { objectKey: `training/${storage.environment}/${purpose}/${workspaceKeySegment(workspaceId)}/${binding}${ownerAndFile}`,
    size: bytes.length, sha256: digest };
}

export type CheckAttachmentObjects = (files: readonly ObjectReference[]) => void;

class AttachmentVerificationNeeded extends Error {
  constructor(readonly files: readonly ObjectReference[]) { super('Attachment objects require verification'); }
}

// Only database work belongs in the callback. If it encounters files, its transaction rolls back
// before storage I/O. The commit pass rechecks authorization and the exact immutable object identities.
export async function withVerifiedAttachmentObjects<T>(transaction: (check: CheckAttachmentObjects) => Promise<T>,
  resolve: (file: ObjectReference) => Promise<Storage> | Storage = () => attachmentStorage()): Promise<T> {
  let files: readonly ObjectReference[];
  try {
    return await transaction(wanted => { if (wanted.length) throw new AttachmentVerificationNeeded(wanted); });
  } catch (error) {
    if (!(error instanceof AttachmentVerificationNeeded)) throw error;
    files = error.files;
  }
  const identity = (file: ObjectReference) => JSON.stringify([file.objectKey, file.sha256, file.size]);
  const proofs = new Map<string, PromiseSettledResult<void>>();

  const stores = new Map<string, Promise<Storage>>();
  function resolveOnce(file: ObjectReference) {
    const location = JSON.stringify([file.cloudWorkspaceId, file.objectKey.slice(0, file.objectKey.lastIndexOf('/'))]);
    const pending = stores.get(location) ?? Promise.resolve().then(() => resolve(file));
    stores.set(location, pending);
    return pending;
  }
  for (let i = 0; i < files.length; i += 12) {
    const batch = files.slice(i, i + 12);
    const results = await Promise.allSettled(batch.map(async file => {
      if (!await restoredBytes(file)) await requireAttachmentObject(file, await resolveOnce(file));
    }));
    batch.forEach((file, index) => proofs.set(identity(file), results[index]));
  }
  // A concurrent publication may already have committed. Only require proofs still used by this transaction.
  return transaction(wanted => {
    for (const file of wanted) {
      const result = proofs.get(identity(file));
      if (!result) throw new ConflictException('附件已变化，请刷新后重试。');
      if (result.status === 'rejected') throw result.reason;
    }
  });
}

export async function writeAttachmentStream(storage: Storage, reference: ObjectReference, source: Readable,
  options?: { maxBytes?: number }) {
  if (!Number.isInteger(reference.size) || reference.size < 1) throw unavailable();
  if (options?.maxBytes !== undefined && (!Number.isInteger(options.maxBytes) || options.maxBytes < 1 || reference.size > options.maxBytes)) {
    throw unavailable();
  }
  if ('root' in storage) {
    const { target } = await resolveSafeLocalPath(storage, reference, 'write').catch(() => { throw unavailable(); });
    const temporary = `${target}.${randomUUID()}.upload`;
    const hash = createHash('sha256');
    let written = 0;
    const limit = options?.maxBytes !== undefined ? Math.min(options.maxBytes, reference.size) : reference.size;
    const verifier = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        written += chunk.length;
        if (written > limit) {
          callback(unavailable());
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    let renamed = false;
    try {
      await pipeline(source, verifier, createWriteStream(temporary, { mode: 0o600, flags: 'wx' }));
      if (written !== reference.size || hash.digest('hex') !== reference.sha256) throw unavailable();
      await rename(temporary, target);
      renamed = true;
    } catch {
      throw unavailable();
    } finally {
      if (!renamed) await rm(temporary, { force: true });
    }
    await verifyLocalFile(storage, reference);
    return;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of source) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > reference.size || (options?.maxBytes !== undefined && total > options.maxBytes)) throw unavailable();
    chunks.push(buffer);
  }
  await writeAttachmentObject(storage, reference, Buffer.concat(chunks));
}

export async function writeAttachmentObject(storage: Storage, reference: ObjectReference, bytes: Buffer) {
  if (bytes.length !== reference.size || sha256(bytes) !== reference.sha256) throw unavailable();
  if ('root' in storage) {
    await writeAttachmentStream(storage, reference, Readable.from([bytes]));
    return;
  }
  try {
    const response = await ossObject(storage, reference, 'PUT', bytes);
    if (!response.ok && response.status !== 409) throw unavailable();
    await response.body?.cancel();
  } catch {
    await readAttachmentObject(reference, storage);
    return;
  }
  await readAttachmentObject(reference, storage);
}

async function restoredPath(file: ObjectReference) {
  const root = process.env.PLATFORM_BACKUP_RUNTIME;
  if (!root || !isSafeAbsoluteRoot(root) || !keyPattern.test(file.objectKey)) return;
  const target = join(resolve(root), 'attachments', sha256(file.objectKey));
  try {
    const fileStat = await lstat(target);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size !== file.size) throw unavailable();
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw unavailable();
  }
}

async function restoredBytes(file: ObjectReference) {
  const target = await restoredPath(file);
  if (!target) return;
  const bytes = await readFile(target);
  if (bytes.length !== file.size || sha256(bytes) !== file.sha256) throw unavailable();
  return bytes;
}

async function openRestoredStream(file: ObjectReference) {
  const target = await restoredPath(file);
  if (!target) return;
  await verifyStreamDigest(target, file);
  return { stream: createReadStream(target), size: file.size };
}

export async function readSavedAttachment(file: ObjectReference, resolveStorage: (file: ObjectReference) => Storage | Promise<Storage>) {
  return await restoredBytes(file) ?? readAttachmentObject(file, await resolveStorage(file));
}

export async function openSavedAttachmentStream(file: ObjectReference,
  resolveStorage: (file: ObjectReference) => Storage | Promise<Storage>): Promise<{ stream: Readable; size: number }> {
  return await openRestoredStream(file) ?? openAttachmentStream(file, await resolveStorage(file));
}

export async function openAttachmentStream(reference: ObjectReference, storage = attachmentStorage()): Promise<{ stream: Readable; size: number }> {
  if ('root' in storage) {
    const target = await verifyLocalFile(storage, reference);
    return { stream: createReadStream(target), size: reference.size };
  }
  const bytes = await readAttachmentObject(reference, storage);
  return { stream: Readable.from([bytes]), size: reference.size };
}

export async function readAttachmentObject(reference: ObjectReference, storage = attachmentStorage()) {
  try {
    let bytes: Buffer;
    if ('root' in storage) {
      const { target } = await resolveSafeLocalPath(storage, reference, 'read');
      const fileStat = await lstat(target);
      if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size !== reference.size) throw unavailable();
      bytes = await readFile(target);
    } else {
      const response = await ossObject(storage, reference, 'GET');
      if (!response.ok || Number(response.headers.get('content-length')) !== reference.size) {
        await response.body?.cancel();
        throw unavailable();
      }
      bytes = Buffer.from(await response.arrayBuffer());
    }
    if (bytes.length !== reference.size || sha256(bytes) !== reference.sha256) throw unavailable();
    return bytes;
  } catch {
    throw unavailable();
  }
}

export async function requireAttachmentObject(reference: ObjectReference, storage: Storage) {
  try {
    if ('root' in storage) {
      const { target } = await resolveSafeLocalPath(storage, reference, 'read');
      const file = await lstat(target);
      if (file.isSymbolicLink() || !file.isFile() || file.size !== reference.size) throw unavailable();
    } else {
      const response = await ossObject(storage, reference, 'HEAD');
      if (!response.ok || Number(response.headers.get('content-length')) !== reference.size
        || response.headers.get('x-oss-meta-sha256') !== reference.sha256) throw unavailable();
    }
  } catch {
    throw unavailable();
  }
}

export async function deleteAttachmentObject(storage: Storage, reference: ObjectReference): Promise<{ deleted: boolean }> {
  if ('root' in storage) {
    let resolved: { realRoot: string; workspaceRoot: string; target: string };
    try {
      resolved = await resolveSafeLocalPath(storage, reference, 'delete');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { deleted: false };
      throw unavailable();
    }
    try {
      const file = await lstat(resolved.target);
      if (file.isSymbolicLink() || !file.isFile()) throw unavailable();
      await rm(resolved.target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { deleted: false };
      throw unavailable();
    }
    // Preserve the workspace hash directory itself so concurrent uploads in the same workspace never race with rmdir.
    await pruneEmptyParentDirs(dirname(resolved.target), resolved.workspaceRoot);
    return { deleted: true };
  }
  const response = await ossObject(storage, reference, 'DELETE');
  await response.body?.cancel();
  if (response.status === 404) return { deleted: false };
  if (!response.ok) throw unavailable();
  return { deleted: true };
}

export type AttachmentAccessTokenClaims = {
  action: AttachmentAccessAction;
  cloudWorkspaceId: string;
  objectKey: string;
  sha256: string;
  actorId?: string;
  expiresAt: number;
};

export type AttachmentAccessTokenVerification =
  | { valid: true; expiresAt: number }
  | { valid: false; reason: 'malformed' | 'invalid_secret' | 'invalid_signature' | 'expired' | 'scope_mismatch' };

export function signAttachmentAccessToken(claims: AttachmentAccessTokenClaims, secret: string, nowMs = Date.now()): string {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < MIN_ATTACHMENT_TOKEN_SECRET_BYTES) {
    throw new ServiceUnavailableException('附件下载签名密钥长度不足。');
  }
  if ((claims.action !== 'download' && claims.action !== 'upload')
    || !claims.cloudWorkspaceId || !claims.objectKey || !claims.sha256
    || !Number.isFinite(claims.expiresAt) || claims.expiresAt <= nowMs
    || claims.expiresAt - nowMs > MAX_ATTACHMENT_TOKEN_TTL_SECONDS * 1000) {
    throw new ServiceUnavailableException('附件下载签名配置无效。');
  }
  const payload = Buffer.from(JSON.stringify({
    act: claims.action,
    w: claims.cloudWorkspaceId,
    k: claims.objectKey,
    h: claims.sha256,
    ...(claims.actorId ? { a: claims.actorId } : {}),
    e: Math.floor(claims.expiresAt),
  })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifyAttachmentAccessToken(
  token: string,
  expected: Omit<AttachmentAccessTokenClaims, 'expiresAt'>,
  secret: string,
  nowMs = Date.now(),
): AttachmentAccessTokenVerification {
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < MIN_ATTACHMENT_TOKEN_SECRET_BYTES) {
    return { valid: false, reason: 'invalid_secret' };
  }
  if (typeof token !== 'string') return { valid: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { valid: false, reason: 'malformed' };
  const [payload, signature] = parts;
  if (!base64UrlPattern.test(payload) || !base64UrlPattern.test(signature) || signature.length !== 43) {
    return { valid: false, reason: 'malformed' };
  }
  const expectedSig = createHmac('sha256', secret).update(payload).digest();
  const actualSig = Buffer.from(signature, 'base64url');
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return { valid: false, reason: 'invalid_signature' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed' };
  }
  if (!parsed || typeof parsed !== 'object') return { valid: false, reason: 'malformed' };
  const record = parsed as Record<string, unknown>;
  if ((record.act !== 'download' && record.act !== 'upload')
    || typeof record.w !== 'string' || typeof record.k !== 'string'
    || typeof record.h !== 'string' || typeof record.e !== 'number') {
    return { valid: false, reason: 'malformed' };
  }
  if (record.e <= nowMs || record.e - nowMs > MAX_ATTACHMENT_TOKEN_TTL_SECONDS * 1000) {
    return { valid: false, reason: 'expired' };
  }
  if (record.act !== expected.action || record.w !== expected.cloudWorkspaceId
    || record.k !== expected.objectKey || record.h !== expected.sha256) {
    return { valid: false, reason: 'scope_mismatch' };
  }
  if ((expected.actorId !== undefined || record.a !== undefined) && record.a !== expected.actorId) {
    return { valid: false, reason: 'scope_mismatch' };
  }
  return { valid: true, expiresAt: record.e };
}

function unavailable() {
  return new BadGatewayException('教学附件暂时无法读取，请稍后重试。');
}

function assertKey(storage: Storage, reference: ObjectReference) {
  const key = reference.objectKey;
  if (!key || key.includes('\0') || key.includes('\\') || key.includes('..') || !keyPattern.test(key)
    || !key.startsWith(`training/${storage.environment}/`)) {
    throw unavailable();
  }
  const parts = key.split('/');
  if ('root' in storage && parts.length !== 5) throw unavailable();
  if (reference.cloudWorkspaceId && parts[3] !== workspaceKeySegment(reference.cloudWorkspaceId)) {
    throw unavailable();
  }
}

async function resolveSafeLocalPath(storage: LocalStorage, reference: ObjectReference, mode: 'read' | 'write' | 'delete') {
  assertKey(storage, reference);
  if (!isSafeAbsoluteRoot(storage.root)) throw unavailable();
  if (mode === 'write') await mkdir(storage.root, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(storage.root);
  const rootStat = await stat(realRoot);
  if (!rootStat.isDirectory()) throw unavailable();
  const candidate = resolve(realRoot, reference.objectKey);
  const rel = relative(realRoot, candidate);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw unavailable();
  const segments = reference.objectKey.split('/');
  let cursor = realRoot;
  for (let index = 0; index < segments.length - 1; index += 1) {
    cursor = join(cursor, segments[index]);
    let entryStat;
    try {
      entryStat = await lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (mode === 'write') {
          await mkdir(cursor, { mode: 0o700 }).catch(mkdirError => {
            if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
          });
          entryStat = await lstat(cursor);
        } else if (mode === 'delete') {
          throw error;
        } else {
          throw unavailable();
        }
      } else {
        throw error;
      }
    }
    if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) throw unavailable();
  }
  const realParent = await realpath(cursor);
  if (realParent !== cursor || !realParent.startsWith(`${realRoot}${sep}`)) throw unavailable();
  const target = join(cursor, segments[segments.length - 1]);
  try {
    const targetStat = await lstat(target);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) throw unavailable();
    if (mode === 'read') {
      const realTarget = await realpath(target);
      if (!realTarget.startsWith(`${realRoot}${sep}`)) throw unavailable();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (mode === 'read') throw unavailable();
  }
  return { realRoot, workspaceRoot: join(realRoot, segments[0], segments[1], segments[2], segments[3]), target };
}

async function verifyStreamDigest(target: string, reference: ObjectReference) {
  const hash = createHash('sha256');
  let total = 0;
  for await (const chunk of createReadStream(target)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > reference.size) throw unavailable();
    hash.update(buffer);
  }
  if (total !== reference.size || hash.digest('hex') !== reference.sha256) throw unavailable();
}

async function verifyLocalFile(storage: LocalStorage, reference: ObjectReference) {
  try {
    const { target } = await resolveSafeLocalPath(storage, reference, 'read');
    const fileStat = await lstat(target);
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size !== reference.size) throw unavailable();
    await verifyStreamDigest(target, reference);
    return target;
  } catch {
    throw unavailable();
  }
}

async function pruneEmptyParentDirs(startDir: string, stopRoot: string) {
  let current = startDir;
  while (current !== stopRoot && current.startsWith(`${stopRoot}${sep}`)) {
    try {
      const entryStat = await lstat(current);
      if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) break;
      await rmdir(current);
    } catch {
      break;
    }
    current = dirname(current);
  }
}

function ossObject(storage: OssStorage, reference: ObjectReference, method: 'PUT' | 'GET' | 'HEAD' | 'DELETE', bytes?: Buffer) {
  assertKey(storage, reference);
  const timestamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${storage.region}/oss/aliyun_v4_request`;
  const headers: Record<string, string> = { 'x-oss-content-sha256': 'UNSIGNED-PAYLOAD', 'x-oss-date': timestamp };
  if (storage.token) headers['x-oss-security-token'] = storage.token;
  if (bytes) {
    headers['content-type'] = 'application/octet-stream';
    headers['content-md5'] = createHash('md5').update(bytes).digest('base64');
    headers['x-oss-object-acl'] = 'private';
    headers['x-oss-forbid-overwrite'] = 'true';
    headers['x-oss-meta-sha256'] = reference.sha256;
  }
  const canonicalHeaders = Object.keys(headers).sort().map(name => `${name}:${headers[name].trim()}\n`).join('');
  const canonical = [method, `/${storage.bucket}/${reference.objectKey}`, '', canonicalHeaders, '', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['OSS4-HMAC-SHA256', timestamp, scope, sha256(canonical)].join('\n');
  const signingKey = [date, storage.region, 'oss', 'aliyun_v4_request'].reduce<Buffer>(
    (key, part) => createHmac('sha256', key).update(part).digest(), Buffer.from(`aliyun_v4${storage.secret}`));
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  headers.Authorization = `OSS4-HMAC-SHA256 Credential=${storage.accessKeyId}/${scope},Signature=${signature}`;
  return fetch(`https://${storage.bucket}.oss-${storage.region}.aliyuncs.com/${reference.objectKey}`,
    { method, headers, ...(bytes ? { body: new Uint8Array(bytes) } : {}), signal: AbortSignal.timeout(8_000), redirect: 'error' });
}
