import { BadRequestException } from '@nestjs/common';

export function normalizeLearnerUsername(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128) throw new BadRequestException('请输入有效用户名。');
  const normalized = value.normalize('NFKC').trim().toLowerCase();
  if (!/^[\p{Script=Han}a-z0-9._@-]{1,64}$/u.test(normalized)) throw new BadRequestException('用户名须为 1～64 位中文、字母、数字或 . _ @ -。');
  return normalized;
}

export function learnerTechnicalUsername(userId: string) {
  return `learner-${userId}`;
}
