#!/usr/bin/env node
/**
 * Atomically re-encrypts IdentityAccountOperation.savedEncryptedCredential rows
 * when migrating an OIDC issuer (IP / domain / port rebind).
 *
 * Security invariants:
 * - Preserves AES-256-GCM AAD binding (including `issuer`), matching
 *   apps/api/src/identity/saved-password-record.ts and identity-credential.ts byte-for-byte.
 * - Never logs plaintext passwords, ciphertexts, or encryption key material.
 * - Runs all reads/updates atomically and aborts without mutating any row if any
 *   stored ciphertext fails both old-issuer and new-issuer AAD verification.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HEX_KEY_RE = /^[a-fA-F0-9]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const PRISMA_ONLY_URL_PARAMS = [
  'schema',
  'pgbouncer',
  'connection_limit',
  'pool_timeout',
  'socket_timeout',
  'statement_cache_size',
];
const EMPTY_STATS = { scanned: 0, updated: 0, reencrypted: 0, repaired: 0, issuerOnly: 0, skipped: 0 };

export function sanitizePostgresUrl(databaseUrl) {
  const url = new URL(databaseUrl);
  for (const key of PRISMA_ONLY_URL_PARAMS) url.searchParams.delete(key);
  return url.toString();
}

export function parseEncryptionKey(rawKey) {
  const value = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!value || !HEX_KEY_RE.test(value)) {
    throw new Error('IDENTITY_CREDENTIAL_ENCRYPTION_KEY must be a 64-character hex string (32 bytes).');
  }
  return Buffer.from(value, 'hex');
}

export function parseEnvFileValue(filePath, keyName) {
  if (!filePath || !existsSync(filePath)) return '';
  let result = '';
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.replace(/^export\s+/, '');
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0 || line.slice(0, eqIdx).trim() !== keyName) continue;
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result = val;
  }
  return result;
}

export function resolveEncryptionKey({ env = process.env, envFile } = {}) {
  const envKeys = ['IDENTITY_CREDENTIAL_ENCRYPTION_KEY', 'IDENTITY_CREDENTIAL_KEY'];
  const candidates = [
    ...(envFile ? envKeys.map((k) => parseEnvFileValue(envFile, k)) : []),
    ...envKeys.map((k) => env[k]),
  ];
  for (const candidate of candidates) {
    if (candidate && candidate.trim()) return parseEncryptionKey(candidate);
  }
  throw new Error('Missing IDENTITY_CREDENTIAL_ENCRYPTION_KEY (or IDENTITY_CREDENTIAL_KEY).');
}

/** Exact byte-for-byte match with savedPasswordContext() in apps/api/src/identity/saved-password-record.ts. */
export function savedPasswordContext(operation, issuer = operation.issuer) {
  return JSON.stringify({
    purpose: 'platform-set-password:v1',
    operationId: operation.id,
    userId: operation.targetUserId,
    issuer,
    subject: operation.externalSubject ?? null,
    credentialVersion: operation.credentialVersion ?? null,
  });
}

/** Exact byte-for-byte match with encryptIdentityCredential() in apps/api/src/identity/identity-credential.ts. */
export function encryptSavedPassword(keyBuffer, aad, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBuffer, iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((buf) => buf.toString('base64url')).join('.');
}

