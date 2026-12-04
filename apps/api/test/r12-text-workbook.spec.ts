import { crc32 } from 'node:zlib';
import { fromBuffer, type ZipFile } from 'yauzl';
import { SaxesParser } from 'saxes';
import { textWorkbook } from '../src/teaching/text-workbook';

async function unzip(bytes: Buffer) {
  const archive = await new Promise<ZipFile>((resolve, reject) => fromBuffer(bytes, { lazyEntries: true }, (error, file) => error ? reject(error) : resolve(file!)));
  const contents = new Map<string, string>();
  await new Promise<void>((resolve, reject) => {
    archive.on('error', reject).on('end', resolve).on('entry', entry => {
      archive.openReadStream(entry, (error, stream) => {
        if (error) return reject(error);
        const chunks: Buffer[] = [];
        stream!.on('error', reject).on('data', chunk => chunks.push(chunk)).on('end', () => {
          const data = Buffer.concat(chunks);
          expect(entry.crc32).toBe(crc32(data));
          contents.set(entry.fileName, data.toString('utf8'));
          archive.readEntry();
        });
      });
    });
    archive.readEntry();
  });
  return contents;
}

describe('R1.2 credential workbook', () => {
  it('writes valid ZIP checksums and string cells without executable formulas', async () => {
    const passwords = ['=SUM(1,2)', '+command', '@lookup', '-123', ' 密码<&\r\n\t" ', '_x0041_', 'Aa1!\u0001'];
    const files = await unzip(textWorkbook([['用户名', '初始密码'], ...passwords.map((value, index) => [`学员${index}`, value])]));
    expect(files.size).toBe(6);
    for (const content of files.values()) expect(() => new SaxesParser({ xmlns: true }).write(content).close()).not.toThrow();
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet).not.toContain('<f');
    expect(sheet).toContain('ySplit="1"');
    expect(sheet).toContain('state="frozen"');
    expect(sheet).toContain('width="64"');
    expect(sheet).toContain('r="A1" s="1"');
    expect(files.get('xl/styles.xml')).toContain('<b/>');
    expect(files.get('xl/styles.xml')).toContain('wrapText="1"');
    expect(sheet.match(/t="inlineStr"/g)).toHaveLength(16);
    expect(sheet).toContain('=SUM(1,2)');
    expect(sheet).toContain('_x005F_x0041_');
    expect(sheet).toContain('_x0001_');
    expect(sheet).toContain(' 密码&lt;&amp;&#13;\n\t" ');
  });
  it('provides readable four-column layout and enough row height for a long text password', async () => {
    const password = '=Aa1!' + '中'.repeat(250);
    const files = await unzip(textWorkbook([['班级', '班级代码', '用户名', '初始密码'], ['一班', 'CLASS-1', '学员', password]]));
    const sheet = files.get('xl/worksheets/sheet1.xml')!;
    expect(sheet.match(/<col /g)).toHaveLength(4);
    expect(Number(/<row r="2" ht="([0-9]+)"/.exec(sheet)![1])).toBeGreaterThan(100);
    expect(sheet).toContain(password);
    expect(sheet).not.toContain('<f');
  });
});
