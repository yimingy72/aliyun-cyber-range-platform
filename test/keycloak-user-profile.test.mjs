import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { optionalLearnerProfile, run } from '../scripts/dev/configure-keycloak-user-profile.mjs';

const initialProfile = () => ({
  attributes: [
    { name: 'username', required: { roles: ['user', 'admin'] }, validations: { length: { min: 1, max: 64 } }, permissions: { view: ['admin', 'user'], edit: ['admin'] } },
    { name: 'email', required: { roles: ['user'], scopes: ['email'] }, validations: { email: {}, length: { max: 255 } }, permissions: { view: ['admin', 'user'], edit: ['admin', 'user'] }, annotations: { inputType: 'email' } },
    { name: 'firstName', required: { roles: ['user'] }, validations: { length: { max: 255 } }, permissions: { view: ['admin', 'user'], edit: ['admin', 'user'] } },
    { name: 'lastName', required: { roles: ['user'] }, validations: { length: { max: 255 } }, permissions: { view: ['admin', 'user'], edit: ['admin', 'user'] } },
    { name: 'employeeNumber', required: { scopes: ['staff'] }, validations: { pattern: { pattern: '[0-9]+' } }, group: 'staff' },
  ],
  groups: [{ name: 'staff', displayHeader: 'Existing group', annotations: { confidential: 'fixture-private-annotation' } }],
  unmanagedAttributePolicy: 'ADMIN_EDIT',
});

