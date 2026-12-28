import { BadRequestException } from '@nestjs/common';
import { inflateRawSync } from 'node:zlib';

import { parseCsv, type ImportSourceLine } from './import-policy';

const MAX_ZIP_ENTRIES = 128;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const ALLOWED_WORKBOOK_ENTRIES = new Set([
  'xl/worksheets/sheet1.xml',
  'xl/sharedStrings.xml',
]);

export function parseTabular(filename: string, bytes: Buffer): { rows: ImportSourceLine[]; error?: string } {
  if (filename.toLowerCase().endsWith('.csv') || !bytes.subarray(0, 2).equals(Buffer.from('PK'))) {
    return parseCsv(bytes.toString('utf8'));
  }
  const files = unzipStored(bytes);
  const sheet = files.get('xl/worksheets/sheet1.xml');
  if (!sheet) return { rows: [], error: 'unreadable_workbook' };
  const shared = files.get('xl/sharedStrings.xml') ?? '';
  const strings = [...shared.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((match) => decodeXml(match[1]));
  const rows = [...sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((match) =>
    [...match[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)].map((cell) => {
      const inline = /<t[^>]*>([^<]*)<\/t>/.exec(cell[2]);
      if (inline) return decodeXml(inline[1]);
      const value = /<v>([^<]*)<\/v>/.exec(cell[2]);
      if (!value) return '';
      return /\bt="s"/.test(cell[1]) ? strings[Number(value[1])] ?? '' : decodeXml(value[1]);
    }));
  if (rows.length < 2) return { rows: [], error: 'header_required' };
  const csv = rows.map((row) => row.map(csvEscape).join(',')).join('\n');
  return parseCsv(csv);
}

export function zipStored(files: Record<string, string>) {
  const parts: Buffer[] = [];
  let offset = 0;
  const central: Buffer[] = [];
  for (const [name, contents] of Object.entries(files)) {
    const fileName = Buffer.from(name);
    const data = Buffer.from(contents);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(fileName.length, 26);
    local.writeUInt32LE(data.length, 18);
    parts.push(local, fileName, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(fileName.length, 28);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const centralDirectory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralDirectory, end]);
}

function unzipStored(bytes: Buffer) {
  const files = new Map<string, string>();
  let offset = 0;
  let entryCount = 0;
  let totalUncompressedBytes = 0;
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    entryCount += 1;
    if (entryCount > MAX_ZIP_ENTRIES) {
      throw new BadRequestException('xlsx_too_many_entries');
    }
    const method = bytes.readUInt16LE(offset + 8);
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const uncompressedSize = bytes.readUInt32LE(offset + 22);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const nameEnd = nameStart + nameLength;
    const dataStart = nameEnd + extraLength;
    if (
      nameEnd > bytes.length ||
      dataStart > bytes.length ||
      compressedSize < 0 ||
      compressedSize > bytes.length - dataStart
    ) {
      throw new BadRequestException('xlsx_corrupt_archive');
    }
    const name = bytes.subarray(nameStart, nameEnd).toString('utf8');
    if (ALLOWED_WORKBOOK_ENTRIES.has(name)) {
      if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
        throw new BadRequestException('xlsx_entry_too_large');
      }
      const data = bytes.subarray(dataStart, dataStart + compressedSize);
      let inflated: Buffer;
      if (method === 0) {
        if (data.length > MAX_ENTRY_UNCOMPRESSED_BYTES) {
          throw new BadRequestException('xlsx_entry_too_large');
        }
        inflated = data;
      } else if (method === 8) {
        const remainingBudget = MAX_TOTAL_UNCOMPRESSED_BYTES - totalUncompressedBytes;
        if (remainingBudget <= 0) {
          throw new BadRequestException('xlsx_total_size_too_large');
        }
        try {
          inflated = inflateRawSync(data, {
            maxOutputLength: Math.min(MAX_ENTRY_UNCOMPRESSED_BYTES, remainingBudget + 1),
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
            throw new BadRequestException('xlsx_entry_too_large');
          }
          throw new BadRequestException('xlsx_corrupt_archive');
        }
      } else {
        throw new BadRequestException('unsupported_zip');
      }
      totalUncompressedBytes += inflated.length;
      if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        throw new BadRequestException('xlsx_total_size_too_large');
      }
      files.set(name, inflated.toString('utf8'));
    }
    offset = dataStart + compressedSize;
  }
  return files;
}

function csvEscape(value: string) {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function decodeXml(value: string) {
  return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}
