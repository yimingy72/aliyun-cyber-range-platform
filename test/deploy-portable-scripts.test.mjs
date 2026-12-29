import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const REBIND_SCRIPT = path.join(REPO_ROOT, 'scripts/deploy/rebind-public-url.sh');
const SYNC_KC_SCRIPT = path.join(REPO_ROOT, 'scripts/deploy/sync-keycloak-realm.sh');
const PREFLIGHT_SCRIPT = path.join(REPO_ROOT, 'scripts/deploy/preflight-check.sh');
const TLS_SCRIPT = path.join(REPO_ROOT, 'scripts/openstack/generate-internal-tls.sh');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts/openstack/install-offline-bundle.sh');
const RESTORE_SCRIPT = path.join(REPO_ROOT, 'deploy/current-system/scripts/openstack-restore.sh');

function setupDeploySandbox(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-range-deploy-test-'));
  const writeEnv = (lines, filename = '.env') => {
    const file = path.join(dir, filename);
    fs.writeFileSync(file, `${Array.isArray(lines) ? lines.join('\n') : lines}\n`, { mode: 0o600 });
    return file;
  };
  const writeFakeDocker = (body) => {
    const fakeBin = path.join(dir, 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, 'docker'), body, { mode: 0o755 });
    return { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, COPYFILE_DISABLE: '1' };
  };
  const genTls = (host, san = '') => {
    const tlsDir = path.join(dir, 'tls');
    const args = [TLS_SCRIPT, '--output-dir', tlsDir, '--host', host, '--ca-key-bits', '2048', '--server-key-bits', '2048'];
    if (san) args.push('--san', san);
    const res = spawnSync('bash', args, { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return tlsDir;
  };
  try {
    return fn({ dir, writeEnv, writeFakeDocker, genTls });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function readCaddyExpanded(relPath) {
  const full = path.join(REPO_ROOT, relPath);
  const raw = fs.readFileSync(full, 'utf8');
  const dir = path.dirname(full);
  return raw.replace(/^\s*import\s+(\S+\.inc)\s*$/gm, (_, inc) => fs.readFileSync(path.join(dir, inc), 'utf8'));
}

async function withMockKeycloak(handler, fn) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const runSync = (args = [], extraEnv = {}) => new Promise((resolve) => {
    const env = {
      ...process.env,
      KEYCLOAK_ADMIN_USERNAME: 'kc-admin',
      KEYCLOAK_ADMIN_PASSWORD: 'super-secret-password',
      ...extraEnv,
    };
    if (!Object.hasOwn(extraEnv, 'PLATFORM_AUTH_MODE')) delete env.PLATFORM_AUTH_MODE;
    execFile(
      'bash',
      [SYNC_KC_SCRIPT, '--public-url', 'https://10.20.30.40:8443', '--keycloak-url', `http://127.0.0.1:${port}`, '--realm', 'cyber-range', ...args],
      { encoding: 'utf8', env },
      (error, stdout, stderr) => resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr }),
    );
  });
  try {
    return await fn({ port, runSync });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('all canonical Caddyfiles import Caddyfile.routes.inc, enforce case-insensitive @internal_block, forward hostport, and strip container-proxy credentials', () => {
  const baseCaddy = ['deploy/current-system/Caddyfile', 'deploy/current-system/Caddyfile.direct'];
  const osCaddy = ['deploy/current-system/Caddyfile.openstack', 'deploy/current-system/Caddyfile.openstack.http'];
  const routesInc = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/Caddyfile.routes.inc'), 'utf8');

  for (const rel of [...baseCaddy, ...osCaddy]) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(raw, /^import Caddyfile\.routes\.inc$/m, `${rel} must import shared Caddyfile.routes.inc`);
    const expanded = readCaddyExpanded(rel);
    assert.match(expanded, /header_up X-Forwarded-Host \{http\.request\.hostport\}/);
    assert.match(expanded, /handle \/\.well-known\/oauth-protected-resource\/mcp/);
    const internalBlockIdx = expanded.indexOf('@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)');
    const routeIdx = expanded.indexOf('route {', internalBlockIdx);
    const handleInternalIdx = expanded.indexOf('handle @internal_block', routeIdx);
    const handleApiIdx = expanded.indexOf('handle_path /api/*', routeIdx);
    assert.ok(internalBlockIdx > -1 && routeIdx > internalBlockIdx && handleInternalIdx > routeIdx && handleApiIdx > handleInternalIdx, `${rel} route ordering broken`);
  }

  for (const rel of osCaddy) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(raw, /import cyber_range_openstack_routes/);
  }

  const bootstrapIdx = routesInc.indexOf('path_regexp (?i)^/api/internal/openstack/container-hosts/bootstrap-tls$');
  const osInternalIdx = routesInc.lastIndexOf('@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)');
  assert.ok(bootstrapIdx > -1 && osInternalIdx > bootstrapIdx);
  assert.match(routesInc, /header_up Host \{http\.request\.hostport\}/);
  assert.match(routesInc, /header_up Origin \{args\[0\]\}:\/\/\{http\.request\.hostport\}/);
  assert.doesNotMatch(routesInc, /\{http\.request\.host\}(?!port)/, 'noVNC/Keycloak headers must use hostport, never bare host');
  assert.match(routesInc, /request_header -Authorization/);
  assert.match(routesInc, /header_up -Authorization/);
  assert.match(routesInc, /request_header Cookie `\(\?:[\^]|;\\s\*\)\(\?:cr_cproxy\|cr_vproxy\)=\[\^;\]\*` ""/);
  assert.match(routesInc, /header_up -X-Container-Upstream/);
  assert.match(routesInc, /header_up -X-Container-Owner-Id/);

  const openstackCaddy = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/Caddyfile.openstack'), 'utf8');
  assert.match(openstackCaddy, /\{\$CADDY_HTTPS_PORT:443\}/);
});

