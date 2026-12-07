import { BadGatewayException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

export type ObjectReference = { cloudWorkspaceId?: string; objectKey: string; size: number; sha256: string };
export type Storage =
  | { environment: string; root: string }
  | { environment: string; binding?: string; bucket: string; region: string; accessKeyId: string; secret: string; token: string | undefined };
export const objectSelect = { cloudWorkspaceId: true, objectKey: true, sha256: true } as const;

const namespacePattern = /^[a-z0-9][a-z0-9-]{0,30}$/;
const keyPattern = /^training\/[a-z0-9][a-z0-9-]{0,30}\/(?:question-attachments|teacher-wp)\/[a-f0-9]{32}\/(?:[0-9]{1,32}\.[a-z0-9-]{2,40}\.[a-z0-9-]{3,63}(?:\.\d{1,15})?\/)?[a-f0-9]{64}$/;

export function attachmentStorage(): Storage {
  const environment = process.env.TEACHING_ATTACHMENT_ENVIRONMENT;
  if (!environment || !namespacePattern.test(environment)) throw new ServiceUnavailableException('尚未配置教学附件存储。');
  if (process.env.TEACHING_ATTACHMENT_STORAGE === 'local-preview') {
    const root = process.env.TEACHING_ATTACHMENT_LOCAL_ROOT;
    if (root && isAbsolute(root) && environment === 'local-preview') return { environment, root };
  }
  if (process.env.TEACHING_ATTACHMENT_STORAGE === 'oss') {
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

export function attachmentObject(storage: Storage, workspaceId: string, actorId: string, name: string, bytes: Buffer,
  purpose: 'question-attachments' | 'teacher-wp' = 'question-attachments'): ObjectReference {
  const digest = sha256(bytes);
  const ownerAndFile = sha256(JSON.stringify([actorId, name, digest]));
  const binding = 'bucket' in storage && storage.binding ? `${storage.binding}/` : '';
  return { objectKey: `training/${storage.environment}/${purpose}/${sha256(workspaceId).slice(0, 32)}/${binding}${ownerAndFile}`,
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

export async function writeAttachmentObject(storage: Storage, reference: ObjectReference, bytes: Buffer) {
  try {
    if ('root' in storage) {
      const path = localPath(storage, reference);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.upload`;
      try {
        await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
        await link(temporary, path).catch(error => { if (error.code !== 'EEXIST') throw error; });
      } finally {
        await rm(temporary, { force: true });
      }
    } else {
      const response = await ossObject(storage, reference, 'PUT', bytes);
      if (!response.ok && response.status !== 409) throw unavailable();
      await response.body?.cancel();
    }
  } catch {
    await readAttachmentObject(reference, storage);
    return;
  }
  await readAttachmentObject(reference, storage);
}

async function restoredBytes(file: ObjectReference) {
  const root = process.env.PLATFORM_BACKUP_RUNTIME;
  if (!root || !keyPattern.test(file.objectKey)) return;
  try {
    const bytes = await readFile(join(root, 'attachments', sha256(file.objectKey)));
    if (bytes.length !== file.size || sha256(bytes) !== file.sha256) throw unavailable();
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unavailable();
  }
}

export async function readSavedAttachment(file: ObjectReference, resolve: (file: ObjectReference) => Storage | Promise<Storage>) {
  return await restoredBytes(file) ?? readAttachmentObject(file, await resolve(file));
}

export async function readAttachmentObject(reference: ObjectReference, storage = attachmentStorage()) {
  try {
    let bytes: Buffer;
    if ('root' in storage) {
      bytes = await readFile(localPath(storage, reference));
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
      const file = await stat(localPath(storage, reference));
      if (!file.isFile() || file.size !== reference.size) throw unavailable();
    } else {
      const response = await ossObject(storage, reference, 'HEAD');
      if (!response.ok || Number(response.headers.get('content-length')) !== reference.size
        || response.headers.get('x-oss-meta-sha256') !== reference.sha256) throw unavailable();
    }
  } catch {
    throw unavailable();
  }
}

function unavailable() {
  return new BadGatewayException('教学附件暂时无法读取，请稍后重试。');
}

function assertKey(storage: Storage, reference: ObjectReference) {
  if (!keyPattern.test(reference.objectKey) || !reference.objectKey.startsWith(`training/${storage.environment}/`)) throw unavailable();
}

function localPath(storage: Extract<Storage, { root: string }>, reference: ObjectReference) {
  assertKey(storage, reference);
  return join(storage.root, reference.objectKey);
}

function ossObject(storage: Extract<Storage, { bucket: string }>, reference: ObjectReference, method: 'PUT' | 'GET' | 'HEAD', bytes?: Buffer) {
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
