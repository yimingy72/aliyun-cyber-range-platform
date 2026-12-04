import { BadRequestException, StreamableFile } from '@nestjs/common';
import { extname } from 'node:path';
import { isUtf8 } from 'node:buffer';
import type { AttachmentSummary } from './theory-content-contract';

export const maxAttachmentSize = 10 * 1024 * 1024;
export const attachmentSelect = { id: true, name: true, size: true } as const;
export type AttachmentUpload = { originalname: string; size: number; buffer: Buffer };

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
  return { name: decoded, size, bytes: buffer };
}

export function attachmentFile(file: AttachmentSummary & { bytes: Uint8Array }) {
  return new StreamableFile(Buffer.from(file.bytes), {
    type: 'application/octet-stream',
    disposition: `attachment; filename="attachment"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16)}`)}`,
    length: file.size,
  });
}
