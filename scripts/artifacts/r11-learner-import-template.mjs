import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Run with the bundled Node runtime. The runtime dependency symlink belongs in
// .tmp/r11-template-runtime/node_modules, never in production dependencies.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runtimeDir = path.join(root, '.tmp/r11-template-runtime');
const runtimeRequire = createRequire(path.join(runtimeDir, 'package.json'));
const { FileBlob, SpreadsheetFile, Workbook } = await import(
  pathToFileURL(runtimeRequire.resolve('@oai/artifact-tool')).href
);
const outputDir = path.join(root, 'outputs/r11-learner-import-template');
const outputPath = path.join(outputDir, '学员批量创建模板.xlsx');

await fs.mkdir(outputDir, { recursive: true });
const workbook = Workbook.create();
const input = workbook.worksheets.add('学员导入');
const guide = workbook.worksheets.add('填写说明');
const colors = { ink: '#243247', header: '#263D5A', stripe: '#F2F5F9', rule: '#D5DEE8' };

input.showGridLines = false;
input.tabColor = colors.header;
input.getRange('A1:B501').setNumberFormat('@');
input.getRange('A1:B26').format.font = { name: 'Arial', size: 11, color: colors.ink };
input.getRange('A1:B26').format.verticalAlignment = 'center';
input.getRange('A1:A501').format.columnWidth = 28;
input.getRange('B1:B501').format.columnWidth = 36;
input.getRange('A1:B1').values = [['用户名', '初始密码']];
input.getRange('A1:B1').format = {
  fill: colors.header,
  font: { name: 'Arial', size: 11, bold: true, color: '#FFFFFF' },
  horizontalAlignment: 'center',
  verticalAlignment: 'center',
  rowHeight: 30,
  borders: { insideVertical: { style: 'thin', color: '#FFFFFF' } },
};
input.getRange('A2:B26').format.rowHeight = 25;
input.getRange('A2:B26').format.horizontalAlignment = 'left';
for (let row = 2; row <= 26; row += 2) {
  input.getRange(`A${row}:B${row}`).format.fill = colors.stripe;
}
input.getRange('A26:B26').format.borders = { bottom: { style: 'thin', color: colors.rule } };
input.freezePanes.freezeRows(1);

guide.showGridLines = false;
guide.tabColor = '#8A99AC';
guide.getRange('A1:B25').setNumberFormat('@');
guide.getRange('A1:B25').format.font = { name: 'Arial', size: 11, color: colors.ink };
guide.getRange('A1:B25').format.verticalAlignment = 'center';
guide.getRange('A1:B25').format.rowHeight = 30;
guide.getRange('A1:A25').format.columnWidth = 22;
guide.getRange('B1:B25').format.columnWidth = 96;
guide.getRange('A2').values = [['学员批量创建']];
guide.getRange('A2').format.font = { name: 'Arial', size: 15, bold: true, color: colors.ink };
guide.getRange('A2:B2').format.borders = { bottom: { style: 'thin', color: colors.rule } };
guide.getRange('A4:B16').values = [
  ['选择班级', '先在平台选择一个有权管理且有效的班级，再上传文件。'],
  ['填写学员', '在“学员导入”表第2行起填写，每人一行。只填用户名即可。'],
  ['用户名', '必填，支持中文。同一班级内用户名不能重复，显示名默认与用户名相同。'],
  ['初始密码留空', '平台将为每个新账号独立生成随机初始密码。'],
  ['自定义初始密码', '按平台当前密码规则填写。密码按原样处理，前后空格也属于密码。'],
  ['领取初始凭据', '创建完成后，通过平台受控领取入口获取本批新账号的初始凭据。'],
  ['首次登录', '不强制首次修改密码，学员可主动修改。'],
  ['账号期限', '账号随所选班级的期限生效，到期后不能继续使用。'],
  ['填写范围', '只保留“用户名”和“初始密码”两列，无需姓名、学号、邮箱、角色或班级代码。'],
  ['文本格式', '两列已设为文本。001等带前导零的用户名请保持文本格式。'],
  ['人数与空行', '预留25个空白样式行，可继续填写，每批最多500人。全空行会忽略。'],
  ['已有同名账号', '平台会提示冲突，导入不会覆盖已有账号，也不会重置其密码。'],
  ['上传前检查', '保持表名、首行列名及两列顺序。使用旧模板时，请重新下载当前模板。'],
];
guide.getRange('A4:A16').format.font = { name: 'Arial', size: 11, bold: true, color: colors.ink };
guide.getRange('A4:A16').format.fill = colors.stripe;
guide.getRange('A18:B18').values = [['填写示例', '以下示例只用于说明，平台不会从本表创建账号。']];
guide.getRange('A18').format.font = { name: 'Arial', size: 11, bold: true, color: colors.ink };
guide.getRange('A18:B18').format.borders = { bottom: { style: 'thin', color: colors.rule } };
guide.getRange('A20:B22').values = [
  ['用户名', '初始密码'],
  ['中文学员', null],
  ['001号学员', null],
];
guide.getRange('A20:B20').format = {
  fill: colors.header,
  font: { name: 'Arial', size: 11, bold: true, color: '#FFFFFF' },
  horizontalAlignment: 'center',
  verticalAlignment: 'center',
};
guide.getRange('A21:B22').format.fill = colors.stripe;
guide.getRange('A24:B24').values = [['示例中的空密码', '留空表示由平台独立随机生成，无需填写“随机”等文字。']];
guide.getRange('A24').format.font = { name: 'Arial', size: 11, bold: true, color: colors.ink };

