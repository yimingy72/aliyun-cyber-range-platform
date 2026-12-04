import { BadRequestException } from '@nestjs/common';

export function calendarTimeZone(value: unknown) {
  if (value === undefined) return 'Asia/Shanghai';
  if (typeof value === 'string' && value.length <= 100) {
    try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; } catch { /* invalid IANA zone */ }
  }
  throw new BadRequestException('时区无效。');
}
