import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt } from 'node:crypto';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';

const RANDOM_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const RANDOM_LOWER = 'abcdefghijkmnopqrstuvwxyz';
const RANDOM_DIGITS = '23456789';
const RANDOM_SYMBOLS = '!@#$%&*-_';

export function generateRandomPassword(length = 16) {
  const targetLength = Math.max(12, Math.min(64, Math.floor(length)));
  const groups = [RANDOM_UPPER, RANDOM_LOWER, RANDOM_DIGITS, RANDOM_SYMBOLS];
  const all = groups.join('');
  const chars = groups.map(group => group[randomInt(group.length)]);
  while (chars.length < targetLength) {
    chars.push(all[randomInt(all.length)]);
  }
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    [chars[index], chars[swapIndex]] = [chars[swapIndex], chars[index]];
  }
  return chars.join('');
}

function credentialKey() {
  const value = process.env.IDENTITY_CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (!value || !/^[a-fA-F0-9]{64}$/.test(value)) throw new ServiceUnavailableException('初始凭据服务未配置，请联系管理员。');
  return Buffer.from(value, 'hex');
}

export function identityPasswordInputIssue(value: string) {
  if (value.length > 0 && value.trim().length === 0) return '密码不能仅包含空白字符。';
  if (/[\x00-\x1F\x7F]/.test(value)) return '密码不能包含控制字符（如换行或制表符），请重新输入。';
  if (value.length > 256) return '密码不能超过 256 位，并须满足身份服务当前策略。';
  // Unicode mode treats a valid surrogate pair as one code point.
  if (/[\uD800-\uDFFF]/u.test(value)) return '密码包含无效的 Unicode 字符，请重新输入。';
  return null;
}

export function localPasswordPolicyIssue(value: string) {
  const inputIssue = identityPasswordInputIssue(value);
  if (inputIssue) return inputIssue;
  if (value.length < 8) return '密码至少需要 8 位。';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(pattern => pattern.test(value)).length;
  if (classes < 2) return '密码须包含字母、数字或特殊字符中的至少两类。';
  return null;
}

export function identityPassword(value?: string) {
  credentialKey();
  const issue = value === undefined ? null : identityPasswordInputIssue(value);
  if (issue) throw new BadRequestException(issue);
  return value || `Aa1!${randomBytes(24).toString('base64url')}`;
}

export function credentialExpiry(now = new Date()) {
  const configured = Number(process.env.IDENTITY_CREDENTIAL_TTL_SECONDS || 900);
  const seconds = Number.isInteger(configured) && configured >= 60 && configured <= 3600 ? configured : 900;
  return new Date(now.getTime() + seconds * 1000);
}

export function credentialFingerprint(operationId: string, payload: string) {
  return createHmac('sha256', credentialKey()).update(operationId).update('\0').update(payload).digest('hex');
}

export function encryptIdentityCredential(operationId: string, password: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', credentialKey(), iv);
  cipher.setAAD(Buffer.from(operationId));
  const ciphertext = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(value => value.toString('base64url')).join('.');
}

export function decryptIdentityCredential(operationId: string, encrypted: string) {
  try {
    const parts = encrypted.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
    const [iv, tag, ciphertext] = parts.map(value => Buffer.from(value, 'base64url'));
    if (iv.length !== 12 || tag.length !== 16 || !ciphertext.length) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', credentialKey(), iv);
    decipher.setAAD(Buffer.from(operationId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new ServiceUnavailableException('本次初始凭据不可读取，请重新发起密码重置。');
  }
}

// Completion replaces a still-live execution envelope with a new, bounded delivery envelope.
export function startCredentialDelivery(material: { encryptedCredential: string | null; credentialExpiresAt: Date | null; credentialMaterialExpiresAt?: Date | null; credentialReadyAt?: Date | null },
  aad: (expiresAt: Date) => string, now = new Date()) {
  if (material.credentialReadyAt) return {};
  const deadline = material.credentialMaterialExpiresAt ?? material.credentialExpiresAt;
  if (!material.encryptedCredential || !material.credentialExpiresAt || !deadline || deadline <= now || material.credentialExpiresAt <= now) return { encryptedCredential: null };
  const password = decryptIdentityCredential(aad(material.credentialExpiresAt), material.encryptedCredential);
  const expiresAt = credentialExpiry(now);
  return { credentialReadyAt: now, credentialExpiresAt: expiresAt, encryptedCredential: encryptIdentityCredential(aad(expiresAt), password) };
}
