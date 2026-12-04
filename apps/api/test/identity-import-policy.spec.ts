import { importResultCsv, parseCsv, previewImport, reconcileIdentity } from '../src/identity/import-policy';
import { parseTabular, zipStored } from '../src/identity/spreadsheet';

const expiresAt = new Date('2099-01-01T00:00:00Z');
const classes = [{ id: 'class-a', name: '一班', expiresAt }];
const accounts = [
  { id: 'old', username: 'old', studentNo: '100', status: 'active' as const, roleKeys: ['learner'], classId: 'class-a', lifecycleType: 'class_managed' as const },
  { id: 'disabled', username: 'disabled', studentNo: null, status: 'disabled' as const, roleKeys: ['learner'], classId: 'class-a', lifecycleType: 'class_managed' as const },
  { id: 'staff', username: 'staff', studentNo: null, status: 'active' as const, roleKeys: ['teacher'], classId: 'class-a', lifecycleType: 'staff' as const },
];

function preview(csv: string, platformAdmin = false) {
  const parsed = parseCsv(csv);
  return previewImport({
    batchId: 'batch-1',
    lines: parsed.rows,
    accounts,
    classes,
    managedClassIds: platformAdmin ? null : ['class-a'],
    platformAdmin,
  });
}

describe('account import', () => {
  const csv = [
    'username,displayName,studentNo,className,role',
    'new,新学员,200,一班,',
    'old,旧学员,100,一班,',
    'disabled,停用,,一班,',
    'staff,老师,,一班,',
    'new,重复,201,一班,',
    'raised,提权,,一班,platform_admin',
    'other,外班,,二班,',
  ].join('\n');

  it('classifies create, reuse, disabled, conflict, duplicate and out-of-scope rows', () => {
    const rows = preview(csv);
    expect(rows.map((row) => [row.username, row.action, row.errorCode])).toEqual([
      ['new', 'create', null],
      ['old', 'reuse', null],
      ['disabled', 'skip', 'disabled_account'],
      ['staff', 'conflict', 'identity_conflict'],
      ['new', 'conflict', 'duplicate_in_file'],
      ['raised', 'conflict', 'privilege_rejected'],
      ['other', 'conflict', 'unknown_class'],
    ]);
    expect(rows.find((row) => row.username === 'staff')?.revealRoles).toBeNull();
    expect(preview(csv, true).find((row) => row.username === 'staff')?.revealRoles).toEqual(['teacher']);
  });

  it('allows normalized aliases across classes while detecting same-class duplicates and unconfirmed expiry', () => {
    const lines = parseCsv('username,displayName,studentNo,className\nSame,甲,,一班\nsame,乙,,二班\nＳＡＭＥ,丙,,一班').rows;
    const rows = previewImport({ batchId: 'aliases', lines, accounts: [], managedClassIds: null, platformAdmin: true,
      classes: [...classes, { id: 'class-b', name: '二班', expiresAt }] });
    expect(rows.map(row => row.action)).toEqual(['create', 'create', 'conflict']);
    expect(rows[2].errorCode).toBe('duplicate_in_file');
    expect(previewImport({ batchId: 'old', lines: lines.slice(0, 1), accounts: [], managedClassIds: null, platformAdmin: true,
      classes: [{ ...classes[0], expiresAt: null }] })[0].errorCode).toBe('class_expired_or_unconfirmed');
  });

  it('keeps a timed-out create pending and does not deliver another password for an existing identity', () => {
    expect(reconcileIdentity({ status: 'pending', action: 'create', found: null, timedOut: true })).toMatchObject({
      status: 'pending', phase: 'identity_unconfirmed', deliverPassword: false,
    });
    expect(reconcileIdentity({ status: 'pending', action: 'create', found: { subject: 'kc-1', enabled: true }, timedOut: false })).toMatchObject({
      action: 'reuse', deliverPassword: false, subject: 'kc-1',
    });
    expect(reconcileIdentity({ status: 'pending', action: 'create', found: { subject: 'kc-2', enabled: false }, timedOut: false })).toMatchObject({
      action: 'skip', phase: 'disabled_account', deliverPassword: false,
    });
    expect(reconcileIdentity({ status: 'completed', action: 'create', found: null, timedOut: false }).deliverPassword).toBe(false);
  });

  it('exports results without passwords and neutralises spreadsheet formulas', () => {
    const csvResult = importResultCsv([{ lineNumber: 2, username: '=cmd|calc', action: 'create', status: 'completed', errorCode: null }]);
    expect(csvResult).not.toMatch(/password|token|secret/i);
    expect(csvResult).toContain(`"'=cmd|calc"`);
  });

  it('rejects out-of-scope identity collisions without exposing their stable ID or roles', () => {
    const rows = previewImport({ batchId: 'scoped', lines: parseCsv('username,displayName,studentNo,className\nforeign,学员,,一班').rows,
      classes, managedClassIds: ['class-a'], platformAdmin: false,
      accounts: [{ id: 'foreign-id', username: 'foreign', studentNo: null, status: 'active', roleKeys: ['teacher'], inScope: false, classId: 'class-a', lifecycleType: 'class_managed' }] });
    expect(rows[0]).toMatchObject({ action: 'conflict', errorCode: 'identity_conflict', platformUserId: null, revealRoles: null });
  });

  it('does not select an arbitrary class when same-scope class names are ambiguous', () => {
    const rows = previewImport({ batchId: 'scoped', lines: parseCsv('username,displayName,studentNo,className\nnew,学员,,一班').rows,
      accounts: [], classes: [...classes, { id: 'class-b', name: '一班', expiresAt }], managedClassIds: ['class-a', 'class-b'], platformAdmin: false });
    expect(rows[0]).toMatchObject({ action: 'conflict', errorCode: 'ambiguous_class', classId: null });
  });

  it('reads a one-sheet workbook with the same columns', () => {
    const sheet = `<?xml version="1.0"?><worksheet><sheetData>
      <row><c t="inlineStr"><is><t>username</t></is></c><c t="inlineStr"><is><t>displayName</t></is></c><c t="inlineStr"><is><t>studentNo</t></is></c><c t="inlineStr"><is><t>className</t></is></c></row>
      <row><c t="inlineStr"><is><t>new</t></is></c><c t="inlineStr"><is><t>新学员</t></is></c><c t="inlineStr"><is><t>200</t></is></c><c t="inlineStr"><is><t>一班</t></is></c></row>
    </sheetData></worksheet>`;
    const bytes = zipStored({ 'xl/worksheets/sheet1.xml': sheet });
    expect(parseTabular('students.xlsx', bytes).rows).toEqual([
      expect.objectContaining({ username: 'new', displayName: '新学员', className: '一班' }),
    ]);
  });
});
