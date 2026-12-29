import { ConflictException } from '@nestjs/common';
import {
  openDotEnvelope,
  sealDotEnvelope,
} from '@aliyun-cyber-range/scenario-runtime/server-compiled';
import type { PackedImageArtifactRecord } from './admin-record.types';
import { readCloudCredentialEncryptionKey } from './cloud-credential-encryption';

const PREFIX = 'packed-asset:v1:';
type Identity = Pick<PackedImageArtifactRecord, 'id' | 'cloudProvider' | 'cloudWorkspaceId' | 'cloudAccountContextId' | 'cloudAccountUid' | 'regionId'
  | 'ownerUserId' | 'sourceRangeInstanceId' | 'sourceHostKey' | 'sourceInstanceId' | 'sourceDiskIds'>;
export type PackedImageAssetConfig = { displayName: string; defaultHostName: string | null; defaultPassword: string | null; description: string | null };

function binding(identity: Identity) {
  return Buffer.from(JSON.stringify([identity.id, identity.cloudProvider ?? 'alibaba_cloud', identity.cloudWorkspaceId ?? 'legacy-unbound',
    identity.cloudAccountContextId, identity.cloudAccountUid, identity.regionId, identity.ownerUserId, identity.sourceRangeInstanceId,
    identity.sourceHostKey, identity.sourceInstanceId, [...identity.sourceDiskIds].sort()]));
}

export function encryptPackedImageAssetConfig(identity: Identity, config: PackedImageAssetConfig): string {
  return sealDotEnvelope(readCloudCredentialEncryptionKey(), JSON.stringify(config), {
    prefix: PREFIX,
    aad: binding(identity),
  });
}

export function readPackedImageAssetConfig(identity: Identity, ciphertext: string | null | undefined): PackedImageAssetConfig | null {
  if (ciphertext == null) return null;
  try {
    const config: unknown = JSON.parse(
      openDotEnvelope(readCloudCredentialEncryptionKey(), ciphertext, {
        prefix: PREFIX,
        aad: binding(identity),
      }),
    );
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid configuration');
    const value = config as PackedImageAssetConfig;
    if (typeof value.displayName !== 'string' || !value.displayName.trim()
      || ['defaultHostName', 'defaultPassword', 'description'].some(key => value[key as keyof PackedImageAssetConfig] !== null && typeof value[key as keyof PackedImageAssetConfig] !== 'string')
      || value.defaultPassword !== null && !value.defaultPassword.startsWith('enc:v1:')) throw new Error('Invalid configuration fields');
    return value;
  } catch {
    throw new ConflictException('打包资产配置无法验证或解密，请检查原加密密钥；恢复材料已保留。');
  }
}