test('unified Compose stacks preserve base empty PLATFORM_AUTH_MODE default, pure-Bash Keycloak healthcheck, and OpenStack security invariants', () => {
  const base = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/docker-compose.yml'), 'utf8');
  const kcBlock = base.slice(base.indexOf('  keycloak:'), base.indexOf('  keycloak-bootstrap:'));
  assert.doesNotMatch(kcBlock, /\bgrep\b/, 'keycloak healthcheck must not rely on grep');
  assert.match(kcBlock, /IFS= read -r status <&3/);
  const webBlock = base.slice(base.indexOf('  web:'), base.indexOf('  mcp:'));
  assert.match(webBlock, /OIDC_ISSUER: \$\{OIDC_ISSUER:-\}/);
  assert.match(webBlock, /OIDC_UNIFIED_CLIENT_SECRET: \$\{OIDC_UNIFIED_CLIENT_SECRET:-\}/);
  assert.match(webBlock, /OIDC_TOKEN_ENDPOINT:/);
  assert.match(webBlock, /PLATFORM_AUTH_MODE: \$\{PLATFORM_AUTH_MODE:-\}/, 'base compose web must keep empty PLATFORM_AUTH_MODE default for legacy/39 compatibility');
  assert.match(webBlock, /NEXT_PUBLIC_PLATFORM_AUTH_MODE: \$\{NEXT_PUBLIC_PLATFORM_AUTH_MODE:-\$\{PLATFORM_AUTH_MODE:-\}\}/);
  assert.doesNotMatch(base, /PLATFORM_AUTH_MODE: \$\{PLATFORM_AUTH_MODE:-keycloak\}/, 'base compose must not default PLATFORM_AUTH_MODE to keycloak');
  assert.match(base, /\.\/Caddyfile\.routes\.inc:\/etc\/caddy\/Caddyfile\.routes\.inc:ro/);

  for (const [rel, target] of [
    ['docker-compose.yml', './deploy/current-system/docker-compose.yml'],
    ['deploy/current-system/docker-compose.images.yml', './docker-compose.yml'],
  ]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(content.includes(`file: ${target}`), `${rel} must extend canonical base ${target}`);
  }

  const osCompose = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/docker-compose.openstack.yml'), 'utf8');
  assert.match(osCompose, /\$\{KEYCLOAK_IMPORT_PATH:-\.\.\/\.\.\/infra\/keycloak-unified\}:\/opt\/keycloak\/data\/import:ro/);
  assert.match(osCompose, /PLATFORM_AUTH_MODE: \$\{PLATFORM_AUTH_MODE:-keycloak\}/);
  assert.match(osCompose, /PLATFORM_AUTH_MODE=legacy requires KEYCLOAK_IMPORT_PATH=\.\.\/\.\.\/infra\/keycloak/);
  assert.match(osCompose, /exec \/bin\/sh \/opt\/keycloak\/bootstrap-keycloak\.sh/);
  assert.match(osCompose, /OPENSTACK_VNC_PROXY_REQUIRE_AUTH:\s*\$\{OPENSTACK_VNC_PROXY_REQUIRE_AUTH:-true\}/);
  assert.match(osCompose, /OPENSTACK_REGISTRY_URL:\s*\$\{OPENSTACK_REGISTRY_URL:-\}/);
  const gwBlock = osCompose.slice(osCompose.indexOf('  platform-ingress-gateway:'));
  assert.match(gwBlock, /OPENSTACK_REGISTRY_URL:\s*\$\{OPENSTACK_REGISTRY_URL:-\}/, 'platform-ingress-gateway must receive OPENSTACK_REGISTRY_URL for SSRF guard');
  assert.match(osCompose, /OPENSTACK_PROVIDER_ZIP_PATH:\s*\$\{OPENSTACK_PROVIDER_ZIP_PATH:-\/var\/lib\/cyber-range\/provider-mirror\/registry\.opentofu\.org\/terraform-provider-openstack\/openstack\/terraform-provider-openstack_\$\{OPENSTACK_PROVIDER_VERSION:-3\.5\.1\}_linux_amd64\.zip\}/);
  assert.match(osCompose, /\$\{TLS_CERT_DIR:-\$\{CYBER_RANGE_DATA_DIR:-\/data\/cyber-range\}\/tls\}:\/etc\/caddy\/tls:ro/);
  assert.match(osCompose, /\$\{CADDY_ROUTES_INC:-\.\/Caddyfile\.routes\.inc\}:\/etc\/caddy\/Caddyfile\.routes\.inc:ro/);
  assert.doesNotMatch(osCompose, /TENCENTCLOUD_|MOGONG_|registry:5000/);
});

test('sync-keycloak-realm.sh embedded Python is Python 3.8-3.11 compatible and disables redirects', () => {
  const script = fs.readFileSync(SYNC_KC_SCRIPT, 'utf8');
  assert.match(script, /^WAIT_SECONDS=90$/m);
  const pyMatch = script.match(/build_payload_json \| python3 -c '([\s\S]*?)'\n  else/);
  assert.ok(pyMatch, 'embedded python3 reconciler block should exist');
  const pySource = pyMatch[1];
  for (const m of pySource.matchAll(/f"([^"]*)"/g)) {
    for (const expr of m[1].matchAll(/\{([^}]*)\}/g)) {
      assert.equal(expr[1].includes('\\'), false, `Backslash in f-string breaks Python <3.12: {${expr[1]}}`);
    }
  }
  const pyCheck = spawnSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: pySource, encoding: 'utf8' });
  if (pyCheck.error?.code !== 'ENOENT') assert.equal(pyCheck.status, 0, pyCheck.stderr);
  assert.match(pySource, /class NoRedirect\(urllib\.request\.HTTPRedirectHandler\):/);
  assert.match(pySource, /opener\.open\(r, timeout=10\)/);
  assert.doesNotMatch(pySource, /urllib\.request\.urlopen\(/);
});

