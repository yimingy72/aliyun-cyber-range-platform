import { createHash } from 'node:crypto';
import { normalizeLearnerUsername } from './learner-identity';

export type ImportSourceLine = {
  lineNumber: number;
  username: string;
  displayName: string;
  studentNo: string;
  className: string;
  role: string;
};

export type ImportAccount = {
  id: string;
  username: string;
  studentNo: string | null;
  classId: string | null;
  lifecycleType: 'staff' | 'class_managed' | 'legacy_review';
  status: 'active' | 'disabled';
  roleKeys: string[];
  inScope?: boolean;
};

export type ImportClassRef = { id: string; name: string; expiresAt: Date | null };

export type ImportPreviewRow = {
  lineNumber: number;
  operationKey: string;
  username: string;
  displayName: string;
  studentNo: string;
  classId: string | null;
  action: 'create' | 'reuse' | 'skip' | 'conflict';
  errorCode: string | null;
  platformUserId: string | null;
  revealRoles: string[] | null;
};


export function operationKey(batchId: string, lineNumber: number, username: string) {
  return createHash('sha256').update(`${batchId}\n${lineNumber}\n${username}`).digest('hex');
}

export function parseCsv(text: string): { rows: ImportSourceLine[]; error?: string } {
  const source = text.replace(/^\uFEFF/, '');
  if (source.length > 1_000_000) return { rows: [], error: 'file_too_large' };
  const lines = source.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return { rows: [], error: 'header_required' };
  const header = splitCsvLine(lines[0]).map((cell) => cell.trim());
  const index = Object.fromEntries(header.map((name, position) => [name, position]));
  for (const name of ['username', 'displayName', 'studentNo', 'className']) {
    if (index[name] === undefined) return { rows: [], error: 'header_required' };
  }
  if (lines.length - 1 > 500) return { rows: [], error: 'too_many_rows' };
  return {
    rows: lines.slice(1).map((line, offset) => {
      const cells = splitCsvLine(line);
      const read = (name: string) => (cells[index[name]] ?? '').trim();
      return {
        lineNumber: offset + 2,
        username: read('username'),
        displayName: read('displayName').replace(/[\u0000-\u001f]/g, '').slice(0, 64),
        studentNo: read('studentNo'),
        className: read('className').slice(0, 80),
        role: index.role === undefined ? '' : read('role'),
      };
    }),
  };
}

export function previewImport(input: {
  batchId: string;
  lines: readonly ImportSourceLine[];
  accounts: readonly ImportAccount[];
  classes: readonly ImportClassRef[];
  managedClassIds: readonly string[] | null;
  platformAdmin: boolean;
}): ImportPreviewRow[] {
  const seen = new Set<string>();
  const managed = input.managedClassIds ? new Set(input.managedClassIds) : null;
  return input.lines.map((line) => {
    const base = {
      lineNumber: line.lineNumber,
      operationKey: operationKey(input.batchId, line.lineNumber, line.username),
      username: line.username,
      displayName: line.displayName,
      studentNo: line.studentNo,
      classId: null as string | null,
      platformUserId: null as string | null,
      revealRoles: null as string[] | null,
    };
    let normalized: string;
    try { normalized = normalizeLearnerUsername(line.username); } catch { return { ...base, action: 'conflict' as const, errorCode: 'invalid_row' }; }
    if (!line.displayName || !line.className) {
      return { ...base, action: 'conflict' as const, errorCode: 'invalid_row' };
    }
    if (!input.platformAdmin && line.role && line.role !== 'learner') {
      return { ...base, action: 'conflict' as const, errorCode: 'privilege_rejected' };
    }
    const classMatches = input.classes.filter((item) => item.name === line.className);
    if (classMatches.length > 1) return { ...base, action: 'conflict' as const, errorCode: 'ambiguous_class' };
    const classRef = classMatches[0];
    if (!classRef || (managed && !managed.has(classRef.id))) {
      return { ...base, action: 'conflict' as const, errorCode: classRef ? 'class_out_of_scope' : 'unknown_class' };
    }
    if (!classRef.expiresAt || classRef.expiresAt <= new Date()) return { ...base, classId: classRef.id, action: 'conflict' as const, errorCode: 'class_expired_or_unconfirmed' };
    const rowKey = `${classRef.id}:${normalized}`;
    if (seen.has(rowKey)) return { ...base, classId: classRef.id, action: 'conflict' as const, errorCode: 'duplicate_in_file' };
    seen.add(rowKey);
    const byUsername = input.accounts.find((item) => item.classId === classRef.id && item.username === normalized);
    const account = byUsername;
    if (account?.inScope === false) return { ...base, classId: classRef.id, action: 'conflict' as const, errorCode: 'identity_conflict' };
    if (account && line.studentNo && account.studentNo && account.studentNo !== line.studentNo) {
      return { ...base, classId: classRef.id, action: 'conflict' as const, errorCode: 'identity_conflict' };
    }
    if (account?.status === 'disabled') {
      return { ...base, classId: classRef.id, platformUserId: account.id, action: 'skip' as const, errorCode: 'disabled_account' };
    }
    if (account && account.lifecycleType !== 'class_managed') {
      return {
        ...base,
        classId: classRef.id,
        platformUserId: account.id,
        action: 'conflict' as const,
        errorCode: 'identity_conflict',
        revealRoles: input.platformAdmin ? account.roleKeys : null,
      };
    }
    if (account) {
      return { ...base, classId: classRef.id, platformUserId: account.id, action: 'reuse' as const, errorCode: null };
    }
    return { ...base, classId: classRef.id, action: 'create' as const, errorCode: null };
  });
}

export function reconcileIdentity(input: {
  status: 'pending' | 'completed' | 'failed';
  action: 'create' | 'reuse';
  found: { subject: string; enabled: boolean } | null;
  timedOut: boolean;
}) {
  if (input.status === 'completed') return { status: 'completed' as const, action: input.action, deliverPassword: false, phase: 'completed' };
  if (input.timedOut) return { status: 'pending' as const, action: input.action, deliverPassword: false, phase: 'identity_unconfirmed' };
  if (input.found && !input.found.enabled) {
    return { status: 'failed' as const, action: 'skip' as const, deliverPassword: false, phase: 'disabled_account', subject: input.found.subject };
  }
  if (input.found) {
    return { status: 'pending' as const, action: 'reuse' as const, deliverPassword: false, phase: 'bind_existing', subject: input.found.subject };
  }
  return { status: 'pending' as const, action: 'create' as const, deliverPassword: true, phase: 'authorization_pending' };
}

export function provisioningBlocksAccess(phase: string | null) {
  return phase !== null && phase !== 'completed';
}

export function csvCell(value: string) {
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/u.test(value) || /^[\t\r\n]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function importResultCsv(rows: readonly { lineNumber: number; username: string; action: string; status: string; errorCode: string | null }[]) {
  const body = rows.map((row) => [row.lineNumber, row.username, row.action, row.status, row.errorCode ?? ''].map((value) => csvCell(String(value))).join(','));
  return ['lineNumber,username,action,status,errorCode', ...body].join('\n');
}

function splitCsvLine(line: string) {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"' && quoted && line[index + 1] === '"') {
      current += '"';
      index += 1;
    } else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) {
      cells.push(current);
      current = '';
    } else current += char;
  }
  cells.push(current);
  return cells;
}
