import { inflateRawSync } from 'node:zlib';

import { parseCsv, type ImportSourceLine } from './import-policy';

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
  while (offset + 30 <= bytes.length && bytes.readUInt32LE(offset) === 0x04034b50) {
    const method = bytes.readUInt16LE(offset + 8);
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26);
    const extraLength = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = bytes.subarray(nameStart, nameStart + nameLength).toString('utf8');
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) files.set(name, data.toString('utf8'));
    else if (method === 8) files.set(name, inflateRawSync(data).toString('utf8'));
    else throw new Error('unsupported_zip');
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
