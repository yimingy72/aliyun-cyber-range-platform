import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { crc32, deflateRawSync } from 'node:zlib';
import { parseLearnerImport } from '../src/teaching/learner-import-parser';
import { importPasswordIssue, readImportPasswordPolicy } from '../src/teaching/learner-import-password-policy';

function zipFiles(files: Record<string, string>) {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name);
    const data = Buffer.from(text);
    const compressed = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    localParts.push(local, filename, compressed);
    centralParts.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, directory, end]);
}

const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const cell = (coordinate: string, text: string) => `<c r="${coordinate}" t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
const header = `<row r="1">${cell('A1', '用户名')}${cell('B1', '初始密码')}</row>`;
function workbook(data = '', extra: Record<string, string> = {}) {
  return zipFiles({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
    'xl/workbook.xml': `<workbook xmlns="${ns}" xmlns:alias="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="填写说明" sheetId="1" alias:id="info"/><sheet name="学员导入" sheetId="2" alias:id="data"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="info" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="data" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${ns}"><sheetData><row r="1">${cell('A1', '只读说明')}</row></sheetData></worksheet>`,
    'xl/worksheets/sheet2.xml': `<worksheet xmlns="${ns}"><sheetData>${header}${data}</sheetData></worksheet>`,
    ...extra,
  });
}
const upload = (content: string | Buffer, filename = 'students.csv') => ({ filename, contentBase64: Buffer.from(content).toString('base64') });
const xlsx = (data = '', extra: Record<string, string> = {}) => upload(workbook(data, extra), 'students.xlsx');
const errorCode = (code: string) => expect.objectContaining({ response: expect.objectContaining({ code }) });

describe('R1.1 bounded real import parser', () => {
  it('parses actual current artifact template with an empty data area', async () => {
    const path = resolve(__dirname, '../../../docs/product/training-platform-plan/templates/学员批量创建模板.xlsx');
    expect(await parseLearnerImport(upload(readFileSync(path), 'template.xlsx'))).toEqual([]);
  });
  it('preserves CSV leading zeros, Chinese, exact password spaces and multiline physical row numbers', async () => {
    const rows = await parseLearnerImport(upload('\uFEFF用户名,初始密码\r\n001,"  KeepSpace9!  "\r\n中文学员,"first\r\nsecond"\r\n002,\r\n,\r\n'));
    expect(rows).toEqual([
      { lineNumber: 2, username: '001', password: '  KeepSpace9!  ' },
      { lineNumber: 3, username: '中文学员', password: 'first\r\nsecond' },
      { lineNumber: 5, username: '002', password: '' },
    ]);
  });
  it('uses named worksheet and true cell coordinates, with shared rich text and absent cells', async () => {
    const rows = await parseLearnerImport(xlsx(`<row r="3">${cell('A3','001')}${cell('B3','  Aa1!  ')}</row><row r="8"><c r="A8" t="s"><v>0</v></c></row><row r="9"><c r="B9" s="1"/></row>`, {
      'xl/sharedStrings.xml': `<sst xmlns="${ns}"><si><r><t>中文</t></r><r><t>学员&amp;原文</t></r></si></sst>`,
    }));
    expect(rows).toEqual([{ lineNumber: 3, username: '001', password: '  Aa1!  ' }, { lineNumber: 8, username: '中文学员&原文', password: '' }]);
  });
  it.each(['inlineStr', 's', 'str'])('decodes ST_Xstring once in %s usernames and passwords, preserving literal escapes', async kind => {
    const username = '_x005F_x0041_';
    const password = ' Pass_x005F_x0000__x000D__x0041__xD83D__xDE00_9! ';
    const contents = kind === 's'
      ? '<c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c>'
      : kind === 'inlineStr'
        ? cell('A2', username) + cell('B2', password)
        : `<c r="A2" t="str"><v>${username}</v></c><c r="B2" t="str"><v>${password}</v></c>`;
    const extra: Record<string, string> = kind === 's' ? { 'xl/sharedStrings.xml': `<sst xmlns="${ns}"><si><t>${username}</t></si><si><t>${password}</t></si></sst>` } : {};
    const rows = await parseLearnerImport(xlsx(`<row r="2">${contents}</row>`, extra));
    expect(rows).toEqual([{ lineNumber: 2, username: '_x0041_', password: ' Pass_x0000_\rA😀9! ' }]);
    expect(importPasswordIssue(rows[0].password, [])).toContain('控制字符');
    expect(importPasswordIssue(rows[0].password.replace('\r', ''), [])).toBeNull();
  });
  it.each(['inlineStr', 's'])('decodes each rich-text ST_Xstring node once in %s cells', async kind => {
    const username = '<r><t>_x00</t></r><r><t>41_</t></r>';
    const password = '<r><t>Pass_x005F_x0000_</t></r><r><t>_x000D_9!</t></r>';
    const contents = kind === 's'
      ? '<c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c>'
      : `<c r="A2" t="inlineStr"><is>${username}</is></c><c r="B2" t="inlineStr"><is>${password}</is></c>`;
    const extra: Record<string, string> = kind === 's' ? { 'xl/sharedStrings.xml': `<sst xmlns="${ns}"><si>${username}</si><si>${password}</si></sst>` } : {};
    expect(await parseLearnerImport(xlsx(`<row r="2">${contents}</row>`, extra))).toEqual([
      { lineNumber: 2, username: '_x0041_', password: 'Pass_x0000_\r9!' },
    ]);
  });
  it.each(['_xD800_', '_xDC00_', '_xD800_x_xDC00_'])('rejects decoded isolated UTF-16 surrogates in password %s', async encoded => {
    const rows = await parseLearnerImport(xlsx(`<row r="2">${cell('A2', 'unicode')}${cell('B2', encoded)}</row>`));
    expect(importPasswordIssue(rows[0].password, [])).toContain('Unicode');
  });
  it('keeps a literal surrogate escape and a valid emoji pair acceptable', async () => {
    const rows = await parseLearnerImport(xlsx(`<row r="2">${cell('A2', 'unicode')}${cell('B2', '_x005F_xD800__xD83D__xDE00_')}</row>`));
    expect(rows[0].password).toBe('_xD800_😀');
    expect(importPasswordIssue(rows[0].password, [])).toBeNull();
  });
  it('passes decoded control characters to password validation and leaves CSV escape-looking text literal', async () => {
    const rows = await parseLearnerImport(xlsx(`<row r="2">${cell('A2', '_x0041_')}${cell('B2', '_x0000_')}</row>`));
    expect(rows).toEqual([{ lineNumber: 2, username: 'A', password: '\0' }]);
    expect(importPasswordIssue(rows[0].password, [])).toBeTruthy();
    expect(await parseLearnerImport(upload('用户名,初始密码\n_x0041_,_x0000_'))).toEqual([
      { lineNumber: 2, username: '_x0041_', password: '_x0000_' },
    ]);
  });
  it.each(['姓名,学号,邮箱,用户名,初始密码,班级代码\na,b,c,d,e,f', '用户名,初始密码,角色\nx,,admin', '用户名,用户名\nx,x'])('rejects obsolete and unknown columns', async csv => {
    await expect(parseLearnerImport(upload(csv))).rejects.toEqual(errorCode('TEMPLATE_COLUMNS'));
  });
  it.each([
    [`<row r="2"><c r="A2"><f>1+1</f><v>2</v></c></row>`, {}, 'XLSX_FORMULA'],
    [`<row r="2"><c r="A2"><v>001</v></c></row>`, {}, 'XLSX_CELL'],
    [`<row r="2">${cell('C2','other')}</row>`, {}, 'TEMPLATE_COLUMNS'],
    [`<row r="2">${cell('A3','wrong')}</row>`, {}, 'XLSX_COORDINATE'],
    [`<row r="2">${cell('XFE2','overflow')}</row>`, {}, 'XLSX_COORDINATE'],
    [`<row r="2">${cell('A2','one')}${cell('A2','two')}</row>`, {}, 'XLSX_COORDINATE'],
    ['', { 'xl/vbaProject.bin': 'fake-macro' }, 'XLSX_UNSAFE'],
    ['', { 'xl/worksheets/_rels/sheet2.xml.rels': '<Relationships><Relationship TargetMode="External" Target="https://invalid/"/></Relationships>' }, 'XLSX_EXTERNAL'],
    ['', { 'xl/sharedStrings.xml': '<!DOCTYPE sst [<!ENTITY x SYSTEM "file:///etc/passwd">]><sst/>' }, 'XLSX_UNSAFE'],
    ['', { '../escape.xml': 'bad' }, 'XLSX_UNSAFE'],
    ['', { 'xl/workbook.xml': '<broken>' }, 'XLSX_INVALID'],
  ] as const)('rejects unsafe or ambiguous XLSX content %#', async (rows, extra, code) => {
    await expect(parseLearnerImport(xlsx(rows, extra))).rejects.toEqual(errorCode(code));
  });
  it('rejects file, ZIP entry count/size and row limits', async () => {
    await expect(parseLearnerImport(upload(Buffer.alloc(1024 * 1024 + 1)))).rejects.toEqual(errorCode('FILE_TOO_LARGE'));
    await expect(parseLearnerImport(upload('用户名,初始密码\n' + Array.from({ length: 501 }, (_, index) => `user${index},`).join('\n')))).rejects.toEqual(errorCode('ROW_LIMIT'));
    await expect(parseLearnerImport(xlsx('', Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`extra${index}.xml`, '<empty/>']))))).rejects.toEqual(errorCode('XLSX_UNSAFE'));
    const bytes = workbook();
    const central = bytes.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));
    bytes.writeUInt32LE(8 * 1024 * 1024 + 1, central + 24);
    await expect(parseLearnerImport(upload(bytes, 'large.xlsx'))).rejects.toEqual(errorCode('XLSX_UNSAFE'));
  });
  it('rejects duplicate ZIP paths, actual decompression excess and a workbook-wide XML node excess', async () => {
    const duplicate = workbook('', { 'extraA.xml': '<empty/>', 'extraB.xml': '<empty/>' });
    for (let position = duplicate.indexOf('extraB.xml'); position !== -1; position = duplicate.indexOf('extraB.xml', position + 10)) duplicate.write('extraA.xml', position);
    await expect(parseLearnerImport(upload(duplicate, 'duplicate.xlsx'))).rejects.toEqual(errorCode('XLSX_UNSAFE'));
    await expect(parseLearnerImport(xlsx('', { 'too-large.xml': '<root>' + 'x'.repeat(8 * 1024 * 1024) + '</root>' }))).rejects.toEqual(errorCode('XLSX_UNSAFE'));
    await expect(parseLearnerImport(xlsx('', { 'large1.xml': '<root>' + '<n/>'.repeat(60000) + '</root>', 'large2.xml': '<root>' + '<n/>'.repeat(60000) + '</root>' }))).rejects.toEqual(errorCode('XLSX_LIMIT'));
    await expect(parseLearnerImport(xlsx('', { 'xl/worksheets/sheet1.xml': `<worksheet xmlns="${ns}"><sheetData><row r="1"><c r="A1"><f>1+1</f></c></row></sheetData></worksheet>` }))).rejects.toEqual(errorCode('XLSX_FORMULA'));
  });
  it('rejects malformed UTF-8, base64, CSV quoting and excess fields', async () => {
    await expect(parseLearnerImport(upload(Buffer.from([0xff])))).rejects.toEqual(errorCode('FILE_ENCODING'));
    await expect(parseLearnerImport({ filename: 'a.csv', contentBase64: 'oops!' })).rejects.toEqual(errorCode('FILE_INVALID'));
    await expect(parseLearnerImport(upload('用户名,初始密码\na,"unterminated'))).rejects.toEqual(errorCode('CSV_INVALID'));
    await expect(parseLearnerImport({ ...upload('用户名,初始密码'), classId: 'foreign' })).rejects.toEqual(errorCode('FILE_INVALID'));
  });
});

describe('R1.1 Keycloak password policy subset', () => {
  it('keeps exact custom spaces and accepts empty realm policy without an invented minimum', () => {
    expect(importPasswordIssue('x', readImportPasswordPolicy(''))).toBeNull();
    expect(importPasswordIssue('  Aa1!  ', readImportPasswordPolicy('length(8) and digits(1) and lowerCase(1) and upperCase(1) and specialChars(1)'))).toBeNull();
    expect(importPasswordIssue('Aa1!', readImportPasswordPolicy('length(8)'))).toContain('8');
    expect(importPasswordIssue('x\0', [])).toBeTruthy();
    expect(importPasswordIssue('x'.repeat(257), [])).toBeTruthy();
  });
  it('matches Java UTF-16 char classification for supplementary characters, Nl and No', () => {
    expect(importPasswordIssue('𝟙', readImportPasswordPolicy('digits(1)'))).toBeTruthy();
    expect(importPasswordIssue('𝟙', readImportPasswordPolicy('specialChars(2)'))).toBeNull();
    expect(importPasswordIssue('Ⅳ²', readImportPasswordPolicy('specialChars(2)'))).toBeNull();
    expect(importPasswordIssue('９', readImportPasswordPolicy('digits(1)'))).toBeNull();
    expect(importPasswordIssue('𝓪', readImportPasswordPolicy('lowerCase(1)'))).toBeTruthy();
  });
  it.each(['regexPattern((a+)+)', 'notUsername(undefined)', 'passwordHistory(3)', 'customPlugin(2)'])('reports unsupported rules without pretending successful validation %s', policy => {
    expect(() => readImportPasswordPolicy(policy)).toThrow('无法在预检中核验');
  });
});
