import { optionalLearnerProfile, run } from '../scripts/dev/configure-keycloak-user-profile.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os, { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test, { describe } from 'node:test';

describe('keycloak-browser-login-factory', () => {
const browserLoginJava = fs.readFileSync(
  new URL('../infra/keycloak/browser-login/src/PlatformBrowserLoginFactory.java', import.meta.url),
  'utf8',
);

test('PlatformBrowserLoginFactory pins HttpClient to HTTP/1.1 to avoid Upgrade: h2c on internal API calls', () => {
  assert.match(
    browserLoginJava,
    /HttpClient\.newBuilder\(\)[\s\S]*?\.version\(HttpClient\.Version\.HTTP_1_1\)/,
  );
});

test('PlatformBrowserLoginFactory sets MediaType.APPLICATION_JSON and JSON body on DirectoryUnavailable lookup errors', () => {
  assert.match(browserLoginJava, /import jakarta\.ws\.rs\.core\.MediaType;/);
  assert.match(
    browserLoginJava,
    /catch\s*\(DirectoryUnavailable\s+error\)\s*\{[\s\S]*?Response\.status\(error\.status\)[\s\S]*?\.type\(MediaType\.APPLICATION_JSON\)[\s\S]*?\.entity\(/,
  );
});
});

describe('keycloak-login-theme', () => {
const template = fs.readFileSync(
  new URL('../infra/keycloak/themes/cyber-range/login/template.ftl', import.meta.url),
  'utf8',
);

const loginTemplate = fs.readFileSync(
  new URL('../infra/keycloak/themes/cyber-range/login/login.ftl', import.meta.url),
  'utf8',
);

const stylesheet = fs.readFileSync(
  new URL('../infra/keycloak/themes/cyber-range/login/resources/css/styles.css', import.meta.url),
  'utf8',
);

const platformMark = new URL('../apps/web/public/brand/platform-mark.svg', import.meta.url);

const themeMark = new URL(
  '../infra/keycloak/themes/cyber-range/login/resources/img/platform-mark.svg',
  import.meta.url,
);

test('packages the canonical platform mark inside the Keycloak login theme', () => {
  assert.ok(fs.existsSync(themeMark), 'Keycloak theme should package its own platform mark');
  assert.equal(fs.readFileSync(themeMark, 'utf8'), fs.readFileSync(platformMark, 'utf8'));
  assert.match(template, /src="\$\{url\.resourcesPath\}\/img\/platform-mark\.svg"/);
  assert.doesNotMatch(template, /(localhost:3000|https?:\/\/|data:image)/);
});

test('keeps the Keycloak title and credential form semantics inside the login card', () => {
  assert.match(template, /class="cr-login-card"/);
  assert.doesNotMatch(template, /平台账号认证|使用平台账号继续/);
  assert.match(template, /<#nested "header">/);
  assert.match(template, /<#nested "form">/);
  assert.match(loginTemplate, /name="username"/);
  assert.match(loginTemplate, /name="password"/);
  assert.match(loginTemplate, /autocomplete="username"/);
  assert.match(loginTemplate, /autocomplete="current-password"/);
  assert.match(loginTemplate, /id="kc-login"[^>]*type="submit"/);
  assert.match(loginTemplate, /messagesPerField\.existsError\('username','password'\)/);
  assert.match(loginTemplate, /<dialog[^>]+id="platform-class-dialog"/);
});

test('uses the blue workbench login treatment instead of the retired green gradient', () => {
  assert.match(stylesheet, /\.cr-login-shell\s*\{[^}]*background: #f5f7fb/s);
  assert.match(stylesheet, /\.cr-login-card\s*\{[^}]*border-radius: 6px;[^}]*background: #ffffff/s);
  assert.match(stylesheet, /\.cr-form-input\s*\{[^}]*border-radius: 6px;/s);
  assert.match(stylesheet, /\.cr-login-button\s*\{[^}]*border-radius: 6px;[^}]*background: #1d56a7;/s);
  assert.match(stylesheet, /\.cr-form-input:focus[\s\S]*border-color: #1d56a7;/);
  assert.match(stylesheet, /\.cr-login-copy\s*\{[^}]*text-align: start;/s);
  assert.match(stylesheet, /\.cr-login-info\s*\{[^}]*text-align: start;/s);
  assert.doesNotMatch(stylesheet, /linear-gradient\(|#214d46|#183230|border-radius: 24px|border-radius: 14px/);
});

test('defaults Keycloak login theme to kontur-paper and supports query passthrough', () => {
  const themeScript = fs.readFileSync(
    new URL('../infra/keycloak/themes/cyber-range/login/resources/js/platform-theme.js', import.meta.url),
    'utf8',
  );
  assert.match(template, /data-platform-theme="kontur-paper"/);
  assert.match(themeScript, /'kontur-paper',\s*'data-dense',\s*'cel'/);
  assert.match(themeScript, /supported\.includes\(saved\)\s*\?\s*saved\s*:\s*'kontur-paper'/);
  assert.match(stylesheet, /html\[data-platform-theme="kontur-paper"\]/);

  const runScript = (search, savedValue = null) => {
    const store = new Map(savedValue === null ? [] : [['range-platform-theme', savedValue]]);
    const root = { dataset: { platformTheme: 'kontur-paper' } };
    const localStorage = {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)); },
    };
    new Function('location', 'localStorage', 'document', themeScript)(
      { search },
      localStorage,
      { documentElement: root },
    );
    return { theme: root.dataset.platformTheme, saved: localStorage.getItem('range-platform-theme') };
  };

  assert.deepEqual(runScript(''), { theme: 'kontur-paper', saved: null });
  assert.deepEqual(runScript('', 'classic'), { theme: 'kontur-paper', saved: 'classic' });
  assert.deepEqual(runScript('', 'data-dense'), { theme: 'data-dense', saved: 'data-dense' });
  assert.deepEqual(runScript('', 'cel'), { theme: 'cel', saved: 'cel' });
  assert.deepEqual(runScript('?platform_theme=data-dense'), { theme: 'data-dense', saved: 'data-dense' });
  assert.deepEqual(runScript('?platform_theme=cel'), { theme: 'cel', saved: 'cel' });
  assert.deepEqual(runScript('?platform_theme=kontur-paper'), { theme: 'kontur-paper', saved: null });
  assert.deepEqual(runScript('?platform_theme=kontur-paper', 'cel'), { theme: 'kontur-paper', saved: 'kontur-paper' });
  assert.deepEqual(runScript('?platform_theme=classic'), { theme: 'kontur-paper', saved: null });
});
});

describe('keycloak-realm-config', () => {
const realmConfig = JSON.parse(
  fs.readFileSync(new URL('../infra/keycloak/realm-cyber-range.json', import.meta.url), 'utf8'),
);

const bootstrapScript = fs.readFileSync(
  new URL('../scripts/dev/bootstrap-keycloak.sh', import.meta.url),
  'utf8',
);

const imageDeploymentCompose = fs.readFileSync(
  new URL('../deploy/current-system/docker-compose.images.yml', import.meta.url),
  'utf8',
);

function getClient(clientId) {
  return realmConfig.clients.find((client) => client.clientId === clientId);
}

function getMapper(client, mapperName) {
  return client?.protocolMappers?.find((mapper) => mapper.name === mapperName);
}

function getKeycloakBootstrapBlock(composeSource) {
  const start = composeSource.indexOf('  keycloak-bootstrap:');
  const end = composeSource.indexOf('\n  api:', start);

  return start === -1 || end === -1 ? '' : composeSource.slice(start, end);
}

test('platform-web emits username and realm roles without relying on missing built-in client scopes', () => {
  const platformWeb = getClient('platform-web');

  assert.ok(platformWeb, 'platform-web client should exist');
  assert.equal(platformWeb.defaultClientScopes, undefined);
  assert.ok(getMapper(platformWeb, 'sub-direct'));
  assert.ok(getMapper(platformWeb, 'preferred-username-direct'));
  assert.ok(getMapper(platformWeb, 'realm-roles-direct'));
});

test('platform-web permits only the exact loopback login callback and logout routes', () => {
  const platformWeb = getClient('platform-web');

  assert.ok(platformWeb, 'platform-web client should exist');
  assert.deepEqual(platformWeb.redirectUris, [
    'http://localhost:3000/admin/callback', 'http://127.0.0.1:3000/admin/callback',
  ]);
  assert.deepEqual(platformWeb.webOrigins, ['http://localhost:3000', 'http://127.0.0.1:3000']);
  assert.equal(platformWeb.attributes['post.logout.redirect.uris'],
    'http://localhost:3000/admin/login##http://127.0.0.1:3000/admin/login');
  assert.equal(platformWeb.attributes['pkce.code.challenge.method'], 'S256');
  assert.equal(platformWeb.publicClient, true);
  assert.equal(platformWeb.standardFlowEnabled, true);
  assert.equal(platformWeb.directAccessGrantsEnabled, false);
});

function bootstrapWebClient(webPublicUrl) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'keycloak-bootstrap-test-'));
  const commandLog = path.join(directory, 'commands.jsonl');
  const mockAdmin = path.join(directory, 'kcadm');
  const script = path.join(directory, 'bootstrap.sh');
  fs.writeFileSync(mockAdmin, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.KEYCLOAK_TEST_COMMAND_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'get') {
  if (args[1] === 'users') console.log(JSON.stringify([{ id: 'fixture-admin' }]));
  else if (args[1] === 'clients') {
    const client = args.find(value => value.startsWith('clientId='))?.slice(9);
    console.log(JSON.stringify([{ id: client }]));
  } else if (args[1].endsWith('/management/permissions')) {
    console.log(JSON.stringify({ 'token-exchange': 'fixture-permission' }));
  } else console.log('[]');
}
`, { mode: 0o700 });
  fs.writeFileSync(script, bootstrapScript.replaceAll('/opt/keycloak/bin/kcadm.sh', mockAdmin));
  try {
    const result = spawnSync('sh', [script], {
      env: {
        PATH: process.env.PATH,
        WEB_PUBLIC_URL: webPublicUrl,
        KEYCLOAK_TEST_COMMAND_LOG: commandLog,
      },
      encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const commands = fs.readFileSync(commandLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const update = commands.find(args => args[0] === 'update' && args[1] === 'clients/platform-web');
    assert.ok(update, 'bootstrap must update platform-web');
    const parameter = name => update.find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
    return {
      redirectUris: JSON.parse(parameter('redirectUris')),
      webOrigins: JSON.parse(parameter('webOrigins')),
      postLogoutUris: parameter('attributes."post.logout.redirect.uris"').split('##'),
    };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

for (const [configured, origins] of [
  ['http://localhost:3000', ['http://localhost:3000', 'http://127.0.0.1:3000']],
  ['http://127.0.0.1:3000/', ['http://127.0.0.1:3000', 'http://localhost:3000']],
  ['https://localhost:8443', ['https://localhost:8443', 'https://127.0.0.1:8443']],
  ['http://127.0.0.1', ['http://127.0.0.1', 'http://localhost']],
  ['https://range.example.com', ['https://range.example.com']],
  ['http://203.0.113.10:3000', ['http://203.0.113.10:3000']],
  ['http://localhost.example.com:3000', ['http://localhost.example.com:3000']],
]) {
  test(`bootstrap limits callback, CORS and logout addresses for ${configured}`, () => {
    assert.deepEqual(bootstrapWebClient(configured), {
      redirectUris: origins.map(origin => `${origin}/admin/callback`),
      webOrigins: origins,
      postLogoutUris: origins.map(origin => `${origin}/admin/login`),
    });
  });
}

test('image deployment passes the hosted web origin to Keycloak bootstrap', () => {
  const keycloakBootstrapBlock = getKeycloakBootstrapBlock(imageDeploymentCompose);

  assert.ok(keycloakBootstrapBlock, 'image deployment keycloak-bootstrap service should exist');
  assert.match(keycloakBootstrapBlock, /WEB_PUBLIC_URL: \$\{WEB_PUBLIC_URL:-\$\{PLATFORM_PUBLIC_URL:-http:\/\/localhost:3000\}\}/);
});

test('all deployment modes pass the same administrator and OIDC client configuration to bootstrap', () => {
  const composeSources = [
    '../docker-compose.yml',
    '../deploy/current-system/docker-compose.yml',
    '../deploy/current-system/docker-compose.images.yml',
  ].map((file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8'));
  const environments = composeSources.map((source) => {
    const block = getKeycloakBootstrapBlock(source);
    return block.slice(block.indexOf('    environment:'), block.indexOf('    volumes:'));
  });
  assert.equal(environments[1], environments[0]);
  assert.equal(environments[2], environments[0]);
  for (const name of [
    'PLATFORM_ADMIN_USERNAME', 'PLATFORM_ADMIN_PASSWORD',
    'KEYCLOAK_ADMIN_CLIENT_ID', 'KEYCLOAK_ADMIN_CLIENT_SECRET',
    'MCP_OIDC_CLIENT_ID', 'MCP_OIDC_CLIENT_SECRET',
    'MCP_SMOKE_CLIENT_ID', 'MCP_SMOKE_CLIENT_SECRET',
    'MCP_SMOKE_OIDC_CLIENT_ID', 'MCP_SMOKE_OIDC_CLIENT_SECRET',
  ]) {
    assert.match(environments[0], new RegExp(`\\b${name}:`));
  }
  assert.match(composeSources[0], /\.\/scripts\/dev\/bootstrap-keycloak\.sh:\/opt\/keycloak\/bootstrap-keycloak\.sh:ro/);
  for (const source of composeSources.slice(1)) {
    assert.match(source, /\.\.\/\.\.\/scripts\/dev\/bootstrap-keycloak\.sh:\/opt\/keycloak\/bootstrap-keycloak\.sh:ro/);
    assert.match(source, /\.\.\/\.\.\/infra\/keycloak:\/opt\/keycloak\/data\/import:ro/);
  }
});

test('smoke-conf emits username and realm roles without relying on missing built-in client scopes', () => {
  const smokeClient = getClient('smoke-conf');

  assert.ok(smokeClient, 'smoke-conf client should exist');
  assert.equal(smokeClient.defaultClientScopes, undefined);
  assert.ok(getMapper(smokeClient, 'sub-direct'));
  assert.ok(getMapper(smokeClient, 'preferred-username-direct'));
  assert.ok(getMapper(smokeClient, 'realm-roles-direct'));
});

test('platform-api emits the exchanged user subject', () => {
  const platformApi = getClient('platform-api');

  assert.ok(platformApi, 'platform-api client should exist');
  assert.ok(getMapper(platformApi, 'sub-direct'));
});

test('realm access tokens remain valid for seven days', () => {
  assert.equal(realmConfig.accessTokenLifespan, 604800);
  assert.match(bootstrapScript, /accessTokenLifespan=604800/);
});

test('realm enables username editing in both realm configs and bootstrap script', () => {
  const unifiedRealm = JSON.parse(
    fs.readFileSync(new URL('../infra/keycloak-unified/realm-cyber-range.json', import.meta.url), 'utf8'),
  );
  assert.equal(realmConfig.editUsernameAllowed, true);
  assert.equal(unifiedRealm.editUsernameAllowed, true);
  assert.match(bootstrapScript, /editUsernameAllowed=true/);
});

test('bootstrap script resolves the seeded admin by exact username and patches token mappers', () => {
  assert.match(bootstrapScript, /get users -r "\$REALM" -q exact=true -q username="\$username"/);
  assert.match(bootstrapScript, /ensure_preferred_username_mapper "\$PLATFORM_WEB_CLIENT_ID"/);
  assert.match(bootstrapScript, /ensure_realm_roles_mapper "\$PLATFORM_WEB_CLIENT_ID"/);
  assert.match(bootstrapScript, /ensure_subject_mapper "\$PLATFORM_API_CLIENT_ID"/);
});
});

describe('keycloak-user-profile', () => {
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
});
