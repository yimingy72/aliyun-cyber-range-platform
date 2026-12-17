import { BadRequestException, StreamableFile } from '@nestjs/common';
import { extname } from 'node:path';
import { isUtf8 } from 'node:buffer';
import type { Readable } from 'node:stream';
import type { AttachmentSummary } from './theory-content-contract';

export const maxAttachmentSize = 10 * 1024 * 1024;
export const attachmentSelect = { id: true, name: true, size: true } as const;
export const allowedAttachmentExtensions = ['.txt', '.csv', '.pdf', '.png', '.jpg', '.jpeg'] as const;
export const allowedAttachmentMimeTypes: Record<(typeof allowedAttachmentExtensions)[number], readonly string[]> = {
  '.txt': ['text/plain', 'application/octet-stream'],
  '.csv': ['text/csv', 'text/plain', 'application/csv', 'application/vnd.ms-excel', 'application/octet-stream'],
  '.pdf': ['application/pdf', 'application/octet-stream'],
  '.png': ['image/png', 'application/octet-stream'],
  '.jpg': ['image/jpeg', 'image/pjpeg', 'application/octet-stream'],
  '.jpeg': ['image/jpeg', 'image/pjpeg', 'application/octet-stream'],
};
export type AttachmentUpload = { originalname: string; size: number; buffer: Buffer; mimetype?: string };

export function checkedAttachment(file: AttachmentUpload | undefined) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length !== file.size || file.size < 1 || file.size > maxAttachmentSize) {
    throw new BadRequestException('请提供不超过 10 MB 的附件。');
  }
  const name = Buffer.from(file.originalname, 'latin1');
  const decoded = isUtf8(name) ? name.toString('utf8') : file.originalname;
  if (!decoded.trim() || decoded.length > 180 || /[\\/\x00-\x1f\x7f]/u.test(decoded)) throw new BadRequestException('附件文件名无效。');
  const { buffer, size } = file;
  const extension = extname(decoded).toLowerCase();
  const valid = extension === '.pdf' ? buffer.subarray(0, 5).toString('ascii') === '%PDF-'
    : extension === '.png' ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : extension === '.jpg' || extension === '.jpeg' ? buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
    : (extension === '.txt' || extension === '.csv') && isUtf8(buffer) && !buffer.includes(0);
  if (!valid) throw new BadRequestException('请上传有效的 TXT、CSV、PDF、PNG 或 JPG 文件。');
  if (file.mimetype !== undefined && file.mimetype !== '') {
    const normalizedMime = file.mimetype.split(';')[0]?.trim().toLowerCase() ?? '';
    const allowedMimes = allowedAttachmentMimeTypes[extension as keyof typeof allowedAttachmentMimeTypes];
    if (!allowedMimes || !allowedMimes.includes(normalizedMime)) {
      throw new BadRequestException('附件内容类型与文件扩展名不匹配。');
    }
  }
  return { name: decoded, size, bytes: buffer };
}

export function attachmentFile(file: AttachmentSummary & ({ bytes: Uint8Array } | { stream: Readable })) {
  const options = {
    type: 'application/octet-stream',
    disposition: `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16)}`)}`,
    length: file.size,
  };
  return 'stream' in file ? new StreamableFile(file.stream, options) : new StreamableFile(Buffer.from(file.bytes), options);
}
