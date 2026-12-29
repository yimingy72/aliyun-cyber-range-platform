import { BadRequestException } from '@nestjs/common';
import {
  openDotEnvelope,
  parseHexAes256Key,
  sealDotEnvelope,
} from '@aliyun-cyber-range/scenario-runtime/server-compiled';

const PREFIX = 'cloud-credential:v1:';
export type CloudCredentialBinding = {
  provider: 'alibaba_cloud' | 'tencent_cloud' | 'openstack';
  accountUid: string;
  regionId: string;
  accessKeyId: string;
};

export function readCloudCredentialEncryptionKey(): Buffer {
  const key = parseHexAes256Key(process.env.CLOUD_CREDENTIALS_ENCRYPTION_KEY);
  if (!key) {
    throw new BadRequestException('云凭据加密密钥未配置或格式无效，请配置 CLOUD_CREDENTIALS_ENCRYPTION_KEY 后重试。');
  }
  return key;
}

function bindingBytes(binding: CloudCredentialBinding) {
  return Buffer.from(JSON.stringify([binding.provider, binding.accountUid, binding.regionId, binding.accessKeyId]));
}

export function encryptCloudCredential(secret: string, binding: CloudCredentialBinding, key: Buffer): string {
  return sealDotEnvelope(key, secret, { prefix: PREFIX, aad: bindingBytes(binding) });
}

export function decryptCloudCredential(value: string, binding: CloudCredentialBinding): string {
  const key = readCloudCredentialEncryptionKey();
  try {
    return openDotEnvelope(key, value, { prefix: PREFIX, aad: bindingBytes(binding) });
  } catch {
    throw new BadRequestException('云凭据无法解密，请检查加密密钥或重新保存该账号。');
  }
}