workbook.recalculate();
const inspection = await workbook.inspect({
  kind: 'workbook,sheet,table', maxChars: 6000,
  tableMaxRows: 4, tableMaxCols: 2, tableMaxCellChars: 90,
});
await fs.writeFile(path.join(outputDir, 'workbook-inspection.ndjson'), inspection.ndjson);
const errors = await workbook.inspect({
  kind: 'match', searchTerm: '#REF!|#DIV/0!|#VALUE!|#NAME\\?|#N/A|#NUM!|#NULL!|#SPILL!|#CALC!',
  options: { useRegex: true, maxResults: 50 }, summary: 'final error scan',
});
await fs.writeFile(path.join(outputDir, 'formula-error-scan.ndjson'), errors.ndjson);
for (const [sheetName, range, filename] of [
  ['学员导入', 'A1:B26', 'learner-import.png'],
  ['填写说明', 'A1:B25', 'instructions.png'],
]) {
  const preview = await workbook.render({ sheetName, range, scale: 1.5, format: 'png' });
  await fs.writeFile(path.join(outputDir, filename), new Uint8Array(await preview.arrayBuffer()));
}
const exported = await SpreadsheetFile.exportXlsx(workbook);
await exported.save(outputPath);
for (const relative of [
  'docs/product/training-platform-plan/templates/学员批量创建模板.xlsx',
  'apps/web/public/templates/learner-import-v1.xlsx',
]) {
  const destination = path.join(root, relative);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(outputPath, destination);
}

// Disposable parser fixture, kept out of the downloadable blank template.
const fixture = await SpreadsheetFile.importXlsx(await FileBlob.load(outputPath));
fixture.worksheets.getItem('学员导入').getRange('A2:B4').values = [
  ['001', null],
  ['中文学员', '  KeepSpace9!  '],
  ['002', null],
];
fixture.recalculate();
await fs.mkdir(path.join(runtimeDir, 'fixtures'), { recursive: true });
const fixtureFile = await SpreadsheetFile.exportXlsx(fixture);
await fixtureFile.save(path.join(runtimeDir, 'fixtures/learner-import-real.xlsx'));
console.log(JSON.stringify({ outputPath, fixturePath: path.join(runtimeDir, 'fixtures/learner-import-real.xlsx') }));
