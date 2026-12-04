import { BadRequestException } from '@nestjs/common';
import { posix } from 'node:path';
import { TextDecoder } from 'node:util';
import { parse } from 'csv-parse/sync';
import { SaxesParser } from 'saxes';
import { fromBuffer, type Entry } from 'yauzl';

const FILE_LIMIT = 1024 * 1024;
const ENTRY_LIMIT = 8 * 1024 * 1024;
const TOTAL_LIMIT = 16 * 1024 * 1024;
const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
type XmlNode = { name: string; uri: string; attrs: Record<string, string>; text: string; children: XmlNode[] };
export type LearnerImportRow = { lineNumber: number; username: string; password: string };
export function importError(code: string, message: string): never { throw new BadRequestException({ code, message }); }

export async function parseLearnerImport(input: unknown): Promise<LearnerImportRow[]> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) importError('FILE_INVALID', '请选择有效导入文件。');
  const body = input as Record<string, unknown>;
  if (Object.keys(body).some(key => !['filename', 'contentBase64'].includes(key)) || typeof body.filename !== 'string'
    || body.filename.length > 255 || typeof body.contentBase64 !== 'string') importError('FILE_INVALID', '上传只接受文件名和文件内容。');
  if (body.contentBase64.length > Math.ceil(FILE_LIMIT / 3) * 4) importError('FILE_TOO_LARGE', '文件不能超过 1 MiB。');
  if (!body.contentBase64 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.contentBase64)) importError('FILE_INVALID', '文件编码无效。');
  const content = Buffer.from(body.contentBase64, 'base64');
  if (content.length > FILE_LIMIT) importError('FILE_TOO_LARGE', '文件不能超过 1 MiB。');
  if (/\.csv$/i.test(body.filename)) return parseCsv(content);
  if (/\.xlsx$/i.test(body.filename)) return parseWorkbook(await unzip(content));
  return importError('FILE_TYPE', '请上传 .xlsx 或 UTF-8 CSV 文件。');
}

function utf8(content: Buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(content); }
  catch { return importError('FILE_ENCODING', '文件须使用 UTF-8 编码。'); }
}
function rowsFromCells(records: { lineNumber: number; cells: string[] }[]) {
  const header = records.find(row => row.lineNumber === 1)?.cells;
  if (!header || header[0] !== '用户名' || header[1] !== '初始密码' || header.slice(2).some(Boolean)) importError('TEMPLATE_COLUMNS', '首行须且仅包含“用户名”和“初始密码”两列。');
  const rows: LearnerImportRow[] = [];
  for (const row of records) {
    if (row.lineNumber === 1 || row.cells.every(value => value === '')) continue;
    if (row.cells.slice(2).some(value => value !== '')) importError('TEMPLATE_COLUMNS', `第 ${row.lineNumber} 行包含未知列，请使用当前两列模板。`);
    rows.push({ lineNumber: row.lineNumber, username: row.cells[0] ?? '', password: row.cells[1] ?? '' });
    if (rows.length > 500) importError('ROW_LIMIT', '每次最多预检 500 条非空学员数据。');
  }
  return rows;
}
function parseCsv(content: Buffer) {
  let records: { record: string[]; raw: string }[];
  try {
    const parsed: unknown = parse(utf8(content), { bom: true, raw: true, relax_column_count: true, max_record_size: 65536 });
    if (!Array.isArray(parsed) || !parsed.every((row: unknown) => {
      if (!row || typeof row !== 'object') return false;
      const item = row as Record<string, unknown>;
      return typeof item.raw === 'string' && Array.isArray(item.record) && item.record.every(value => typeof value === 'string');
    })) importError('CSV_INVALID', 'CSV 解析结果无效。');
    records = parsed as { record: string[]; raw: string }[];
  }
  catch (error) {
    if (error instanceof BadRequestException) throw error;
    return importError('CSV_INVALID', 'CSV 格式无效，请检查引号和换行。');
  }
  let lineNumber = 1;
  return rowsFromCells(records.map(({ record, raw }) => {
    const row = { lineNumber, cells: record };
    lineNumber += (raw.match(/\r\n|\r|\n/g) ?? []).length;
    return row;
  }));
}