/** Exact byte-for-byte match with decryptIdentityCredential() in apps/api/src/identity/identity-credential.ts. */
export function decryptSavedPassword(keyBuffer, aad, encrypted) {
  if (typeof encrypted !== 'string' || !encrypted) throw new Error('Encrypted credential is empty.');
  const parts = encrypted.split('.');
  if (parts.length !== 3 || parts.some((part) => !BASE64URL_RE.test(part))) {
    throw new Error('Malformed encrypted credential envelope.');
  }
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, 'base64url'));
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Invalid encrypted credential envelope lengths.');
  }
  const decipher = createDecipheriv('aes-256-gcm', keyBuffer, iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function tryDecryptSavedPassword(keyBuffer, aad, encrypted) {
  try {
    return { ok: true, plaintext: decryptSavedPassword(keyBuffer, aad, encrypted) };
  } catch {
    return { ok: false, plaintext: null };
  }
}

export function planIdentityOperationReencryption(rows, { oldIssuer, newIssuer, key }) {
  if (!oldIssuer || !newIssuer) throw new Error('Both oldIssuer and newIssuer are required.');
  if (oldIssuer === newIssuer) throw new Error('oldIssuer and newIssuer must be different.');
  const keyBuffer = Buffer.isBuffer(key) ? key : parseEncryptionKey(key);

  const updates = [];
  const stats = { ...EMPTY_STATS, scanned: rows.length };
  const recordUpdate = (row, newSaved, kind) => {
    updates.push({
      id: row.id,
      expectedIssuer: row.issuer,
      expectedSaved: row.savedEncryptedCredential ?? null,
      newIssuer,
      newSaved,
    });
    stats.updated += 1;
    stats[kind] += 1;
  };

  for (const row of rows) {
    const encrypted = row.savedEncryptedCredential;
    if (encrypted === null || encrypted === undefined) {
      if (row.issuer === oldIssuer) recordUpdate(row, null, 'issuerOnly');
      else stats.skipped += 1;
      continue;
    }

    const oldAad = savedPasswordContext(row, oldIssuer);
    const newAad = savedPasswordContext(row, newIssuer);

    const underOld = tryDecryptSavedPassword(keyBuffer, oldAad, encrypted);
    if (underOld.ok) {
      const reencrypted = encryptSavedPassword(keyBuffer, newAad, underOld.plaintext);
      if (decryptSavedPassword(keyBuffer, newAad, reencrypted) !== underOld.plaintext) {
        throw new Error(`Re-encryption verification failed for IdentityAccountOperation id=${row.id}.`);
      }
      recordUpdate(row, reencrypted, 'reencrypted');
      if (row.issuer === newIssuer) stats.repaired += 1;
      continue;
    }

    if (tryDecryptSavedPassword(keyBuffer, newAad, encrypted).ok) {
      if (row.issuer === newIssuer) stats.skipped += 1;
      else recordUpdate(row, encrypted, 'issuerOnly');
      continue;
    }

    throw new Error(
      `Cannot authenticate savedEncryptedCredential for IdentityAccountOperation id=${row.id} (targetUserId=${row.targetUserId}): neither old issuer nor new issuer AAD verified. Transaction aborted with zero rows modified.`,
    );
  }

  return { updates, stats };
}

async function loadPostgresDriver() {
  const candidates = [];
  if (import.meta.url.startsWith('file:')) {
    try {
      candidates.push(resolve(dirname(fileURLToPath(import.meta.url)), '../../apps/api/package.json'));
    } catch { /* ignore synthetic stdin URL */ }
  }
  candidates.push(resolve(process.cwd(), 'package.json'), resolve(process.cwd(), 'apps/api/package.json'), '/app/apps/api/package.json');

  for (const pkgPath of candidates) {
    if (!existsSync(pkgPath)) continue;
    try {
      const mod = createRequire(pkgPath)('postgres');
      return mod.default ?? mod;
    } catch { /* try next candidate */ }
  }
  const mod = await import('postgres');
  return mod.default ?? mod;
}

export async function reencryptWithDatabaseUrl({ databaseUrl, oldIssuer, newIssuer, key, dryRun = false }) {
  const postgres = await loadPostgresDriver();
  const sql = postgres(sanitizePostgresUrl(databaseUrl), { max: 1, onnotice: () => {} });
  try {
    return await sql.begin(async (tx) => {
      const [{ exists }] = await tx`SELECT to_regclass('"IdentityAccountOperation"') IS NOT NULL AS exists`;
      if (!exists) return { ...EMPTY_STATS, dryRun };

      const rows = await tx`
        SELECT id, "targetUserId", issuer, "externalSubject", "credentialVersion", "savedEncryptedCredential"
        FROM "IdentityAccountOperation"
        WHERE issuer IN (${oldIssuer}, ${newIssuer})
        ORDER BY id
        FOR UPDATE
      `;
      const { updates, stats } = planIdentityOperationReencryption(rows, { oldIssuer, newIssuer, key });

      if (!dryRun) {
        for (const update of updates) {
          await tx`
            UPDATE "IdentityAccountOperation"
            SET issuer = ${update.newIssuer}, "savedEncryptedCredential" = ${update.newSaved}
            WHERE id = ${update.id}
          `;
        }
      }
      return { ...stats, dryRun };
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

export function buildPgContainerReadSql() {
  return `
SELECT CASE
  WHEN to_regclass('"IdentityAccountOperation"') IS NULL THEN 'null'
  ELSE COALESCE(
    (
      SELECT json_agg(row_to_json(t))::text
      FROM (
        SELECT id, "targetUserId", issuer, "externalSubject", "credentialVersion", "savedEncryptedCredential"
        FROM "IdentityAccountOperation"
        WHERE issuer IN (:'old_issuer', :'new_issuer')
        ORDER BY id
      ) t
    ),
    '[]'
  )
END;
`;
}

function runPgContainerPsql({ pgContainer, pgUser, pgDb, extraArgs, input }) {
  return execFileSync(
    'docker',
    ['exec', '-i', pgContainer, 'psql', '-U', pgUser, '-d', pgDb, '-v', 'ON_ERROR_STOP=1', ...extraArgs],
    { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
}

export function reencryptWithPgContainer({ pgContainer, pgUser = 'postgres', pgDb = 'cyber_range', oldIssuer, newIssuer, key, dryRun = false }) {
  const rawOut = runPgContainerPsql({
    pgContainer,
    pgUser,
    pgDb,
    extraArgs: ['-qAt', '-v', `old_issuer=${oldIssuer}`, '-v', `new_issuer=${newIssuer}`],
    input: buildPgContainerReadSql(),
  });

  const lines = rawOut.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const jsonLine = lines[lines.length - 1] ?? '[]';
  if (jsonLine === 'null') return { ...EMPTY_STATS, dryRun };

  const { updates, stats } = planIdentityOperationReencryption(JSON.parse(jsonLine), { oldIssuer, newIssuer, key });
  if (dryRun || updates.length === 0) return { ...stats, dryRun };

  const payloadB64 = Buffer.from(JSON.stringify(updates), 'utf8').toString('base64');
  const writeSql = `
BEGIN;
CREATE TEMP TABLE _reencrypt_payload (b64 text) ON COMMIT DROP;
COPY _reencrypt_payload (b64) FROM STDIN;
${payloadB64}
\\.
DO $$
DECLARE
  v_updates jsonb;
  v_expected integer;
  v_updated integer;
BEGIN
  SELECT convert_from(decode(b64, 'base64'), 'UTF8')::jsonb INTO v_updates FROM _reencrypt_payload LIMIT 1;
  v_expected := jsonb_array_length(v_updates);
  WITH desired AS (
    SELECT
      elem->>'id' AS id,
      elem->>'expectedIssuer' AS expected_issuer,
      elem->>'expectedSaved' AS expected_saved,
      elem->>'newIssuer' AS new_issuer,
      elem->>'newSaved' AS new_saved
    FROM jsonb_array_elements(v_updates) AS elem
  ),
  applied AS (
    UPDATE "IdentityAccountOperation" op
    SET issuer = desired.new_issuer, "savedEncryptedCredential" = desired.new_saved
    FROM desired
    WHERE op.id = desired.id
      AND op.issuer = desired.expected_issuer
      AND op."savedEncryptedCredential" IS NOT DISTINCT FROM desired.expected_saved
    RETURNING op.id
  )
  SELECT COUNT(*) INTO v_updated FROM applied;
  IF v_updated <> v_expected THEN
    RAISE EXCEPTION 'Concurrent modification detected during IdentityAccountOperation re-encryption (expected % row(s), updated %). Transaction rolled back.',
      v_expected, v_updated;
  END IF;
END
$$;
COMMIT;
`;

  runPgContainerPsql({ pgContainer, pgUser, pgDb, extraArgs: ['-q'], input: writeSql });
  return { ...stats, dryRun };
}

function usage() {
  return [
    'Usage: reencrypt-identity-passwords.mjs --old-issuer <url> --new-issuer <url> [OPTIONS]',
    '',
    'Atomically re-encrypts IdentityAccountOperation.savedEncryptedCredential rows',
    'from old issuer AAD to new issuer AAD and updates IdentityAccountOperation.issuer.',
    '',
    'Required:',
    '  --old-issuer <url>        Previous OIDC issuer URL',
    '  --new-issuer <url>        Target OIDC issuer URL',
    '',
    'Connection (one required):',
    '  --database-url <url>      Postgres connection URL (default: env DATABASE_URL)',
    '  --pg-container <cid>      Running Postgres Docker container ID/name (uses docker exec psql)',
    '  --pg-user <user>          Postgres user for --pg-container (default: postgres)',
    '  --pg-db <db>              Postgres database for --pg-container (default: cyber_range)',
    '',
    'Options:',
    '  --env-file <path>         Read IDENTITY_CREDENTIAL_ENCRYPTION_KEY (and DATABASE_URL) from .env',
    '  --dry-run                 Verify decryption/re-encryption without mutating DB rows',
    '  --json                    Emit sanitized stats as JSON',
    '  -h, --help                Show this help message',
  ].join('\n');
}

const CLI_VALUE_FLAGS = {
  '--old-issuer': 'oldIssuer',
  '--new-issuer': 'newIssuer',
  '--database-url': 'databaseUrl',
  '--pg-container': 'pgContainer',
  '--pg-user': 'pgUser',
  '--pg-db': 'pgDb',
  '--env-file': 'envFile',
};
const CLI_BOOL_FLAGS = { '--dry-run': 'dryRun', '--json': 'json', '-h': 'help', '--help': 'help' };

export function parseCliArgs(argv) {
  const opts = {
    oldIssuer: '', newIssuer: '', databaseUrl: '', pgContainer: '',
    pgUser: 'postgres', pgDb: 'cyber_range', envFile: '',
    dryRun: false, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(CLI_VALUE_FLAGS, arg)) {
      if (i + 1 >= argv.length) throw new Error(`Option ${arg} requires a value.`);
      opts[CLI_VALUE_FLAGS[arg]] = argv[++i];
    } else if (Object.hasOwn(CLI_BOOL_FLAGS, arg)) {
      opts[CLI_BOOL_FLAGS[arg]] = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main(cliArgs) {
  const opts = parseCliArgs(cliArgs);
  if (opts.help) { console.log(usage()); return; }
  if (!opts.oldIssuer || !opts.newIssuer) throw new Error('--old-issuer and --new-issuer are required.');

  const key = resolveEncryptionKey({ env: process.env, envFile: opts.envFile || undefined });
  let result;
  if (opts.pgContainer) {
    result = reencryptWithPgContainer({ ...opts, key });
  } else {
    const databaseUrl = opts.databaseUrl || (opts.envFile ? parseEnvFileValue(opts.envFile, 'DATABASE_URL') : '') || process.env.DATABASE_URL || '';
    if (!databaseUrl) throw new Error('Provide --database-url, DATABASE_URL, or --pg-container.');
    result = await reencryptWithDatabaseUrl({ databaseUrl, oldIssuer: opts.oldIssuer, newIssuer: opts.newIssuer, key, dryRun: opts.dryRun });
  }

  if (opts.json) {
    console.log(JSON.stringify(result));
  } else {
    const prefix = result.dryRun ? '[reencrypt] [dry-run]' : '[reencrypt]';
    console.log(`${prefix} scanned=${result.scanned}, updated=${result.updated}, reencrypted=${result.reencrypted}, repaired=${result.repaired}, issuerOnly=${result.issuerOnly}, skipped=${result.skipped}`);
  }
}

function resolveMainArgs() {
  if (import.meta.url.endsWith('/[stdin]') || process.argv[1] === '-') {
    return process.argv.slice(process.argv[1] === '-' ? 2 : 1);
  }
  if (process.argv[1] && import.meta.url.startsWith('file:')) {
    try {
      if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) return process.argv.slice(2);
    } catch { return null; }
  }
  return null;
}

const mainArgs = resolveMainArgs();
if (mainArgs !== null) {
  main(mainArgs).catch((error) => {
    console.error(`[reencrypt] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