test('rebind-public-url.sh rejects invalid/injected URLs, updates .env/ports/Caddyfile safely, and renews leaf TLS cert preserving CA', () => {
  setupDeploySandbox(({ dir, writeEnv, genTls }) => {
    const tlsDir = genTls('10.10.10.1', 'DNS:localhost,IP:127.0.0.1,IP:10.37.129.2');
    const origCaFp = execFileSync('openssl', ['x509', '-in', path.join(tlsDir, 'ca.crt'), '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).trim();
    const customCaddy = path.join(dir, 'Caddyfile.custom');
    fs.writeFileSync(customCaddy, 'https://10.10.10.1:8443 {\n  reverse_proxy 10.10.10.10:8080\n  header_up X-Origin https://10.10.10.100\n}\n');

    const envFile = writeEnv([
      'PLATFORM_PUBLIC_URL="https://10.10.10.1:8443"',
      'CADDY_PUBLIC_HOST=10.10.10.1',
      'CADDY_HTTP_PORT=8080',
      'CADDY_HTTPS_PORT=8443',
      'KEYCLOAK_REALM=cyber-range',
      'KEYCLOAK_HOSTNAME=https://10.10.10.1:8443',
      'WEB_PUBLIC_URL="https://10.10.10.1:8443"',
      'OIDC_ISSUER=https://10.10.10.1:8443/realms/cyber-range',
      'NEXT_PUBLIC_API_BASE_URL=https://10.10.10.1:8443/api',
      'MCP_PUBLIC_URL=https://10.10.10.1:8443/mcp',
      'OPENSTACK_NOVNC_PUBLIC_BASE_URL=https://10.10.10.1:8443/vnc-proxy',
      'OPENSTACK_PORT_MAPPING_PUBLIC_HOST=10.10.10.1',
      'IMAGE_IMPORT_ALLOWED_ORIGINS=https://10.10.10.1:8443,https://10.10.10.10:8443,https://10.10.10.100:8443',
      'CORS_ORIGINS=https://10.10.10.1:8443,https://10.10.10.10:8443',
      'MCP_ALLOWED_HOSTS=mcp:8787,10.10.10.1:8443,10.10.10.10:8443',
      `TLS_CERT_DIR=${tlsDir}`,
      'POSTGRES_PASSWORD=SuperSecretRandomValue123456',
    ]);

    for (const bad of ['https://10.0.0.2;rm -rf /', 'https://10.0.0.2$(whoami)', 'https://10.0.0.2:99999', 'ftp://10.0.0.2', 'https://user:pass@10.0.0.2', 'https://10.0.0.2/subpath', 'https://10.0.0.2\nINJECTED=1']) {
      const badRes = spawnSync('bash', [REBIND_SCRIPT, '--public-url', bad, '--env-file', envFile, '--dry-run'], { encoding: 'utf8' });
      assert.notEqual(badRes.status, 0, `must reject ${JSON.stringify(bad)}`);
    }

    const dry = spawnSync('bash', [REBIND_SCRIPT, '--public-url', 'https://range.school.edu.cn', '--env-file', envFile, '--sync-workspace-ingress', '--dry-run'], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /CADDY_HTTPS_PORT: 8443 -> 443/);
    assert.match(dry.stdout, /IdentityAccountOperation\.issuer/);
    assert.match(dry.stdout, /re-issue leaf .*range\.school\.edu\.cn/);

    // Same-scheme HTTPS rebind preserves custom CADDY_HTTP_PORT=8080 and updates TLS + Caddyfile cleanly
    const run = spawnSync('bash', [REBIND_SCRIPT, '--public-url', 'https://range.school.edu.cn', '--env-file', envFile, '--caddyfile', customCaddy, '--skip-restart', '--skip-keycloak-sync', '--skip-db-sync', '--skip-verify'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('.env.bak.'));
    assert.equal(backups.length, 1);
    assert.equal(fs.statSync(path.join(dir, backups[0])).mode & 0o777, 0o600);

    const updatedEnv = fs.readFileSync(envFile, 'utf8');
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.match(updatedEnv, /^PLATFORM_PUBLIC_URL="https:\/\/range\.school\.edu\.cn"$/m);
    assert.match(updatedEnv, /^CADDY_HTTP_PORT=8080$/m);
    assert.match(updatedEnv, /^CADDY_HTTPS_PORT=443$/m);
    assert.match(updatedEnv, /^NEXT_PUBLIC_API_BASE_URL=\/api$/m);
    assert.match(updatedEnv, /^IMAGE_IMPORT_ALLOWED_ORIGINS=https:\/\/range\.school\.edu\.cn,https:\/\/10\.10\.10\.10:8443,https:\/\/10\.10\.10\.100:8443$/m);
    assert.match(updatedEnv, /^MCP_ALLOWED_HOSTS=mcp:8787,range\.school\.edu\.cn,10\.10\.10\.10:8443$/m);
    assert.match(updatedEnv, /^POSTGRES_PASSWORD=SuperSecretRandomValue123456$/m);

    const updatedCaddy = fs.readFileSync(customCaddy, 'utf8');
    assert.match(updatedCaddy, /^https:\/\/range\.school\.edu\.cn \{$/m);
    assert.match(updatedCaddy, /reverse_proxy 10\.10\.10\.10:8080/);
    assert.match(updatedCaddy, /https:\/\/10\.10\.10\.100/);

    const newCaFp = execFileSync('openssl', ['x509', '-in', path.join(tlsDir, 'ca.crt'), '-noout', '-fingerprint', '-sha256'], { encoding: 'utf8' }).trim();
    assert.equal(newCaFp, origCaFp);
    const newSan = execFileSync('openssl', ['x509', '-in', path.join(tlsDir, 'server.crt'), '-noout', '-ext', 'subjectAltName'], { encoding: 'utf8' });
    for (const pat of [/DNS:range\.school\.edu\.cn/, /DNS:localhost/, /IP Address:127\.0\.0\.1/, /IP Address:10\.37\.129\.2/]) {
      assert.match(newSan, pat);
    }
    assert.equal(fs.statSync(path.join(tlsDir, 'server.key')).mode & 0o777, 0o600);

    // Cross-scheme HTTP <-> HTTPS port switching
    assert.equal(spawnSync('bash', [REBIND_SCRIPT, '--public-url', 'http://10.20.30.40:8088', '--env-file', envFile, '--skip-tls', '--skip-restart', '--skip-keycloak-sync', '--skip-db-sync', '--skip-verify'], { encoding: 'utf8' }).status, 0);
    assert.match(fs.readFileSync(envFile, 'utf8'), /^CADDY_HTTP_PORT=8088$/m);
    assert.equal(spawnSync('bash', [REBIND_SCRIPT, '--public-url', 'https://10.20.30.40:9443', '--env-file', envFile, '--skip-tls', '--skip-restart', '--skip-keycloak-sync', '--skip-db-sync', '--skip-verify'], { encoding: 'utf8' }).status, 0);
    const backHttps = fs.readFileSync(envFile, 'utf8');
    assert.match(backHttps, /^CADDY_HTTP_PORT=80$/m);
    assert.match(backHttps, /^CADDY_HTTPS_PORT=9443$/m);
  });

  // SQL & AES-GCM safety guards in rebind-public-url.sh
  const rebind = fs.readFileSync(REBIND_SCRIPT, 'utf8');
  assert.match(rebind, /old_u\."accountDeletedAt"\s+IS\s+NULL/);
  assert.match(rebind, /t\.tgrelid\s*=\s*to_regclass\('"PlatformUser"'\)/);
  assert.doesNotMatch(rebind, /UPDATE "IdentityAccountOperation" SET "issuer" = \$1 WHERE "issuer" = \$2'/);
  assert.match(rebind, /run_identity_password_reencrypt --dry-run/);
});

test('reencrypt-identity-passwords.mjs re-encrypts AES-GCM AAD cleanly, repairs damaged rows, stays idempotent, and never leaks secrets', async () => {
  const mod = await import(new URL('../scripts/deploy/reencrypt-identity-passwords.mjs', import.meta.url));
  const keyHex = 'ab'.repeat(32);
  const keyBuf = mod.parseEncryptionKey(keyHex);
  const oldIssuer = 'https://localhost:8443/realms/cyber-range';
  const newIssuer = 'https://10.211.55.2:8443/realms/cyber-range';
  const secret = 'SuperSecret!2026#中文';

  const row = { id: 'op-1', targetUserId: 'user-1', issuer: oldIssuer, externalSubject: 'sub-1', credentialVersion: 1, savedEncryptedCredential: null };
  row.savedEncryptedCredential = mod.encryptSavedPassword(keyBuf, mod.savedPasswordContext(row, oldIssuer), secret);
  const damaged = { id: 'op-2', targetUserId: 'user-2', issuer: newIssuer, externalSubject: 'sub-2', credentialVersion: 2, savedEncryptedCredential: null };
  damaged.savedEncryptedCredential = mod.encryptSavedPassword(keyBuf, mod.savedPasswordContext(damaged, oldIssuer), 'Repaired!42');

  const plan = mod.planIdentityOperationReencryption([row, damaged], { oldIssuer, newIssuer, key: keyHex });
  assert.deepEqual(plan.stats, { scanned: 2, updated: 2, reencrypted: 2, repaired: 1, issuerOnly: 0, skipped: 0 });
  assert.equal(mod.decryptSavedPassword(keyBuf, mod.savedPasswordContext(row, newIssuer), plan.updates[0].newSaved), secret);
  assert.throws(() => mod.decryptSavedPassword(keyBuf, mod.savedPasswordContext(row, oldIssuer), plan.updates[0].newSaved));
  assert.equal(mod.decryptSavedPassword(keyBuf, mod.savedPasswordContext(damaged, newIssuer), plan.updates[1].newSaved), 'Repaired!42');

  const second = mod.planIdentityOperationReencryption([
    { ...row, issuer: newIssuer, savedEncryptedCredential: plan.updates[0].newSaved },
    { ...damaged, issuer: newIssuer, savedEncryptedCredential: plan.updates[1].newSaved },
  ], { oldIssuer, newIssuer, key: keyHex });
  assert.equal(second.updates.length, 0);

  let errMsg = '';
  try { mod.planIdentityOperationReencryption([row], { oldIssuer, newIssuer, key: 'cd'.repeat(32) }); } catch (e) { errMsg = String(e?.message ?? e); }
  assert.match(errMsg, /op-1/);
  assert.equal(errMsg.includes(secret) || errMsg.includes(row.savedEncryptedCredential) || errMsg.includes('cd'.repeat(32)), false);

  setupDeploySandbox(({ writeEnv }) => {
    const envFile = writeEnv(`IDENTITY_CREDENTIAL_ENCRYPTION_KEY="${keyHex}"`);
    assert.deepEqual(mod.resolveEncryptionKey({ env: { IDENTITY_CREDENTIAL_ENCRYPTION_KEY: 'cd'.repeat(32) }, envFile }), keyBuf);
  });
  assert.equal(mod.sanitizePostgresUrl('postgresql://u:p@postgres:5432/db?schema=public&sslmode=require'), 'postgresql://u:p@postgres:5432/db?sslmode=require');
  assert.match(mod.buildPgContainerReadSql(), /WHERE issuer IN \(:'old_issuer', :'new_issuer'\)/);
});

test('sync-keycloak-realm.sh reconciles realm, OIDC client URIs, and platform-browser-login SPI idempotently without sending secret', async () => {
  const realmState = { realm: 'cyber-range', editUsernameAllowed: false, loginTheme: 'keycloak', browserFlow: 'browser' };
  const clientState = {
    id: 'bc0e793f-4d21-4c8c-8d49-16d664b2ec50',
    clientId: 'cyber-range',
    publicClient: false,
    directAccessGrantsEnabled: false,
    secret: 'top-secret-never-touch',
    redirectUris: ['https://old.example:8443/admin/callback', 'https://old.example:8443/mcp/oauth/callback'],
    webOrigins: ['https://old.example:8443'],
    attributes: { 'post.logout.redirect.uris': 'https://old.example:8443/admin/login' },
    authenticationFlowBindingOverrides: {},
  };
  const flows = [{ id: 'flow-browser', alias: 'browser' }, { id: 'flow-forms', alias: 'platform browser forms' }];
  let executions = [
    { id: 'exec-forms', flowId: 'flow-forms', level: 0, requirement: 'ALTERNATIVE' },
    { id: 'exec-stock', providerId: 'auth-username-password-form', level: 1, requirement: 'REQUIRED' },
  ];
  const configs = new Map();
  let mutations = 0;
  let secretSent = false;

  await withMockKeycloak((req, res, body) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;
    const json = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (req.method === 'POST' && p === '/realms/master/protocol/openid-connect/token') return json(200, { access_token: 'mock-token' });
    if (req.headers.authorization !== 'Bearer mock-token') { res.writeHead(401); return res.end(); }
    if (p === '/admin/realms/cyber-range' && req.method === 'GET') return json(200, realmState);
    if (p === '/admin/realms/cyber-range' && req.method === 'PUT') { mutations += 1; Object.assign(realmState, JSON.parse(body)); res.writeHead(204); return res.end(); }
    if (p === '/admin/realms/cyber-range/clients' && req.method === 'GET') return json(200, u.searchParams.get('clientId') === 'cyber-range' ? [clientState] : []);
    if (p === `/admin/realms/cyber-range/clients/${clientState.id}` && req.method === 'GET') return json(200, clientState);
    if (p === `/admin/realms/cyber-range/clients/${clientState.id}` && req.method === 'PUT') {
      mutations += 1;
      const parsed = JSON.parse(body);
      if (Object.hasOwn(parsed, 'secret')) secretSent = true;
      Object.assign(clientState, parsed);
      res.writeHead(204); return res.end();
    }
    if (p === '/admin/realms/cyber-range/authentication/authenticator-providers') return json(200, [{ id: 'platform-browser-login' }]);
    if (p === '/admin/realms/cyber-range/authentication/flows') return json(200, flows);
    if (p === '/admin/realms/cyber-range/authentication/flows/flow-forms') return json(200, flows[1]);
    if (p === '/admin/realms/cyber-range/authentication/flows/browser/copy' && req.method === 'POST') {
      mutations += 1; flows.push({ id: 'flow-platform-browser', alias: JSON.parse(body).newName }); res.writeHead(201); return res.end();
    }
    if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser/executions' && req.method === 'GET') return json(200, executions);
    if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser/executions' && req.method === 'PUT') {
      mutations += 1; const parsed = JSON.parse(body); executions = executions.map((e) => (e.id === parsed.id ? { ...e, requirement: parsed.requirement } : e)); res.writeHead(204); return res.end();
    }
    if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser%20forms/executions' && req.method === 'GET') {
      return json(200, executions.filter((e) => e.level === 1).map((e) => ({ ...e, level: 0 })));
    }
    if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser%20forms/executions/execution' && req.method === 'POST') {
      mutations += 1; executions.push({ id: 'exec-platform', providerId: JSON.parse(body).provider, level: 1, requirement: 'DISABLED' }); res.writeHead(201); return res.end();
    }
    if (p === '/admin/realms/cyber-range/authentication/executions/exec-stock' && req.method === 'DELETE') {
      mutations += 1; executions = executions.filter((e) => e.id !== 'exec-stock'); res.writeHead(204); return res.end();
    }
    if (p === '/admin/realms/cyber-range/authentication/executions/exec-platform/config' && req.method === 'POST') {
      mutations += 1; configs.set('cfg-1', JSON.parse(body)); executions = executions.map((e) => (e.id === 'exec-platform' ? { ...e, authenticationConfig: 'cfg-1' } : e)); res.writeHead(201); return res.end();
    }
    if (p === '/admin/realms/cyber-range/authentication/config/cfg-1') return json(200, configs.get('cfg-1'));
    res.writeHead(404); res.end();
  }, async ({ runSync }) => {
    const first = await runSync(['--keep-origin', 'https://backup.school.edu.cn']);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(realmState.editUsernameAllowed, true);
    assert.equal(realmState.loginTheme, 'cyber-range');
    assert.deepEqual(clientState.redirectUris, [
      'https://10.20.30.40:8443/admin/callback',
      'https://backup.school.edu.cn/admin/callback',
      'https://10.20.30.40:8443/mcp/oauth/callback',
      'https://backup.school.edu.cn/mcp/oauth/callback',
    ]);
    assert.equal(clientState.authenticationFlowBindingOverrides.browser, 'flow-platform-browser');
    assert.equal(configs.get('cfg-1')?.config?.['platform-api-url'], 'http://api:3001');
    assert.equal(secretSent, false, 'Must NEVER send client secret');
    const afterFirst = mutations;
    assert.ok(afterFirst > 0);

    const second = await runSync(['--keep-origin', 'https://backup.school.edu.cn'], { PLATFORM_AUTH_MODE: 'keycloak' });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(mutations, afterFirst, 'second run must be 100% idempotent');
  });
});

test('preflight-check.sh flags placeholder secrets & SAN mismatch (including dot-escape regression) and passes clean configs', () => {
  setupDeploySandbox(({ dir, writeEnv, writeFakeDocker, genTls }) => {
    const tlsDir = genTls('10.10.10.10');
    const preflightEnv = writeFakeDocker('#!/bin/sh\ncase "$1" in version) echo "27.5.1";; compose) echo "2.32.4";; buildx) echo "v0.20.0";; esac\n');
    const baseSecrets = [
      'KEYCLOAK_DB_PASSWORD=strong-secret-value-1234',
      'KEYCLOAK_ADMIN_PASSWORD=strong-secret-value-1234',
      'ADMIN_PASSWORD=strong-secret-value-1234',
      'ADMIN_TOKEN=0123456789abcdef0123456789abcdef',
      'PLATFORM_IMAGE_SECRET_KEY=0123456789abcdef0123456789abcdef',
      'KEYCLOAK_ADMIN_CLIENT_SECRET=0123456789abcdef0123456789abcdef',
      'MCP_OIDC_CLIENT_SECRET=0123456789abcdef0123456789abcdef',
    ];

    const badEnv = writeEnv([
      'PLATFORM_PUBLIC_URL=https://192.168.1.99:8443',
      `TLS_CERT_DIR=${tlsDir}`,
      'POSTGRES_PASSWORD=__GENERATE_PASSWORD__',
      ...baseSecrets,
      'OIDC_UNIFIED_CLIENT_SECRET=__GENERATE_HEX_32__',
      'OIDC_MCP_DELEGATION_KEY=__GENERATE_HEX_32__',
      'OIDC_MCP_BROKER_KEY=__GENERATE_HEX_32__',
      'KEYCLOAK_PROVISIONER_CLIENT_SECRET=__GENERATE_HEX_32__',
    ]);
    const badRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', badEnv, '--data-dir', dir], { encoding: 'utf8', env: preflightEnv });
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stdout, /POSTGRES_PASSWORD.*unreplaced template placeholder/);
    assert.match(badRes.stdout, /OIDC_UNIFIED_CLIENT_SECRET.*unreplaced template placeholder/);
    assert.match(badRes.stdout, /SAN does NOT cover target host '192\.168\.1\.99'/);

    const goodEnv = writeEnv([
      'PLATFORM_PUBLIC_URL=https://10.10.10.10:8443',
      'OIDC_ISSUER=https://10.10.10.10:8443/realms/cyber-range',
      'CADDY_HTTP_PORT=18080', 'CADDY_HTTPS_PORT=18443', 'POSTGRES_PORT=15432',
      `TLS_CERT_DIR=${tlsDir}`,
      'POSTGRES_PASSWORD=strong-secret-value-1234',
      ...baseSecrets,
      'CLOUD_CREDENTIALS_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    ]);
    const goodRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', goodEnv, '--data-dir', dir, '--min-disk-gb', '1', '--min-ram-mb', '512'], { encoding: 'utf8', env: preflightEnv });
    assert.equal(goodRes.status, 0, `${goodRes.stdout}\n${goodRes.stderr}`);
    assert.match(goodRes.stdout, /\[PASS\] TLS certificate SAN covers target host '10\.10\.10\.10'/);

    // Unescaped regex dot regression: 10.10.10.10 cert must NOT cover 10x10x10x10
    fs.writeFileSync(goodEnv, fs.readFileSync(goodEnv, 'utf8').replace('https://10.10.10.10:8443', 'https://10x10x10x10:8443'), { mode: 0o600 });
    const dotRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', goodEnv, '--data-dir', dir, '--min-disk-gb', '1', '--min-ram-mb', '512'], { encoding: 'utf8', env: preflightEnv });
    assert.notEqual(dotRes.status, 0);
    assert.match(dotRes.stdout, /SAN does NOT cover target host '10x10x10x10'/);
  });
});

test('install-offline-bundle.sh generates .env, custom ports, TLS certs, and thin Caddyfile importing Caddyfile.routes.inc', () => {
  setupDeploySandbox(({ dir }) => {
    const bundleDir = path.join(dir, 'bundle');
    const dataDir = path.join(dir, 'data');
    const deployDir = path.join(dir, 'deploy');
    const providerRel = 'provider-mirror/registry.opentofu.org/terraform-provider-openstack/openstack/terraform-provider-openstack_3.5.1_linux_amd64.zip';
    const providerSha = 'e31fae8fcdef7df26dd64a079f2436f67c53bf879b8ad53f324ec8251879267b';

    for (const sub of ['images', 'scripts/lib', 'templates', path.dirname(providerRel)]) {
      fs.mkdirSync(path.join(bundleDir, sub), { recursive: true });
    }
    fs.copyFileSync(TLS_SCRIPT, path.join(bundleDir, 'scripts/generate-internal-tls.sh'));
    fs.chmodSync(path.join(bundleDir, 'scripts/generate-internal-tls.sh'), 0o755);
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts/lib/common.sh'), path.join(bundleDir, 'scripts/lib/common.sh'));
    fs.copyFileSync(path.join(REPO_ROOT, 'scripts/openstack/.env.openstack.example'), path.join(bundleDir, 'templates/.env.openstack.example'));
    fs.copyFileSync(path.join(REPO_ROOT, 'deploy/current-system/Caddyfile.routes.inc'), path.join(bundleDir, 'templates/Caddyfile.routes.inc'));
    fs.writeFileSync(path.join(bundleDir, 'images/cyber-range-api.tar'), 'dummy-tar');
    fs.writeFileSync(path.join(bundleDir, providerRel), 'dummy-zip');
    fs.writeFileSync(path.join(bundleDir, 'bundle-manifest.json'), JSON.stringify({
      schemaVersion: 1, imageTag: 'openstack-release', keycloakTag: '26.8.2',
      openstackProvider: { version: '3.5.1', sha256: providerSha },
      goldenImage: { mode: 'omitted', sha256: '0'.repeat(64) },
    }, null, 2) + '\n');

    const files = [
      'bundle-manifest.json', 'images/cyber-range-api.tar', providerRel,
      'scripts/generate-internal-tls.sh', 'scripts/lib/common.sh',
      'templates/.env.openstack.example', 'templates/Caddyfile.routes.inc',
    ].sort();
    fs.writeFileSync(path.join(bundleDir, 'SHA256SUMS'), files.map((rel) => {
      const hash = execFileSync('shasum', ['-a', '256', path.join(bundleDir, rel)], { encoding: 'utf8' }).trim().split(/\s+/)[0];
      return `${hash}  ${rel}`;
    }).join('\n') + '\n');

    const httpsRes = spawnSync('bash', [
      INSTALL_SCRIPT, '--bundle-dir', bundleDir, '--data-dir', dataDir, '--deploy-dir', deployDir,
      '--public-host', 'range.internal:8443', '--tls-mode', 'internal-ca', '--swift-enabled', 'true',
      '--non-interactive', '--skip-docker-load', '--skip-seed-push', '--skip-start',
    ], { encoding: 'utf8' });
    assert.equal(httpsRes.status, 0, `${httpsRes.stdout}\n${httpsRes.stderr}`);

    const envContent = fs.readFileSync(path.join(deployDir, '.env'), 'utf8');
    assert.match(envContent, /^PLATFORM_AUTH_MODE=keycloak$/m);
    assert.match(envContent, /^PLATFORM_RBAC_MODE=enforce$/m);
    assert.match(envContent, /^KEYCLOAK_PROVISIONER_CLIENT_ID=keycloak-provisioner$/m);
    assert.match(envContent, /^TEACHING_ATTACHMENT_STORAGE=local$/m);
    assert.match(envContent, /^CADDY_HTTP_PORT=80$/m);
    assert.match(envContent, /^CADDY_HTTPS_PORT=8443$/m);
    assert.match(envContent, /CADDY_OPENSTACK_CONFIG=.*Caddyfile\.internal-tls$/m);
    assert.match(envContent, /CADDY_ROUTES_INC=.*caddy\/Caddyfile\.routes\.inc$/m);

    const renderedHttps = fs.readFileSync(path.join(dataDir, 'caddy/Caddyfile.internal-tls'), 'utf8');
    assert.match(renderedHttps, /^import Caddyfile\.routes\.inc$/m);
    assert.match(renderedHttps, /tls \/etc\/caddy\/tls\/fullchain\.pem \/etc\/caddy\/tls\/server\.key/);
    assert.match(renderedHttps, /import cyber_range_openstack_routes/);
    assert.ok(fs.existsSync(path.join(dataDir, 'caddy/Caddyfile.routes.inc')));
    assert.ok(fs.existsSync(path.join(deployDir, 'Caddyfile.routes.inc')));

    // Upgrade idempotency: even when .env + Caddyfile are preserved without --force-env, Caddyfile.routes.inc is still refreshed
    fs.writeFileSync(path.join(dataDir, 'caddy/Caddyfile.routes.inc'), '# stale routes\n');
    const upgradeRes = spawnSync('bash', [
      INSTALL_SCRIPT, '--bundle-dir', bundleDir, '--data-dir', dataDir, '--deploy-dir', deployDir,
      '--public-host', 'range.internal:8443', '--tls-mode', 'internal-ca',
      '--non-interactive', '--skip-docker-load', '--skip-seed-push', '--skip-start',
    ], { encoding: 'utf8' });
    assert.equal(upgradeRes.status, 0, `${upgradeRes.stdout}\n${upgradeRes.stderr}`);
    assert.match(fs.readFileSync(path.join(dataDir, 'caddy/Caddyfile.routes.inc'), 'utf8'), /cyber_range_openstack_routes/);

    // Refuse pre-existing directory collision at Caddyfile.routes.inc
    const badDeploy = path.join(dir, 'deploy-dir-collision');
    fs.mkdirSync(path.join(badDeploy, 'Caddyfile.routes.inc'), { recursive: true });
    const dirErrRes = spawnSync('bash', [
      INSTALL_SCRIPT, '--bundle-dir', bundleDir, '--data-dir', dataDir, '--deploy-dir', badDeploy,
      '--public-host', 'range.internal:8443', '--tls-mode', 'internal-ca',
      '--non-interactive', '--skip-docker-load', '--skip-seed-push', '--skip-start',
    ], { encoding: 'utf8' });
    assert.notEqual(dirErrRes.status, 0);
    assert.match(dirErrRes.stderr, /existing directory/);

    const httpDeploy = path.join(dir, 'deploy-http');
    const httpRes = spawnSync('bash', [
      INSTALL_SCRIPT, '--bundle-dir', bundleDir, '--data-dir', dataDir, '--deploy-dir', httpDeploy,
      '--public-host', '10.37.129.105:8080', '--tls-mode', 'http-lab',
      '--non-interactive', '--skip-docker-load', '--skip-seed-push', '--skip-start',
    ], { encoding: 'utf8' });
    assert.equal(httpRes.status, 0, `${httpRes.stdout}\n${httpRes.stderr}`);
    const httpEnv = fs.readFileSync(path.join(httpDeploy, '.env'), 'utf8');
    assert.match(httpEnv, /^CADDY_HTTP_PORT=8080$/m);
    assert.match(httpEnv, /^CADDY_HTTPS_PORT=443$/m);

    // Offline installer & bundle builder security/bootstrap contracts
    const installerSrc = fs.readFileSync(INSTALL_SCRIPT, 'utf8');
    assert.match(installerSrc, /"scripts\/lib\/common\.sh"/);
    assert.match(installerSrc, /"templates\/Caddyfile\.routes\.inc"/);
    assert.match(installerSrc, /id = 'legacy-admin-admin'/);
    assert.match(installerSrc, /name: "realm-management-roles"[\s\S]*?"claim\.name": "resource_access\.realm-management\.roles"/);
    assert.match(installerSrc, /name: "identity-subject"[\s\S]*?"claim\.name": "sub"/);
    assert.match(installerSrc, /\/protocol-mappers\/models/);
    assert.match(installerSrc, /if \(!putScope\.ok\) throw new Error/);
    assert.match(installerSrc, /if \(!addMapper\.ok\) throw new Error/);
    assert.match(installerSrc, /if \(!grantProvRoles\.ok\) throw new Error/);

    const builder = fs.readFileSync(path.join(REPO_ROOT, 'scripts/openstack/build-offline-bundle.sh'), 'utf8');
    assert.match(builder, /Caddyfile\.routes\.inc/);
    assert.match(builder, /scripts\/lib\/common\.sh/);
    assert.match(builder, /reencrypt-identity-passwords\.mjs/);
  });
});

test('openstack-restore.sh stops platform-ingress-gateway and rolls back postgres + dirs if keycloak-postgres restore fails', () => {
  setupDeploySandbox(({ dir, writeFakeDocker }) => {
    const dataDir = path.join(dir, 'data');
    const backupDir = path.join(dir, 'backup');
    const dockerLog = path.join(dir, 'docker.log');
    fs.mkdirSync(path.join(dataDir, 'opentofu-workspaces'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'opentofu-workspaces/live.txt'), 'pre-restore-live');
    fs.mkdirSync(backupDir, { recursive: true });

    const stageSrc = path.join(dir, 'stage-src');
    fs.mkdirSync(path.join(stageSrc, 'opentofu-workspaces'), { recursive: true });
    fs.writeFileSync(path.join(stageSrc, 'opentofu-workspaces/restored.txt'), 'from-backup');
    execFileSync('tar', ['-C', stageSrc, '-czf', path.join(backupDir, 'opentofu-workspaces.tar.gz'), 'opentofu-workspaces'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    fs.writeFileSync(path.join(backupDir, 'postgres.dump'), 'NEW_PG_DUMP');
    fs.writeFileSync(path.join(backupDir, 'keycloak-postgres.dump'), 'BROKEN_KC_DUMP');
    fs.writeFileSync(path.join(backupDir, 'deployment-manifest.json'), JSON.stringify({ artifacts: { teachingAttachments: false, caddyData: false } }) + '\n');
    const items = ['deployment-manifest.json', 'keycloak-postgres.dump', 'opentofu-workspaces.tar.gz', 'postgres.dump'];
    fs.writeFileSync(path.join(backupDir, 'SHA256SUMS'), items.map((n) => {
      const h = execFileSync('shasum', ['-a', '256', path.join(backupDir, n)], { encoding: 'utf8' }).trim().split(/\s+/)[0];
      return `${h}  ${n}`;
    }).join('\n') + '\n');

    const env = writeFakeDocker(`#!/usr/bin/env bash
LOG="${dockerLog}"
printf "%s\\n" "$*" >> "$LOG"
case "$*" in
  *" ps --status running --services"*) printf "api\\nplatform-ingress-gateway\\npostgres\\n"; exit 0 ;;
  *" pg_dump "*) printf "PRE_RESTORE_PG_SNAPSHOT"; exit 0 ;;
  *" exec -T postgres "*" pg_restore "*) printf "PG_RESTORE_STDIN=%s\\n" "$(cat)" >> "$LOG"; exit 0 ;;
  *" exec -T keycloak-postgres "*" pg_restore "*) cat >/dev/null; exit 1 ;;
esac
exit 0
`);
    const res = spawnSync('bash', [RESTORE_SCRIPT, '--backup', backupDir, '--data-dir', dataDir, '--yes'], { encoding: 'utf8', env });
    assert.notEqual(res.status, 0);
    const log = fs.readFileSync(dockerLog, 'utf8');
    assert.match(log, /stop api platform-ingress-gateway/);
    assert.match(log, /PG_RESTORE_STDIN=NEW_PG_DUMP/);
    assert.match(log, /PG_RESTORE_STDIN=PRE_RESTORE_PG_SNAPSHOT/);
    assert.equal(fs.readFileSync(path.join(dataDir, 'opentofu-workspaces/live.txt'), 'utf8'), 'pre-restore-live');
  });
});
