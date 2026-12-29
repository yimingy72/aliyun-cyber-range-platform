import { createHash } from 'node:crypto';
import {
  openPackedEnvelope,
  sealPackedEnvelope,
} from '@aliyun-cyber-range/scenario-runtime/server-compiled';

const ENCRYPTED_PASSWORD_PREFIX = 'enc:v1:';

export function encryptPlatformImageDefaultPassword(value: string | null | undefined) {
  const normalized = value?.trim();

  if (!normalized) {
    return null;
  }

  return sealPackedEnvelope(readKey(), normalized, {
    prefix: ENCRYPTED_PASSWORD_PREFIX,
    tagPosition: 'after-iv',
  });
}

export function decryptPlatformImageDefaultPassword(value: string | null | undefined) {
  if (!value) {
    return null;
  }

  if (!value.startsWith(ENCRYPTED_PASSWORD_PREFIX)) {
    return value;
  }

  return openPackedEnvelope(readKey(), value, {
    prefix: ENCRYPTED_PASSWORD_PREFIX,
    tagPosition: 'after-iv',
  });
}

function readKey() {
  const configured = process.env.PLATFORM_IMAGE_SECRET_KEY?.trim();

  if (!configured) {
    throw new Error('PLATFORM_IMAGE_SECRET_KEY is required before saving an image default password.');
  }

  return createHash('sha256').update(configured).digest();
}