async function unzip(content: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    fromBuffer(content, { lazyEntries: true, autoClose: true, validateEntrySizes: true, strictFileNames: true }, (error, zip) => {
      if (error || !zip) { reject(new BadRequestException({ code: 'XLSX_INVALID', message: 'XLSX 压缩文件无效。' })); return; }
      const files = new Map<string, Buffer>();
      const names = new Set<string>();
      let total = 0;
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        zip.close();
        reject(new BadRequestException({ code: 'XLSX_UNSAFE', message: 'XLSX 文件损坏或包含超限、不安全内容。' }));
      };
      zip.on('error', fail);
      zip.on('end', () => { if (!settled) { settled = true; resolve(files); } });
      zip.on('entry', (entry: Entry) => {
        const path = entry.fileName;
        if (names.size >= 128 || names.has(path) || path.includes('\\') || path.startsWith('/') || path.split('/').includes('..')
          || posix.normalize(path) !== path || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)
          || entry.uncompressedSize > ENTRY_LIMIT || total + entry.uncompressedSize > TOTAL_LIMIT) { fail(); return; }
        names.add(path);
        if (path.endsWith('/')) { zip.readEntry(); return; }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) { fail(); return; }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on('error', fail);
          stream.on('data', (chunk: Buffer) => {
            size += chunk.length;
            total += chunk.length;
            if (size > ENTRY_LIMIT || total > TOTAL_LIMIT) { stream.destroy(); fail(); return; }
            chunks.push(chunk);
          });
          stream.on('end', () => {
            if (settled) return;
            if (size !== entry.uncompressedSize) { fail(); return; }
            files.set(path, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

function xml(content: Buffer, budget: { nodes: number }): XmlNode {
  const parser = new SaxesParser({ xmlns: true });
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  parser.on('doctype', () => importError('XLSX_UNSAFE', '文件不能包含 DTD 或外部实体。'));
  parser.on('opentag', tag => {
    if (++budget.nodes > 100000 || stack.length > 32) importError('XLSX_LIMIT', '工作簿 XML 内容超出限制。');
    const node: XmlNode = { name: tag.local, uri: tag.uri, attrs: {}, text: '', children: [] };
    for (const attr of Object.values(tag.attributes)) {
      node.attrs[attr.name] = attr.value;
      node.attrs[`{${attr.uri}}${attr.local}`] = attr.value;
    }
    if (tag.local === 'f' && tag.uri === SHEET_NS) importError('XLSX_FORMULA', '导入文件不能包含公式。');
    if (tag.local === 'Relationship' && node.attrs.TargetMode?.toLowerCase() === 'external') importError('XLSX_EXTERNAL', '导入文件不能包含外部链接。');
    if (stack.length) stack[stack.length - 1].children.push(node); else root = node;
    stack.push(node);
  });
  parser.on('text', text => { if (stack.length) stack[stack.length - 1].text += text; });
  parser.on('cdata', text => { if (stack.length) stack[stack.length - 1].text += text; });
  parser.on('closetag', () => { stack.pop(); });
  try { parser.write(utf8(content)).close(); }
  catch (error) {
    if (error instanceof BadRequestException) throw error;
    return importError('XLSX_INVALID', '工作簿 XML 格式无效。');
  }
  if (!root) return importError('XLSX_INVALID', '工作簿缺少 XML 内容。');
  return root;
}
function children(node: XmlNode | undefined, name: string) { return node?.children.filter(child => child.name === name) ?? []; }
function decodeXstring(value: string) {
  // Replace once so an escaped underscore keeps the following escape literal.
  return value.replace(/_x([0-9A-Fa-f]{4})_/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}
function textValue(node: XmlNode): string {
  if (node.name === 't') return decodeXstring(node.text);
  return node.children.filter(child => child.name !== 'rPh').map(textValue).join('');
}
function parseWorkbook(files: Map<string, Buffer>) {
  const documents = new Map<string, XmlNode>();
  const budget = { nodes: 0 };
  for (const [path, bytes] of files) {
    if (/vba|externalLinks|activeX|embeddings/i.test(path)) importError('XLSX_UNSAFE', '导入文件不能包含宏、外链或嵌入对象。');
    if (/\.xml$|\.rels$/i.test(path)) documents.set(path, xml(bytes, budget));
  }
  const contentTypes = documents.get('[Content_Types].xml');
  if (!contentTypes || contentTypes.children.some(node => /macroEnabled|vbaProject|externalLink|oleObject|activeX/i.test(node.attrs.ContentType ?? ''))) importError('XLSX_UNSAFE', '工作簿类型无效或包含宏、外链。');
  const workbook = documents.get('xl/workbook.xml');
  if (!workbook || workbook.name !== 'workbook' || workbook.uri !== SHEET_NS) importError('XLSX_INVALID', '缺少有效工作簿。');
  const sheets = children(children(workbook, 'sheets')[0], 'sheet').filter(node => node.attrs.name === '学员导入');
  if (sheets.length !== 1) importError('XLSX_SHEET', '工作簿须包含唯一“学员导入”工作表。');
  const relations = documents.get('xl/_rels/workbook.xml.rels');
  const relation = children(relations, 'Relationship').find(node => node.attrs.Id === sheets[0].attrs['{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id']);
  if (!relation || !relation.attrs.Type?.endsWith('/worksheet')) importError('XLSX_INVALID', '学员工作表关联无效。');
  const target = relation.attrs.Target;
  if (!target || target.includes('\\') || target.includes('://')) importError('XLSX_UNSAFE', '工作表路径无效。');
  const sheetPath = target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join('xl', target));
  if (!sheetPath.startsWith('xl/')) importError('XLSX_UNSAFE', '工作表路径越界。');
  const sheet = documents.get(sheetPath);
  if (!sheet || sheet.name !== 'worksheet' || sheet.uri !== SHEET_NS) importError('XLSX_INVALID', '学员工作表内容无效。');
  const shared = children(documents.get('xl/sharedStrings.xml'), 'si').map(textValue);
  const seenRows = new Set<number>();
  const records = children(children(sheet, 'sheetData')[0], 'row').map(row => {
    const lineNumber = Number(row.attrs.r);
    if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > 1048576 || seenRows.has(lineNumber)) importError('XLSX_COORDINATE', '工作表行坐标无效或重复。');
    seenRows.add(lineNumber);
    const cells: string[] = [];
    const seenCells = new Set<number>();
    for (const cell of children(row, 'c')) {
      const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(cell.attrs.r ?? '');
      if (!match || Number(match[2]) !== lineNumber) importError('XLSX_COORDINATE', '单元格坐标无效。');
      const column = [...match[1]].reduce((value, char) => value * 26 + char.charCodeAt(0) - 64, 0) - 1;
      if (column >= 16384 || seenCells.has(column)) importError('XLSX_COORDINATE', '单元格坐标越界或重复。');
      seenCells.add(column);
      const value = children(cell, 'v')[0]?.text ?? '';
      let text = '';
      if (cell.attrs.t === 'inlineStr') text = children(cell, 'is').map(textValue).join('');
      else if (cell.attrs.t === 's') {
        if (!/^\d+$/.test(value) || shared[Number(value)] === undefined) importError('XLSX_CELL', '共享文本索引无效。');
        text = shared[Number(value)];
      } else if (cell.attrs.t === 'str') text = decodeXstring(value);
      else if (value !== '' || cell.attrs.t && cell.attrs.t !== 'n') importError('XLSX_CELL', `第 ${lineNumber} 行须使用文本单元格，请避免数字、日期或布尔值转换。`);
      if (column > 1 && text !== '') importError('TEMPLATE_COLUMNS', `第 ${lineNumber} 行包含未知列，请使用当前两列模板。`);
      if (column <= 1) cells[column] = text;
    }
    return { lineNumber, cells: [cells[0] ?? '', cells[1] ?? ''] };
  });
  records.sort((a, b) => a.lineNumber - b.lineNumber);
  return rowsFromCells(records);
}
