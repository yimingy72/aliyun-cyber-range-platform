#!/usr/bin/env node
// M11 prerequisite for both new and existing cyber-range realms; never run by the account provisioner.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const realm = 'cyber-range';
const targets = ['email', 'lastName'];
const usage = `Usage: node scripts/dev/configure-keycloak-user-profile.mjs [--apply]

M11 deployment prerequisite: run and verify this configuration before opening learner creation/login.
The default reads the existing cyber-range profile and prints a redacted change summary.
--apply backs up the existing profile privately, removes only email/lastName required conditions,
then reads it again to verify. It does not edit users, roles, clients, validators or permissions.

Required environment:
  KEYCLOAK_ADMIN_BASE_URL          Explicit Keycloak base URL (no embedded credentials).
  KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE Private file containing a temporary administrator bearer token,
                                  or use KEYCLOAK_PROFILE_ADMIN_TOKEN in the environment.
Optional environment:
  KEYCLOAK_REALM                   Must be cyber-range when set.
  KEYCLOAK_PROFILE_BACKUP_FILE     New private backup file path; defaults under .tmp/keycloak-profile/.

Use a temporary administrator identity with access to GET/PUT users/profile. Do not grant realm
configuration permissions to the learner provisioner. No public or production endpoint is called
unless its URL is explicitly supplied and this script is manually run.
`;

export function optionalLearnerProfile(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) || !Array.isArray(profile.attributes)) {
    throw new Error('Keycloak returned an invalid user profile configuration.');
  }
  const next = structuredClone(profile);
  const changedAttributes = [];
  for (const name of targets) {
    const matches = next.attributes.filter(attribute => attribute?.name === name);
    if (matches.length !== 1) throw new Error(`Expected exactly one ${name} attribute; no configuration was written.`);
    const attribute = matches[0];
    if (attribute.required != null) changedAttributes.push(name);
    delete attribute.required;
  }
  return { profile: next, changedAttributes };
}

export async function run(args = [], env = process.env) {
  if (args.length === 1 && args[0] === '--help') return usage;
  if (args.length > 1 || args.some(argument => argument !== '--apply')) throw new Error('Use --help or --apply; no other arguments are supported.');
  if (env.KEYCLOAK_REALM !== undefined && env.KEYCLOAK_REALM.trim() !== realm) {
    throw new Error('This script is restricted to the cyber-range realm.');
  }
  let base;
  try {
    base = new URL(env.KEYCLOAK_ADMIN_BASE_URL || '');
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error();
  } catch { throw new Error('Set KEYCLOAK_ADMIN_BASE_URL to an explicit HTTP(S) base URL without credentials, query or fragment.'); }
  const endpoint = `${base.href.replace(/\/$/, '')}/admin/realms/${realm}/users/profile`;
  if (env.KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE && env.KEYCLOAK_PROFILE_ADMIN_TOKEN) throw new Error('Supply the temporary administrator token through one source only.');
  let token = env.KEYCLOAK_PROFILE_ADMIN_TOKEN;
  if (env.KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE) {
    const file = env.KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE;
    const stat = await lstat(file);
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > 16_384) throw new Error('The token file must be a private regular file (mode 0600 or stricter), at most 16 KiB.');
    token = await readFile(file, 'utf8');
  }
  token = token?.trim();
  if (!token || token.length > 16_384 || !/^[\x21-\x7e]+$/.test(token)) throw new Error('A temporary administrator bearer token is required.');

  async function request(method, profile) {
    let response;
    try {
      response = await fetch(endpoint, {
        method, redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(profile ? { 'Content-Type': 'application/json' } : {}) },
        ...(profile ? { body: JSON.stringify(profile) } : {}),
      });
    } catch { throw new Error(`Keycloak profile ${method} failed; no redirect was followed.`); }
    if (!response.ok) throw new Error(`Keycloak profile ${method} failed (HTTP ${response.status}); check the temporary administrator permission.`);
    if (method === 'GET') {
      try { return await response.json(); } catch { throw new Error('Keycloak returned invalid profile JSON.'); }
    }
  }

  const current = await request('GET');
  const planned = optionalLearnerProfile(current);
  const apply = args.includes('--apply');
  const summary = { realm, mode: apply ? 'apply' : 'dry-run', changedAttributes: planned.changedAttributes };
  if (!planned.changedAttributes.length) return { ...summary, result: 'already-configured' };
  if (!apply) return { ...summary, result: 'changes-planned' };

  const backupFile = resolve(env.KEYCLOAK_PROFILE_BACKUP_FILE || `.tmp/keycloak-profile/${realm}-${new Date().toISOString().replaceAll(':', '-')}.json`);
  await mkdir(dirname(backupFile), { recursive: true, mode: 0o700 });
  // Never replace a prior backup, and never include the bearer token in it.
  const backup = `${JSON.stringify(current, null, 2)}\n`;
  await writeFile(backupFile, backup, { flag: 'wx', mode: 0o600 });
  if (!isDeepStrictEqual(current, await request('GET'))) throw new Error('The profile changed during review; retry from a fresh snapshot. No configuration was written.');
  await request('PUT', planned.profile);
  const actual = optionalLearnerProfile(await request('GET'));
  if (actual.changedAttributes.length || !isDeepStrictEqual(actual.profile, planned.profile)) {
    throw new Error('Keycloak profile verification failed; retain the private backup for administrator recovery.');
  }
  return { ...summary, result: 'configured-and-verified', backupFile, backupSha256: createHash('sha256').update(backup).digest('hex') };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await run(process.argv.slice(2));
    console.log(typeof result === 'string' ? result : JSON.stringify(result));
  } catch (error) {
    // Do not print HTTP bodies, headers, token sources or stack traces.
    console.error(error instanceof Error && error.name === 'Error' ? error.message : 'Keycloak profile configuration failed.');
    process.exitCode = 1;
  }
}