async function fixture(t) {
  const folder = await mkdtemp(join(tmpdir(), 'keycloak-profile-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const token = 'fixture-temporary-administrator-token';
  const tokenFile = join(folder, 'token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const calls = [];
  let profile = initialProfile();
  let errorStatus = 0;
  let redirect = false;
  let beforeRead;
  const server = createServer(async (request, response) => {
    assert.equal(request.url, '/admin/realms/cyber-range/users/profile');
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    let body = ''; for await (const chunk of request) body += chunk;
    calls.push({ method: request.method, body: body ? JSON.parse(body) : null });
    if (redirect) { response.writeHead(302, { Location: '/should-never-be-followed' }); response.end(); return; }
    if (errorStatus) { response.writeHead(errorStatus); response.end(JSON.stringify({ sensitive: token })); return; }
    if (request.method === 'GET') beforeRead?.(calls);
    if (request.method === 'PUT') profile = JSON.parse(body);
    response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(profile));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { KEYCLOAK_ADMIN_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE: tokenFile, KEYCLOAK_PROFILE_BACKUP_FILE: join(folder, 'backup.json') };
  return { folder, token, tokenFile, env, calls, get profile() { return profile; },
    setProfile(value) { profile = value; }, reject(status) { errorStatus = status; }, redirect() { redirect = true; },
    mutateBeforeRead(callback) { beforeRead = callback; } };
}

function cli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/dev/configure-keycloak-user-profile.mjs', ...args], { env: { ...process.env,
      KEYCLOAK_REALM: 'cyber-range', KEYCLOAK_PROFILE_ADMIN_TOKEN: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.on('error', reject); child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('removes only email and lastName required conditions without mutating the input or inventing user values', () => {
  const current = initialProfile(); const saved = structuredClone(current);
  const plan = optionalLearnerProfile(current);
  const expected = initialProfile(); delete expected.attributes[1].required; delete expected.attributes[3].required;
  assert.deepEqual(plan, { profile: expected, changedAttributes: ['email', 'lastName'] });
  assert.deepEqual(current, saved);
  assert.deepEqual(optionalLearnerProfile(plan.profile), { profile: expected, changedAttributes: [] });
});

test('dry-run uses only the target profile GET, prints no sensitive configuration and writes no backup', async t => {
  const f = await fixture(t);
  const result = await cli([], f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { realm: 'cyber-range', mode: 'dry-run', result: 'changes-planned', changedAttributes: ['email', 'lastName'] });
  assert.deepEqual(f.calls.map(call => call.method), ['GET']);
  assert.deepEqual(await readdir(f.folder), ['token']);
  assert.equal(result.stdout.includes('fixture-private-annotation'), false);
  assert.equal((result.stdout + result.stderr).includes(f.token), false);
});

test('apply backs up the exact original privately, changes only required fields, verifies and is idempotent', async t => {
  const f = await fixture(t); const before = initialProfile();
  const first = await run(['--apply'], f.env);
  assert.equal(first.result, 'configured-and-verified');
  assert.deepEqual(f.calls.map(call => call.method), ['GET', 'GET', 'PUT', 'GET']);
  assert.deepEqual(JSON.parse(await readFile(first.backupFile, 'utf8')), before);
  assert.equal((await stat(first.backupFile)).mode & 0o777, 0o600);
  assert.deepEqual(f.profile, optionalLearnerProfile(before).profile);
  assert.equal(JSON.stringify(first).includes(f.token), false);
  const backup = await readFile(first.backupFile, 'utf8');
  assert.equal((await run(['--apply'], f.env)).result, 'already-configured');
  assert.equal(f.calls.filter(call => call.method === 'PUT').length, 1);
  assert.equal(await readFile(first.backupFile, 'utf8'), backup);
});

test('will not overwrite a backup or write a profile changed concurrently by another administrator', async t => {
  const f = await fixture(t);
  await writeFile(f.env.KEYCLOAK_PROFILE_BACKUP_FILE, 'keep-existing-backup', { mode: 0o600 });
  await assert.rejects(run(['--apply'], f.env), { code: 'EEXIST' });
  assert.equal(await readFile(f.env.KEYCLOAK_PROFILE_BACKUP_FILE, 'utf8'), 'keep-existing-backup');
  assert.equal(f.calls.some(call => call.method === 'PUT'), false);
  await rm(f.env.KEYCLOAK_PROFILE_BACKUP_FILE);
  let reads = 0;
  f.mutateBeforeRead(() => { if (++reads === 2) f.setProfile({ ...initialProfile(), unmanagedAttributePolicy: 'DISABLED' }); });
  await assert.rejects(run(['--apply'], f.env), /changed during review/);
  assert.equal(f.calls.some(call => call.method === 'PUT'), false);
});

test('rejects an unexpected realm, ambiguous fields and unsafe URLs before writing', async t => {
  const f = await fixture(t);
  await assert.rejects(run(['--apply'], { ...f.env, KEYCLOAK_REALM: 'master' }), /restricted/);
  for (const url of ['file:///tmp/profile', 'http://name:password@127.0.0.1', `${f.env.KEYCLOAK_ADMIN_BASE_URL}?realm=master`]) {
    await assert.rejects(run(['--apply'], { ...f.env, KEYCLOAK_ADMIN_BASE_URL: url }), /base URL/);
  }
  assert.equal(f.calls.length, 0);
  f.setProfile({ attributes: [{ name: 'email' }, { name: 'email' }, { name: 'lastName' }] });
  await assert.rejects(run(['--apply'], f.env), /exactly one email/);
  assert.equal(f.calls.some(call => call.method === 'PUT'), false);
});

test('accepts a temporary token from the environment but refuses insecure token files and redirects', async t => {
  const f = await fixture(t);
  await writeFile(join(f.folder, 'public-token'), f.token, { mode: 0o644 });
  await assert.rejects(run([], { ...f.env, KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE: join(f.folder, 'public-token') }), /private regular file/);
  assert.equal(f.calls.length, 0);
  const result = await run([], { ...f.env, KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE: '', KEYCLOAK_PROFILE_ADMIN_TOKEN: f.token });
  assert.equal(result.result, 'changes-planned');
  f.redirect();
  await assert.rejects(run(['--apply'], f.env), /no redirect was followed/);
  assert.equal(f.calls.some(call => call.method === 'PUT'), false);
});

test('reports a permission failure without printing bearer token, response body or stack trace', async t => {
  const f = await fixture(t); f.reject(403);
  const result = await cli(['--apply'], f.env);
  assert.equal(result.status, 1); assert.match(result.stderr, /HTTP 403/);
  assert.equal((result.stdout + result.stderr).includes(f.token), false);
  assert.equal((result.stdout + result.stderr).includes('sensitive'), false);
  assert.equal(result.stderr.includes('\n    at '), false);
  assert.equal(f.calls.some(call => call.method === 'PUT'), false);
});
