import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const AES_256_KEY_BYTES = 32;
export const AES_256_GCM_IV_BYTES = 12;
export const AES_256_GCM_TAG_BYTES = 16;

const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const HEX_AES_256_KEY_PATTERN = /^[a-fA-F0-9]{64}$/;

export type Aes256GcmParts = {
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
};

export function parseHexAes256Key(raw: string | undefined): Buffer | null {
  const trimmed = raw?.trim();
  if (!trimmed || !HEX_AES_256_KEY_PATTERN.test(trimmed)) {
    return null;
  }
  return Buffer.from(trimmed, 'hex');
}

export function aes256GcmSeal(
  key: Buffer,
  plaintext: string | Buffer,
  aad?: string | Buffer,
): Aes256GcmParts {
  if (key.length !== AES_256_KEY_BYTES) {
    throw new Error('AES-256-GCM key must be 32 bytes');
  }
  const iv = randomBytes(AES_256_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad !== undefined) {
    cipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(aad, 'utf8'));
  }
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return {
    iv,
    tag: cipher.getAuthTag(),
    ciphertext,
  };
}

export function aes256GcmOpen(
  key: Buffer,
  parts: Aes256GcmParts,
  aad?: string | Buffer,
  options: { allowEmptyCiphertext?: boolean } = {},
): Buffer {
  if (key.length !== AES_256_KEY_BYTES) {
    throw new Error('AES-256-GCM key must be 32 bytes');
  }
  if (
    parts.iv.length !== AES_256_GCM_IV_BYTES ||
    parts.tag.length !== AES_256_GCM_TAG_BYTES ||
    (!options.allowEmptyCiphertext && parts.ciphertext.length === 0)
  ) {
    throw new Error('Invalid AES-256-GCM envelope lengths');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, parts.iv);
  if (aad !== undefined) {
    decipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(aad, 'utf8'));
  }
  decipher.setAuthTag(parts.tag);
  return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]);
}

export function sealDotEnvelope(
  key: Buffer,
  plaintext: string | Buffer,
  options: { prefix?: string; aad?: string | Buffer } = {},
): string {
  const { iv, tag, ciphertext } = aes256GcmSeal(key, plaintext, options.aad);
  const body = [iv, tag, ciphertext].map((part) => part.toString('base64url')).join('.');
  return `${options.prefix ?? ''}${body}`;
}

export function openDotEnvelope(
  key: Buffer,
  encoded: string,
  options: { prefix?: string; aad?: string | Buffer; allowEmptyCiphertext?: boolean } = {},
): string {
  const prefix = options.prefix ?? '';
  if (prefix && !encoded.startsWith(prefix)) {
    throw new Error('Missing envelope prefix');
  }
  const body = prefix ? encoded.slice(prefix.length) : encoded;
  const parts = body.split('.');
  if (parts.length !== 3 || parts.some((segment) => !BASE64URL_SEGMENT_PATTERN.test(segment))) {
    throw new Error('Invalid envelope format');
  }
  const [iv, tag, ciphertext] = parts.map((segment) => Buffer.from(segment, 'base64url'));
  return aes256GcmOpen(key, { iv: iv!, tag: tag!, ciphertext: ciphertext! }, options.aad, {
    allowEmptyCiphertext: options.allowEmptyCiphertext,
  }).toString('utf8');
}

export function sealPackedEnvelope(
  key: Buffer,
  plaintext: string | Buffer,
  options: { prefix?: string; tagPosition?: 'after-iv' | 'end'; aad?: string | Buffer } = {},
): string {
  const { iv, tag, ciphertext } = aes256GcmSeal(key, plaintext, options.aad);
  const packed =
    options.tagPosition === 'end'
      ? Buffer.concat([iv, ciphertext, tag])
      : Buffer.concat([iv, tag, ciphertext]);
  return `${options.prefix ?? ''}${packed.toString('base64url')}`;
}

export function openPackedEnvelope(
  key: Buffer,
  encoded: string,
  options: {
    prefix?: string;
    tagPosition?: 'after-iv' | 'end';
    aad?: string | Buffer;
    allowEmptyCiphertext?: boolean;
  } = {},
): string {
  const prefix = options.prefix ?? '';
  if (prefix && !encoded.startsWith(prefix)) {
    throw new Error('Missing envelope prefix');
  }
  const payload = Buffer.from(prefix ? encoded.slice(prefix.length) : encoded, 'base64url');
  const minBytes = AES_256_GCM_IV_BYTES + AES_256_GCM_TAG_BYTES;
  if (payload.length < minBytes) {
    throw new Error('Invalid packed envelope length');
  }
  const iv = payload.subarray(0, AES_256_GCM_IV_BYTES);
  const tag =
    options.tagPosition === 'end'
      ? payload.subarray(payload.length - AES_256_GCM_TAG_BYTES)
      : payload.subarray(AES_256_GCM_IV_BYTES, minBytes);
  const ciphertext =
    options.tagPosition === 'end'
      ? payload.subarray(AES_256_GCM_IV_BYTES, payload.length - AES_256_GCM_TAG_BYTES)
      : payload.subarray(minBytes);
  return aes256GcmOpen(key, { iv, tag, ciphertext }, options.aad, {
    allowEmptyCiphertext: options.allowEmptyCiphertext,
  }).toString('utf8');
}
