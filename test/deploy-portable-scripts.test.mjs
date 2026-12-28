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

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyber-range-deploy-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('all Caddyfiles forward X-Forwarded-Host with port to Keycloak and align Caddyfile.openstack vnc-proxy/redirect', () => {
  const caddyFiles = [
    'deploy/Caddyfile',
    'deploy/Caddyfile.direct',
    'deploy/current-system/Caddyfile',
    'deploy/current-system/Caddyfile.direct',
    'deploy/current-system/Caddyfile.openstack',
    'deploy/current-system/Caddyfile.openstack.http',
    'scripts/dev/keycloak-unified-check/Caddyfile',
    'scripts/openstack/install-offline-bundle.sh',
  ];
  for (const rel of caddyFiles) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(
      content,
      /header_up X-Forwarded-Host \{http\.request\.hostport\}/,
      `${rel} must forward X-Forwarded-Host with port to Keycloak`,
    );
  }
  const openstackCaddy = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/Caddyfile.openstack'), 'utf8');
  assert.match(openstackCaddy, /header_up Origin https:\/\/\{http\.request\.hostport\}/);
  assert.match(openstackCaddy, /\{\$CADDY_HTTPS_PORT:443\}/);
});

test('Compose files use pure-Bash Keycloak healthcheck (no grep) and pass OIDC_ISSUER to web', () => {
  for (const rel of ['docker-compose.yml', 'deploy/current-system/docker-compose.yml', 'deploy/current-system/docker-compose.images.yml']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const kcStart = content.indexOf('  keycloak:');
    const kcEnd = content.indexOf('  keycloak-bootstrap:', kcStart);
    const kcBlock = content.slice(kcStart, kcEnd);
    assert.doesNotMatch(kcBlock, /\bgrep\b/, `${rel} keycloak healthcheck must not rely on grep (missing in ubi9-micro)`);
    assert.match(kcBlock, /IFS= read -r status <&3/);

    const webStart = content.indexOf('  web:');
    const webEnd = content.indexOf('  mcp:', webStart);
    const webBlock = content.slice(webStart, webEnd);
    assert.match(webBlock, /OIDC_ISSUER: \$\{OIDC_ISSUER:-\}/, `${rel} web service must receive OIDC_ISSUER for legacy 39 compatibility`);
  }
});

test('sync-keycloak-realm.sh embedded Python is Python 3.8-3.11 compatible (no backslashes inside f-string expressions)', () => {
  const script = fs.readFileSync(SYNC_KC_SCRIPT, 'utf8');
  assert.match(script, /^WAIT_SECONDS=90$/m);
  const pyMatch = script.match(/build_payload_json \| python3 -c '([\s\S]*?)'\n  else/);
  assert.ok(pyMatch, 'embedded python3 reconciler block should exist');
  const pySource = pyMatch[1];
  // Check every f-string expression {...} contains zero backslashes (PEP 701 restriction in Python <3.12)
  for (const m of pySource.matchAll(/f"([^"]*)"/g)) {
    for (const expr of m[1].matchAll(/\{([^}]*)\}/g)) {
      assert.equal(expr[1].includes('\\'), false, `Backslash inside f-string expression breaks Python <3.12: {${expr[1]}}`);
    }
  }
  const pyCheck = spawnSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], {
    input: pySource,
    encoding: 'utf8',
  });
  if (pyCheck.error?.code !== 'ENOENT') {
    assert.equal(pyCheck.status, 0, pyCheck.stderr);
  }
  assert.match(pySource, /class NoRedirect\(urllib\.request\.HTTPRedirectHandler\):/);
  assert.match(pySource, /opener\.open\(r, timeout=10\)/);
  assert.doesNotMatch(pySource, /urllib\.request\.urlopen\(/);
});

test('rebind-public-url.sh rejects shell injection, CRLF, credentials, and invalid URLs', () => {
  withTempDir((tmp) => {
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(envFile, 'PLATFORM_PUBLIC_URL=https://10.0.0.1:8443\n', { mode: 0o600 });

    const badUrls = [
      'https://10.0.0.2;rm -rf /',
      'https://10.0.0.2$(whoami)',
      'https://10.0.0.2:99999',
      'ftp://10.0.0.2',
      'https://user:pass@10.0.0.2',
      'https://10.0.0.2/subpath',
      'https://10.0.0.2\nINJECTED=1',
    ];
    for (const bad of badUrls) {
      const res = spawnSync(
        'bash',
        [REBIND_SCRIPT, '--public-url', bad, '--env-file', envFile, '--dry-run'],
        { encoding: 'utf8' },
      );
      assert.notEqual(res.status, 0, `should reject malformed URL: ${JSON.stringify(bad)}`);
    }
  });
});

test('rebind-public-url.sh backs up .env (0600), updates URLs, and re-issues leaf TLS cert preserving internal CA', () => {
  withTempDir((tmp) => {
    const tlsDir = path.join(tmp, 'tls');
    const envFile = path.join(tmp, '.env');

    // 1. Generate initial internal CA + leaf cert with companion SANs (localhost, 127.0.0.1, 10.37.129.2)
    const genRes = spawnSync(
      'bash',
      [
        TLS_SCRIPT,
        '--output-dir', tlsDir,
        '--host', '10.10.10.1',
        '--san', 'DNS:localhost,IP:127.0.0.1,IP:10.37.129.2',
        '--ca-key-bits', '2048',
        '--server-key-bits', '2048',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(genRes.status, 0, genRes.stderr);

    const origCaFingerprint = execFileSync(
      'openssl',
      ['x509', '-in', path.join(tlsDir, 'ca.crt'), '-noout', '-fingerprint', '-sha256'],
      { encoding: 'utf8' },
    ).trim();

    const customCaddy = path.join(tmp, 'Caddyfile.custom');
    fs.writeFileSync(
      customCaddy,
      [
        'https://10.10.10.1:8443 {',
        '  # peer 10.10.10.10 and 10.10.10.100 must NOT be corrupted',
        '  reverse_proxy 10.10.10.10:8080',
        '  header_up X-Origin https://10.10.10.100',
        '}',
      ].join('\n') + '\n',
    );

    fs.writeFileSync(
      envFile,
      [
        'PLATFORM_PUBLIC_URL="https://10.10.10.1:8443"',
        'CADDY_PUBLIC_HOST=10.10.10.1',
        'CADDY_HTTPS_PORT=8443',
        'KEYCLOAK_REALM=cyber-range',
        'KEYCLOAK_HOSTNAME=https://10.10.10.1:8443',
        'WEB_PUBLIC_URL="https://10.10.10.1:8443"',
        'OIDC_ISSUER=https://10.10.10.1:8443/realms/cyber-range',
        'NEXT_PUBLIC_OIDC_ISSUER=https://10.10.10.1:8443/realms/cyber-range',
        'NEXT_PUBLIC_API_BASE_URL=https://10.10.10.1:8443/api',
        'MCP_PUBLIC_URL=https://10.10.10.1:8443/mcp',
        'OPENSTACK_NOVNC_PUBLIC_BASE_URL=https://10.10.10.1:8443/vnc-proxy',
        'OPENSTACK_PORT_MAPPING_PUBLIC_HOST=10.10.10.1',
        'IMAGE_IMPORT_ALLOWED_ORIGINS=https://10.10.10.1:8443,https://10.10.10.10:8443,https://10.10.10.100:8443',
        'CORS_ORIGINS=https://10.10.10.1:8443,https://10.10.10.10:8443',
        'MCP_ALLOWED_HOSTS=mcp:8787,10.10.10.1:8443,10.10.10.10:8443',
        `TLS_CERT_DIR=${tlsDir}`,
        'POSTGRES_PASSWORD=SuperSecretRandomValue123456',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    // 2. Verify dry-run mutates nothing
    const dryRes = spawnSync(
      'bash',
      [REBIND_SCRIPT, '--public-url', 'https://range.school.edu.cn', '--env-file', envFile, '--sync-workspace-ingress', '--dry-run'],
      { encoding: 'utf8' },
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.match(dryRes.stdout, /PLATFORM_PUBLIC_URL: "https:\/\/10\.10\.10\.1:8443" -> "https:\/\/range\.school\.edu\.cn"/);
    assert.match(dryRes.stdout, /CADDY_HTTPS_PORT: 8443 -> 443/);
    assert.match(dryRes.stdout, /IdentityAccountOperation\.issuer/);
    assert.match(dryRes.stdout, /re-issue leaf .*range\.school\.edu\.cn/);
    assert.match(fs.readFileSync(envFile, 'utf8'), /PLATFORM_PUBLIC_URL="https:\/\/10\.10\.10\.1:8443"/);

    // 3. Execute offline rebind (.env + TLS renewal + custom Caddyfile)
    const runRes = spawnSync(
      'bash',
      [
        REBIND_SCRIPT,
        '--public-url', 'https://range.school.edu.cn',
        '--env-file', envFile,
        '--caddyfile', customCaddy,
        '--skip-restart',
        '--skip-keycloak-sync',
        '--skip-db-sync',
        '--skip-verify',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(runRes.status, 0, runRes.stderr);

    // Check backup file exists with mode 0600
    const backups = fs.readdirSync(tmp).filter((f) => f.startsWith('.env.bak.'));
    assert.equal(backups.length, 1);
    assert.equal(fs.statSync(path.join(tmp, backups[0])).mode & 0o777, 0o600);

    // Check updated .env values, exact token list replacement, port reset to 443, quote & secret preservation
    const updatedEnv = fs.readFileSync(envFile, 'utf8');
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.match(updatedEnv, /^PLATFORM_PUBLIC_URL="https:\/\/range\.school\.edu\.cn"$/m);
    assert.match(updatedEnv, /^WEB_PUBLIC_URL="https:\/\/range\.school\.edu\.cn"$/m);
    assert.match(updatedEnv, /^CADDY_PUBLIC_HOST=range\.school\.edu\.cn$/m);
    assert.match(updatedEnv, /^CADDY_HTTPS_PORT=443$/m);
    assert.match(updatedEnv, /^KEYCLOAK_HOSTNAME=https:\/\/range\.school\.edu\.cn$/m);
    assert.match(updatedEnv, /^OIDC_ISSUER=https:\/\/range\.school\.edu\.cn\/realms\/cyber-range$/m);
    assert.match(updatedEnv, /^NEXT_PUBLIC_API_BASE_URL=\/api$/m);
    assert.match(updatedEnv, /^MCP_PUBLIC_URL=https:\/\/range\.school\.edu\.cn\/mcp$/m);
    assert.match(updatedEnv, /^OPENSTACK_NOVNC_PUBLIC_BASE_URL=https:\/\/range\.school\.edu\.cn\/vnc-proxy$/m);
    assert.match(updatedEnv, /^OPENSTACK_PORT_MAPPING_PUBLIC_HOST=range\.school\.edu\.cn$/m);
    assert.match(updatedEnv, /^IMAGE_IMPORT_ALLOWED_ORIGINS=https:\/\/range\.school\.edu\.cn,https:\/\/10\.10\.10\.10:8443,https:\/\/10\.10\.10\.100:8443$/m);
    assert.match(updatedEnv, /^CORS_ORIGINS=https:\/\/range\.school\.edu\.cn,https:\/\/10\.10\.10\.10:8443$/m);
    assert.match(updatedEnv, /^MCP_ALLOWED_HOSTS=mcp:8787,range\.school\.edu\.cn,10\.10\.10\.10:8443$/m);
    assert.match(updatedEnv, /^POSTGRES_PASSWORD=SuperSecretRandomValue123456$/m);

    // Check boundary-safe Caddyfile update did not corrupt 10.10.10.10 or 10.10.10.100
    const updatedCaddy = fs.readFileSync(customCaddy, 'utf8');
    assert.match(updatedCaddy, /^https:\/\/range\.school\.edu\.cn \{$/m);
    assert.match(updatedCaddy, /reverse_proxy 10\.10\.10\.10:8080/);
    assert.match(updatedCaddy, /https:\/\/10\.10\.10\.100/);

    // Check CA preserved identically & ALL companion SANs + new SAN exist in leaf cert
    const newCaFingerprint = execFileSync(
      'openssl',
      ['x509', '-in', path.join(tlsDir, 'ca.crt'), '-noout', '-fingerprint', '-sha256'],
      { encoding: 'utf8' },
    ).trim();
    assert.equal(newCaFingerprint, origCaFingerprint, 'Root CA must be preserved across leaf renewal');

    const newSan = execFileSync(
      'openssl',
      ['x509', '-in', path.join(tlsDir, 'server.crt'), '-noout', '-ext', 'subjectAltName'],
      { encoding: 'utf8' },
    );
    assert.match(newSan, /DNS:range\.school\.edu\.cn/);
    assert.match(newSan, /DNS:localhost/);
    assert.match(newSan, /IP Address:127\.0\.0\.1/);
    assert.match(newSan, /IP Address:10\.37\.129\.2/);
    assert.match(newSan, /IP Address:10\.10\.10\.1/);
    assert.equal(fs.statSync(path.join(tlsDir, 'server.key')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(tlsDir, 'ca.key')).mode & 0o777, 0o600);
  });
});

test('sync-keycloak-realm.sh reconciles realm & client URIs idempotently without touching client secrets', async () => {
  const realmState = {
    realm: 'cyber-range',
    editUsernameAllowed: false,
    loginTheme: 'keycloak',
  };
  const clientState = {
    id: 'client-uuid-1',
    clientId: 'cyber-range',
    secret: 'do-not-touch-secret',
    redirectUris: [
      'https://old.example:8443/admin/callback',
      'https://old.example:8443/mcp/oauth/callback',
    ],
    webOrigins: ['https://old.example:8443'],
    attributes: {
      'post.logout.redirect.uris': 'https://old.example:8443/admin/login',
    },
  };
  let realmPutCount = 0;
  let clientPutCount = 0;
  let clientPutHadSecret = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && req.url === '/realms/master/protocol/openid-connect/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'mock-admin-token' }));
        return;
      }
      if (req.headers.authorization !== 'Bearer mock-admin-token') {
        res.writeHead(401);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url === '/admin/realms/cyber-range') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(realmState));
        return;
      }
      if (req.method === 'PUT' && req.url === '/admin/realms/cyber-range') {
        realmPutCount += 1;
        Object.assign(realmState, JSON.parse(body));
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/admin/realms/cyber-range/clients?')) {
        const u = new URL(req.url, 'http://127.0.0.1');
        const cid = u.searchParams.get('clientId');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(cid === 'cyber-range' ? [clientState] : []));
        return;
      }
      if (req.method === 'GET' && req.url === '/admin/realms/cyber-range/clients/client-uuid-1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(clientState));
        return;
      }
      if (req.method === 'PUT' && req.url === '/admin/realms/cyber-range/clients/client-uuid-1') {
        clientPutCount += 1;
        const parsed = JSON.parse(body);
        if (Object.hasOwn(parsed, 'secret')) clientPutHadSecret = true;
        clientState.redirectUris = parsed.redirectUris;
        clientState.webOrigins = parsed.webOrigins;
        clientState.attributes = parsed.attributes;
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const runSync = () =>
      new Promise((resolve) => {
        execFile(
          'bash',
          [
            SYNC_KC_SCRIPT,
            '--public-url', 'https://10.20.30.40:8443',
            '--keep-origin', 'https://backup.school.edu.cn',
            '--keycloak-url', `http://127.0.0.1:${port}`,
            '--realm', 'cyber-range',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              KEYCLOAK_ADMIN_USERNAME: 'kc-admin',
              KEYCLOAK_ADMIN_PASSWORD: 'super-secret-password',
            },
          },
          (error, stdout, stderr) => {
            resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
          },
        );
      });

    const first = await runSync();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(realmState.editUsernameAllowed, true);
    assert.equal(realmState.loginTheme, 'cyber-range');
    assert.deepEqual(clientState.redirectUris, [
      'https://10.20.30.40:8443/admin/callback',
      'https://backup.school.edu.cn/admin/callback',
      'https://10.20.30.40:8443/mcp/oauth/callback',
      'https://backup.school.edu.cn/mcp/oauth/callback',
    ]);
    assert.deepEqual(clientState.webOrigins, [
      'https://10.20.30.40:8443',
      'https://backup.school.edu.cn',
    ]);
    assert.equal(
      clientState.attributes['post.logout.redirect.uris'],
      'https://10.20.30.40:8443/admin/login##https://backup.school.edu.cn/admin/login',
    );
    assert.equal(clientPutHadSecret, false, 'Must NEVER send or overwrite client secret');
    assert.equal(realmPutCount, 1);
    assert.equal(clientPutCount, 1);

    // Second run must be a 100% idempotent no-op (no additional PUTs)
    const second = await runSync();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(realmPutCount, 1);
    assert.equal(clientPutCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('preflight-check.sh flags placeholder secrets & SAN mismatch and passes clean configs', () => {
  withTempDir((tmp) => {
    const tlsDir = path.join(tmp, 'tls');
    const envFile = path.join(tmp, '.env');
    const fakeBin = path.join(tmp, 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, 'docker'),
      [
        '#!/bin/sh',
        'case "$1" in',
        '  version) echo "27.5.1" ;;',
        '  compose) echo "2.32.4" ;;',
        '  buildx) echo "github.com/docker/buildx v0.20.0" ;;',
        '  ps) exit 0 ;;',
        '  *) exit 0 ;;',
        'esac',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const preflightEnv = { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` };

    const genRes = spawnSync(
      'bash',
      [TLS_SCRIPT, '--output-dir', tlsDir, '--host', '10.10.10.10', '--ca-key-bits', '2048', '--server-key-bits', '2048'],
      { encoding: 'utf8' },
    );
    assert.equal(genRes.status, 0, genRes.stderr);

    // Bad env: placeholder secret + SAN mismatch
    fs.writeFileSync(
      envFile,
      [
        'PLATFORM_PUBLIC_URL=https://192.168.1.99:8443',
        `TLS_CERT_DIR=${tlsDir}`,
        'POSTGRES_PASSWORD=__GENERATE_PASSWORD__',
        'KEYCLOAK_DB_PASSWORD=strong-secret-value-1234',
        'KEYCLOAK_ADMIN_PASSWORD=strong-secret-value-1234',
        'ADMIN_PASSWORD=strong-secret-value-1234',
        'ADMIN_TOKEN=0123456789abcdef0123456789abcdef',
        'PLATFORM_IMAGE_SECRET_KEY=0123456789abcdef0123456789abcdef',
        'KEYCLOAK_ADMIN_CLIENT_SECRET=0123456789abcdef0123456789abcdef',
        'MCP_OIDC_CLIENT_SECRET=0123456789abcdef0123456789abcdef',
        'OIDC_UNIFIED_CLIENT_SECRET=__GENERATE_HEX_32__',
        'OIDC_MCP_DELEGATION_KEY=__GENERATE_HEX_32__',
        'OIDC_MCP_BROKER_KEY=__GENERATE_HEX_32__',
        'KEYCLOAK_PROVISIONER_CLIENT_SECRET=__GENERATE_HEX_32__',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const badRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', envFile, '--data-dir', tmp], {
      encoding: 'utf8',
      env: preflightEnv,
    });
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stdout, /POSTGRES_PASSWORD.*unreplaced template placeholder/);
    assert.match(badRes.stdout, /OIDC_UNIFIED_CLIENT_SECRET.*unreplaced template placeholder/);
    assert.match(badRes.stdout, /OIDC_MCP_DELEGATION_KEY.*unreplaced template placeholder/);
    assert.match(badRes.stdout, /OIDC_MCP_BROKER_KEY.*unreplaced template placeholder/);
    assert.match(badRes.stdout, /KEYCLOAK_PROVISIONER_CLIENT_SECRET.*unreplaced template placeholder/);
    assert.match(badRes.stdout, /SAN does NOT cover target host '192\.168\.1\.99'/);

    // Good env matching cert SAN and valid secrets
    fs.writeFileSync(
      envFile,
      [
        'PLATFORM_PUBLIC_URL=https://10.10.10.10:8443',
        'OIDC_ISSUER=https://10.10.10.10:8443/realms/cyber-range',
        'CADDY_HTTP_PORT=18080',
        'CADDY_HTTPS_PORT=18443',
        'POSTGRES_PORT=15432',
        `TLS_CERT_DIR=${tlsDir}`,
        'POSTGRES_PASSWORD=strong-secret-value-1234',
        'KEYCLOAK_DB_PASSWORD=strong-secret-value-1234',
        'KEYCLOAK_ADMIN_PASSWORD=strong-secret-value-1234',
        'ADMIN_PASSWORD=strong-secret-value-1234',
        'ADMIN_TOKEN=0123456789abcdef0123456789abcdef',
        'PLATFORM_IMAGE_SECRET_KEY=0123456789abcdef0123456789abcdef',
        'KEYCLOAK_ADMIN_CLIENT_SECRET=0123456789abcdef0123456789abcdef',
        'MCP_OIDC_CLIENT_SECRET=0123456789abcdef0123456789abcdef',
        'CLOUD_CREDENTIALS_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const goodRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', envFile, '--data-dir', tmp, '--min-disk-gb', '1', '--min-ram-mb', '512'], {
      encoding: 'utf8',
      env: preflightEnv,
    });
    assert.equal(goodRes.status, 0, `${goodRes.stdout}\n${goodRes.stderr}`);
    assert.match(goodRes.stdout, /\[PASS\] TLS certificate SAN covers target host '10\.10\.10\.10'/);
    assert.match(goodRes.stdout, /0 failure\(s\)/);

    // Trailing slash on PLATFORM_PUBLIC_URL warns cleanly
    fs.writeFileSync(
      envFile,
      fs.readFileSync(envFile, 'utf8').replace('PLATFORM_PUBLIC_URL=https://10.10.10.10:8443', 'PLATFORM_PUBLIC_URL=https://10.10.10.10:8443/'),
      { mode: 0o600 },
    );
    const slashRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', envFile, '--data-dir', tmp, '--min-disk-gb', '1', '--min-ram-mb', '512'], {
      encoding: 'utf8',
      env: preflightEnv,
    });
    assert.equal(slashRes.status, 0, slashRes.stderr);
    assert.match(slashRes.stdout, /\[WARN\] PLATFORM_PUBLIC_URL has a trailing slash/);

    // Unescaped regex dot bug regression: cert for 10.10.10.10 must NOT match 10x10x10x10
    fs.writeFileSync(
      envFile,
      fs.readFileSync(envFile, 'utf8').replace('PLATFORM_PUBLIC_URL=https://10.10.10.10:8443/', 'PLATFORM_PUBLIC_URL=https://10x10x10x10:8443'),
      { mode: 0o600 },
    );
    const dotRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', envFile, '--data-dir', tmp, '--min-disk-gb', '1', '--min-ram-mb', '512'], {
      encoding: 'utf8',
      env: preflightEnv,
    });
    assert.notEqual(dotRes.status, 0);
    assert.match(dotRes.stdout, /SAN does NOT cover target host '10x10x10x10'/);
  });
});

test('install-offline-bundle.sh splits custom port in --public-host cleanly between HTTP and HTTPS ports', () => {
  const installer = fs.readFileSync(path.join(REPO_ROOT, 'scripts/openstack/install-offline-bundle.sh'), 'utf8');
  assert.match(installer, /CADDY_PUBLIC_HOST=\$\{PUBLIC_HOST_ONLY\}/);
  assert.match(installer, /CADDY_HTTP_PORT_VAL="\$\{PUBLIC_PORT:-80\}"/);
  assert.match(installer, /CADDY_HTTPS_PORT_VAL="\$\{PUBLIC_PORT:-443\}"/);
  assert.match(installer, /CADDY_HTTP_PORT=\$\{CADDY_HTTP_PORT_VAL\}/);
  assert.match(installer, /CADDY_HTTPS_PORT=\$\{CADDY_HTTPS_PORT_VAL\}/);
  assert.match(installer, /https:\/\/\$\{PUBLIC_HOST_ONLY\} \{/);
  assert.match(installer, /https_redir_target="https:\/\/\$\{PUBLIC_HOST_ONLY\}:\$\{PUBLIC_PORT\}\{uri\}"/);
});

test('rebind-public-url.sh SQL excludes tombstoned PlatformUser rows, scopes pg_trigger via to_regclass, and re-encrypts IdentityAccountOperation via script instead of bare SQL', () => {
  const rebind = fs.readFileSync(REBIND_SCRIPT, 'utf8');
  assert.match(rebind, /table_schema\s*=\s*current_schema\(\)/);
  assert.match(rebind, /column_name\s*=\s*'accountDeletedAt'/);
  assert.match(rebind, /old_u\."accountDeletedAt"\s+IS\s+NULL/);
  assert.match(rebind, /WHERE "oidcIssuer" = \$2 AND "accountDeletedAt" IS NULL/);
  assert.match(rebind, /t\.tgrelid\s*=\s*to_regclass\('"PlatformUser"'\)/);
  assert.doesNotMatch(rebind, /c\.relname\s*=\s*'PlatformUser'/);
  assert.match(rebind, /UPDATE "LearnerLoginContext" SET "issuer" = \$1 WHERE "issuer" = \$2/);
  // Must NEVER blindly update issuer on encrypted IdentityAccountOperation rows without re-encrypting AES-GCM AAD.
  assert.doesNotMatch(rebind, /UPDATE "IdentityAccountOperation" SET "issuer" = \$1 WHERE "issuer" = \$2'/);
  assert.match(rebind, /REENCRYPT_SCRIPT="\$\{SCRIPT_DIR\}\/reencrypt-identity-passwords\.mjs"/);
  assert.match(rebind, /run_identity_password_reencrypt --dry-run/);
  assert.match(rebind, /WHERE "issuer" = \$2 AND "savedEncryptedCredential" IS NULL/);
});

test('reencrypt-identity-passwords.mjs re-encrypts AES-GCM AAD cleanly, repairs damaged rows, stays idempotent, and rejects bad ciphertexts without leaking secrets', async () => {
  const mod = await import(new URL('../scripts/deploy/reencrypt-identity-passwords.mjs', import.meta.url));
  const keyHex = 'ab'.repeat(32);
  const keyBuf = mod.parseEncryptionKey(keyHex);
  const oldIssuer = 'https://localhost:8443/realms/cyber-range';
  const newIssuer = 'https://10.211.55.2:8443/realms/cyber-range';
  const secret = 'SuperSecret!2026#中文';

  const row = {
    id: 'op-1',
    targetUserId: 'user-1',
    issuer: oldIssuer,
    externalSubject: 'sub-1',
    credentialVersion: 1,
    savedEncryptedCredential: null,
  };
  row.savedEncryptedCredential = mod.encryptSavedPassword(keyBuf, mod.savedPasswordContext(row, oldIssuer), secret);

  const damaged = {
    id: 'op-2',
    targetUserId: 'user-2',
    issuer: newIssuer,
    externalSubject: 'sub-2',
    credentialVersion: 2,
    savedEncryptedCredential: null,
  };
  damaged.savedEncryptedCredential = mod.encryptSavedPassword(keyBuf, mod.savedPasswordContext(damaged, oldIssuer), 'Repaired!42');

  const plan = mod.planIdentityOperationReencryption([row, damaged], { oldIssuer, newIssuer, key: keyHex });
  assert.deepEqual(plan.stats, { scanned: 2, updated: 2, reencrypted: 2, repaired: 1, issuerOnly: 0, skipped: 0 });

  assert.equal(mod.decryptSavedPassword(keyBuf, mod.savedPasswordContext(row, newIssuer), plan.updates[0].newSaved), secret);
  assert.throws(() => mod.decryptSavedPassword(keyBuf, mod.savedPasswordContext(row, oldIssuer), plan.updates[0].newSaved));
  assert.equal(mod.decryptSavedPassword(keyBuf, mod.savedPasswordContext(damaged, newIssuer), plan.updates[1].newSaved), 'Repaired!42');

  // Idempotent on second run
  const migratedRows = [
    { ...row, issuer: newIssuer, savedEncryptedCredential: plan.updates[0].newSaved },
    { ...damaged, issuer: newIssuer, savedEncryptedCredential: plan.updates[1].newSaved },
  ];
  const second = mod.planIdentityOperationReencryption(migratedRows, { oldIssuer, newIssuer, key: keyHex });
  assert.equal(second.updates.length, 0);
  assert.deepEqual(second.stats, { scanned: 2, updated: 0, reencrypted: 0, repaired: 0, issuerOnly: 0, skipped: 2 });

  // Wrong key / corrupted ciphertext throws without leaking plaintext, ciphertext, or key
  const wrongKeyHex = 'cd'.repeat(32);
  let errMsg = '';
  try {
    mod.planIdentityOperationReencryption([row], { oldIssuer, newIssuer, key: wrongKeyHex });
  } catch (err) {
    errMsg = err instanceof Error ? err.message : String(err);
  }
  assert.match(errMsg, /op-1/);
  assert.equal(errMsg.includes(secret), false);
  assert.equal(errMsg.includes(row.savedEncryptedCredential), false);
  assert.equal(errMsg.includes(wrongKeyHex), false);

  // Env-file key loading supports IDENTITY_CREDENTIAL_ENCRYPTION_KEY and prioritizes explicit --env-file over process.env
  withTempDir((tmp) => {
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(envFile, `IDENTITY_CREDENTIAL_ENCRYPTION_KEY="${keyHex}"\n`, { mode: 0o600 });
    assert.deepEqual(mod.resolveEncryptionKey({ env: {}, envFile }), keyBuf);
    assert.deepEqual(
      mod.resolveEncryptionKey({ env: { IDENTITY_CREDENTIAL_ENCRYPTION_KEY: 'cd'.repeat(32) }, envFile }),
      keyBuf,
      'explicit --env-file must take priority over ambient process.env',
    );
  });

  // sanitizePostgresUrl strips Prisma-only query parameters while preserving standard PostgreSQL options
  assert.equal(
    mod.sanitizePostgresUrl('postgresql://postgres:secret@postgres:5432/cyber_range?schema=public&pgbouncer=true&connection_limit=10&pool_timeout=20&socket_timeout=30&statement_cache_size=0&sslmode=require'),
    'postgresql://postgres:secret@postgres:5432/cyber_range?sslmode=require',
  );
  assert.equal(
    mod.sanitizePostgresUrl('postgresql://postgres:secret@postgres:5432/cyber_range?schema=public'),
    'postgresql://postgres:secret@postgres:5432/cyber_range',
  );

  // buildPgContainerReadSql uses psql-quoted variables directly (never transaction-local set_config without BEGIN)
  const readSql = mod.buildPgContainerReadSql();
  assert.match(readSql, /WHERE issuer IN \(:'old_issuer', :'new_issuer'\)/);
  assert.doesNotMatch(readSql, /set_config\(/);

  // Offline bundle builder must package reencrypt-identity-passwords.mjs alongside rebind-public-url.sh
  const bundleBuilder = fs.readFileSync(path.join(REPO_ROOT, 'scripts/openstack/build-offline-bundle.sh'), 'utf8');
  assert.match(bundleBuilder, /REENCRYPT_SCRIPT_SRC="\$\{REPO_ROOT\}\/scripts\/deploy\/reencrypt-identity-passwords\.mjs"/);
  assert.match(bundleBuilder, /install -m 0755 "\$REENCRYPT_SCRIPT_SRC" "\$\{STAGE_BUNDLE\}\/scripts\/reencrypt-identity-passwords\.mjs"/);
});

test('OpenStack intranet defaults enable unified Keycloak mode while preserving base compose legacy compatibility', () => {
  const openstackCompose = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/docker-compose.openstack.yml'), 'utf8');
  assert.match(openstackCompose, /\$\{KEYCLOAK_IMPORT_PATH:-\.\.\/\.\.\/infra\/keycloak-unified\}:\/opt\/keycloak\/data\/import:ro/);
  assert.match(openstackCompose, /PLATFORM_AUTH_MODE: \$\{PLATFORM_AUTH_MODE:-keycloak\}/);
  assert.doesNotMatch(openstackCompose, /KC_HOSTNAME_BACKCHANNEL_DYNAMIC:\s*\$\{KC_HOSTNAME_BACKCHANNEL_DYNAMIC:-true\}/);
  assert.match(openstackCompose, /PLATFORM_AUTH_MODE=legacy requires KEYCLOAK_IMPORT_PATH=\.\.\/\.\.\/infra\/keycloak/);
  assert.match(openstackCompose, /exec \/bin\/sh \/opt\/keycloak\/bootstrap-keycloak\.sh/);

  const baseEnvExample = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/.env.example'), 'utf8');
  assert.match(baseEnvExample, /^NEXT_PUBLIC_OIDC_CLIENT_ID=$/m, 'base .env.example must leave NEXT_PUBLIC_OIDC_CLIENT_ID blank for auto selection');

  for (const rel of ['deploy/current-system/docker-compose.yml', 'deploy/current-system/docker-compose.images.yml']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const apiBlock = content.slice(content.indexOf('  api:'), content.indexOf('  provisioner-worker:'));
    assert.match(apiBlock, /PLATFORM_AUTH_MODE: \$\{PLATFORM_AUTH_MODE:-\}/, `${rel} api must keep empty/legacy default for 39 compatibility`);
    assert.match(apiBlock, /OIDC_UNIFIED_CLIENT_SECRET: \$\{OIDC_UNIFIED_CLIENT_SECRET:-\}/);
    const webBlock = content.slice(content.indexOf('  web:'), content.indexOf('  mcp:'));
    assert.match(webBlock, /OIDC_UNIFIED_CLIENT_SECRET: \$\{OIDC_UNIFIED_CLIENT_SECRET:-\}/);
    assert.match(webBlock, /OIDC_TOKEN_ENDPOINT:/);
  }

  for (const rel of ['scripts/openstack/install-offline-bundle.sh', 'scripts/openstack/.env.openstack.example']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(content, /^PLATFORM_AUTH_MODE=keycloak$/m, `${rel} must default to unified keycloak mode`);
    assert.match(content, /^NEXT_PUBLIC_PLATFORM_AUTH_MODE=keycloak$/m, `${rel} must set web authMode=keycloak`);
    assert.match(content, /^NEXT_PUBLIC_OIDC_CLIENT_ID=cyber-range$/m, `${rel} must default clientId=cyber-range`);
    assert.match(content, /^OIDC_UNIFIED_CLIENT_UUID=bc0e793f-4d21-4c8c-8d49-16d664b2ec50$/m);
    assert.match(content, /^PLATFORM_RBAC_MODE=enforce$/m, `${rel} must default RBAC enforce for learner login`);
    assert.match(content, /^KEYCLOAK_PROVISIONER_CLIENT_ID=keycloak-provisioner$/m, `${rel} must wire keycloak-provisioner client`);
  }

  const installer = fs.readFileSync(path.join(REPO_ROOT, 'scripts/openstack/install-offline-bundle.sh'), 'utf8');
  assert.match(installer, /^KEYCLOAK_HOSTNAME=\$\{KEYCLOAK_ORIGIN\}$/m, 'installer must write full-URL KEYCLOAK_HOSTNAME');
  assert.match(installer, /id = 'legacy-admin-admin'/, 'installer must idempotently bind & activate initial admin on fresh unified boot');
  assert.match(installer, /name: "realm-management-roles"[\s\S]*?"claim\.name": "resource_access\.realm-management\.roles"/, 'keycloak-provisioner must emit resource_access.realm-management.roles');
  assert.match(installer, /name: "identity-subject"[\s\S]*?"claim\.name": "sub"/, 'keycloak-provisioner must emit sub claim');
  assert.match(installer, /\/protocol-mappers\/models/, 'installer must idempotently reconcile keycloak-provisioner protocol mappers');
  assert.match(installer, /if \(!putScope\.ok\) throw new Error/);
  assert.match(installer, /if \(!addMapper\.ok\) throw new Error/);
  assert.match(installer, /if \(!grantProvRoles\.ok\) throw new Error/);
});

test('sync-keycloak-realm.sh idempotently configures platform-browser-login flow in unified keycloak mode without sending secret', async () => {
  const realmState = { realm: 'cyber-range', editUsernameAllowed: true, loginTheme: 'cyber-range', browserFlow: 'browser' };
  const clientState = {
    id: 'bc0e793f-4d21-4c8c-8d49-16d664b2ec50',
    clientId: 'cyber-range',
    publicClient: false,
    directAccessGrantsEnabled: false,
    secret: 'top-secret-never-touch',
    redirectUris: ['https://10.20.30.40:8443/admin/callback'],
    webOrigins: ['https://10.20.30.40:8443'],
    attributes: { 'post.logout.redirect.uris': 'https://10.20.30.40:8443/admin/login' },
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

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const p = u.pathname;
      if (req.method === 'POST' && p === '/realms/master/protocol/openid-connect/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'mock-token' }));
        return;
      }
      if (p === '/admin/realms/cyber-range' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(realmState));
        return;
      }
      if (p === '/admin/realms/cyber-range/clients' && req.method === 'GET') {
        const cid = u.searchParams.get('clientId');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(cid === 'cyber-range' ? [clientState] : []));
        return;
      }
      if (p === `/admin/realms/cyber-range/clients/${clientState.id}` && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(clientState));
        return;
      }
      if (p === `/admin/realms/cyber-range/clients/${clientState.id}` && req.method === 'PUT') {
        mutations += 1;
        const parsed = JSON.parse(body);
        if (Object.hasOwn(parsed, 'secret')) secretSent = true;
        Object.assign(clientState, parsed);
        res.writeHead(204);
        res.end();
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/authenticator-providers' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([{ id: 'platform-browser-login' }]));
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/flows' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(flows));
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/flows/flow-forms' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(flows[1]));
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/flows/browser/copy' && req.method === 'POST') {
        mutations += 1;
        flows.push({ id: 'flow-platform-browser', alias: JSON.parse(body).newName });
        res.writeHead(201);
        res.end();
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser/executions' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(executions));
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser%20forms/executions/execution' && req.method === 'POST') {
        mutations += 1;
        executions.push({ id: 'exec-platform', providerId: JSON.parse(body).provider, level: 1, requirement: 'DISABLED' });
        res.writeHead(201);
        res.end();
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser/executions' && req.method === 'PUT') {
        mutations += 1;
        const parsed = JSON.parse(body);
        executions = executions.map((e) => (e.id === parsed.id ? { ...e, requirement: parsed.requirement } : e));
        res.writeHead(204);
        res.end();
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/flows/platform%20browser%20forms/executions' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(executions.filter((e) => e.level === 1).map((e) => ({ ...e, level: 0 }))));
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/executions/exec-stock' && req.method === 'DELETE') {
        mutations += 1;
        executions = executions.filter((e) => e.id !== 'exec-stock');
        res.writeHead(204);
        res.end();
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/executions/exec-platform/config' && req.method === 'POST') {
        mutations += 1;
        configs.set('cfg-1', JSON.parse(body));
        executions = executions.map((e) => (e.id === 'exec-platform' ? { ...e, authenticationConfig: 'cfg-1' } : e));
        res.writeHead(201);
        res.end();
        return;
      }
      if (p === '/admin/realms/cyber-range/authentication/config/cfg-1' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(configs.get('cfg-1')));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const runSync = (extraEnv = {}) =>
      new Promise((resolve) => {
        const cleanEnv = { ...process.env, ...extraEnv };
        if (!Object.hasOwn(extraEnv, 'PLATFORM_AUTH_MODE')) {
          delete cleanEnv.PLATFORM_AUTH_MODE;
        }
        execFile(
          'bash',
          [
            SYNC_KC_SCRIPT,
            '--public-url', 'https://10.20.30.40:8443',
            '--keycloak-url', `http://127.0.0.1:${port}`,
            '--realm', 'cyber-range',
          ],
          {
            encoding: 'utf8',
            env: {
              ...cleanEnv,
              KEYCLOAK_ADMIN_USERNAME: 'kc-admin',
              KEYCLOAK_ADMIN_PASSWORD: 'super-secret-password',
            },
          },
          (error, stdout, stderr) => {
            resolve({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
          },
        );
      });

    // Explicit legacy override must skip platform-browser-login binding
    const legacySkip = await runSync({ PLATFORM_AUTH_MODE: 'legacy' });
    assert.equal(legacySkip.status, 0, legacySkip.stderr);
    assert.equal(clientState.authenticationFlowBindingOverrides.browser, undefined);
    assert.equal(mutations, 0);

    // Omitted PLATFORM_AUTH_MODE must auto-detect confidential cyber-range + SPI and bind flow
    const first = await runSync();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(clientState.authenticationFlowBindingOverrides.browser, 'flow-platform-browser');
    assert.equal(configs.get('cfg-1')?.config?.['platform-api-url'], 'http://api:3001');
    assert.equal(secretSent, false, 'Must NEVER send client secret during flow binding');
    const mutationsAfterFirst = mutations;
    assert.ok(mutationsAfterFirst > 0);

    // Second run must be a 100% idempotent no-op
    const second = await runSync({ PLATFORM_AUTH_MODE: 'keycloak' });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(mutations, mutationsAfterFirst);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('all 4 Caddyfiles block /api/internal/* and /internal/* case-insensitively and strip container-proxy credentials', () => {
  const allCaddy = [
    'deploy/current-system/Caddyfile',
    'deploy/current-system/Caddyfile.direct',
    'deploy/current-system/Caddyfile.openstack',
    'deploy/current-system/Caddyfile.openstack.http',
  ];
  for (const rel of allCaddy) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const internalBlockIdx = content.indexOf('@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)');
    const routeIdx = content.indexOf('route {');
    const handleInternalIdx = content.indexOf('handle @internal_block');
    const handleApiIdx = content.indexOf('handle_path /api/*');
    assert.ok(internalBlockIdx > -1, `${rel} must define case-insensitive @internal_block`);
    assert.ok(routeIdx > internalBlockIdx, `${rel} must wrap top-level dispatch blocks in route { ... }`);
    assert.ok(handleInternalIdx > routeIdx, `${rel} must place handle @internal_block inside route { ... }`);
    assert.ok(handleApiIdx > handleInternalIdx, `${rel} must evaluate handle @internal_block before handle_path /api/*`);
  }

  for (const rel of ['deploy/current-system/Caddyfile.openstack', 'deploy/current-system/Caddyfile.openstack.http']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const bootstrapIdx = content.indexOf('path_regexp (?i)^/api/internal/openstack/container-hosts/bootstrap-tls$');
    const internalBlockIdx = content.indexOf('@internal_block path_regexp (?i)^/(?:api/)?internal(?:/|$)');
    assert.ok(bootstrapIdx > -1, `${rel} must match @bootstrap_tls case-insensitively`);
    assert.ok(internalBlockIdx > bootstrapIdx, `${rel} must match @bootstrap_tls before @internal_block`);
    assert.match(content, /request_header -Authorization/);
    assert.match(content, /header_up -Authorization/);
    assert.match(content, /request_header Cookie `\(\?:[\^]|;\\s\*\)\(\?:cr_cproxy\|cr_vproxy\)=\[\^;\]\*` ""/);
    assert.match(content, /header_up -X-Container-Upstream/);
    assert.match(content, /header_up -X-Container-Owner-Id/);
  }

  const compose = fs.readFileSync(path.join(REPO_ROOT, 'deploy/current-system/docker-compose.openstack.yml'), 'utf8');
  assert.match(
    compose,
    /OPENSTACK_VNC_PROXY_REQUIRE_AUTH:\s*\$\{OPENSTACK_VNC_PROXY_REQUIRE_AUTH:-true\}/,
  );
  assert.match(
    compose,
    /OPENSTACK_PROVIDER_ZIP_PATH:\s*\$\{OPENSTACK_PROVIDER_ZIP_PATH:-\/var\/lib\/cyber-range\/provider-mirror\/registry\.opentofu\.org\/terraform-provider-openstack\/openstack\/terraform-provider-openstack_\$\{OPENSTACK_PROVIDER_VERSION:-3\.5\.1\}_linux_amd64\.zip\}/,
  );
  assert.match(
    compose,
    /\$\{TLS_CERT_DIR:-\$\{CYBER_RANGE_DATA_DIR:-\/data\/cyber-range\}\/tls\}:\/etc\/caddy\/tls:ro/,
  );
});

test('rebind-public-url.sh maps custom HTTP port to CADDY_HTTP_PORT and resets CADDY_HTTPS_PORT', () => {
  withTempDir((tmp) => {
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      [
        'PLATFORM_PUBLIC_URL=https://10.10.10.1:8443',
        'CADDY_PUBLIC_HOST=10.10.10.1',
        'CADDY_HTTP_PORT=80',
        'CADDY_HTTPS_PORT=8443',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const toHttp = spawnSync(
      'bash',
      [
        REBIND_SCRIPT,
        '--public-url', 'http://10.20.30.40:8080',
        '--env-file', envFile,
        '--skip-tls',
        '--skip-restart',
        '--skip-keycloak-sync',
        '--skip-db-sync',
        '--skip-verify',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(toHttp.status, 0, toHttp.stderr);
    const httpEnv = fs.readFileSync(envFile, 'utf8');
    assert.match(httpEnv, /^CADDY_HTTP_PORT=8080$/m);
    assert.match(httpEnv, /^CADDY_HTTPS_PORT=443$/m);

    const backToHttps = spawnSync(
      'bash',
      [
        REBIND_SCRIPT,
        '--public-url', 'https://10.20.30.40:9443',
        '--env-file', envFile,
        '--skip-tls',
        '--skip-restart',
        '--skip-keycloak-sync',
        '--skip-db-sync',
        '--skip-verify',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(backToHttps.status, 0, backToHttps.stderr);
    const httpsEnv = fs.readFileSync(envFile, 'utf8');
    assert.match(httpsEnv, /^CADDY_HTTP_PORT=80$/m);
    assert.match(httpsEnv, /^CADDY_HTTPS_PORT=9443$/m);
  });
});

test('rebind-public-url.sh preserves opposite custom port on same-scheme IP rebind', () => {
  withTempDir((tmp) => {
    const envFile = path.join(tmp, '.env');
    fs.writeFileSync(
      envFile,
      [
        'PLATFORM_PUBLIC_URL=https://10.10.10.1:8443',
        'CADDY_PUBLIC_HOST=10.10.10.1',
        'CADDY_HTTP_PORT=8080',
        'CADDY_HTTPS_PORT=8443',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const sameScheme = spawnSync(
      'bash',
      [
        REBIND_SCRIPT,
        '--public-url', 'https://10.10.10.2:8443',
        '--env-file', envFile,
        '--skip-tls',
        '--skip-restart',
        '--skip-keycloak-sync',
        '--skip-db-sync',
        '--skip-verify',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(sameScheme.status, 0, sameScheme.stderr);
    const updatedEnv = fs.readFileSync(envFile, 'utf8');
    assert.match(updatedEnv, /^CADDY_PUBLIC_HOST=10\.10\.10\.2$/m);
    assert.match(updatedEnv, /^CADDY_HTTP_PORT=8080$/m, 'same-scheme HTTPS rebind must preserve custom CADDY_HTTP_PORT=8080');
    assert.match(updatedEnv, /^CADDY_HTTPS_PORT=8443$/m);
  });
});

test('install-offline-bundle.sh generates container-side storage paths, provider env vars, CADDY_OPENSTACK_CONFIG, and canonical Caddyfile parity', () => {
  withTempDir((tmp) => {
    const bundleDir = path.join(tmp, 'bundle');
    const dataDir = path.join(tmp, 'data');
    const deployDir = path.join(tmp, 'deploy');
    const providerRel = 'provider-mirror/registry.opentofu.org/terraform-provider-openstack/openstack/terraform-provider-openstack_3.5.1_linux_amd64.zip';
    const providerSha = 'e31fae8fcdef7df26dd64a079f2436f67c53bf879b8ad53f324ec8251879267b';

    fs.mkdirSync(path.join(bundleDir, 'images'), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, 'templates'), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, path.dirname(providerRel)), { recursive: true });

    fs.copyFileSync(TLS_SCRIPT, path.join(bundleDir, 'scripts/generate-internal-tls.sh'));
    fs.chmodSync(path.join(bundleDir, 'scripts/generate-internal-tls.sh'), 0o755);
    fs.copyFileSync(
      path.join(REPO_ROOT, 'scripts/openstack/.env.openstack.example'),
      path.join(bundleDir, 'templates/.env.openstack.example'),
    );
    fs.writeFileSync(path.join(bundleDir, 'images/cyber-range-api.tar'), 'dummy-tar');
    fs.writeFileSync(path.join(bundleDir, providerRel), 'dummy-zip');
    fs.writeFileSync(
      path.join(bundleDir, 'bundle-manifest.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          imageTag: 'openstack-release',
          keycloakTag: '26.8.2',
          openstackProvider: {
            version: '3.5.1',
            sha256: providerSha,
          },
          goldenImage: {
            mode: 'omitted',
            sha256: '0000000000000000000000000000000000000000000000000000000000000000',
          },
        },
        null,
        2,
      ) + '\n',
    );

    const files = [
      'bundle-manifest.json',
      'images/cyber-range-api.tar',
      providerRel,
      'scripts/generate-internal-tls.sh',
      'templates/.env.openstack.example',
    ].sort();
    const sums = files.map((rel) => {
      const hash = execFileSync('shasum', ['-a', '256', path.join(bundleDir, rel)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)[0];
      return `${hash}  ${rel}`;
    });
    fs.writeFileSync(path.join(bundleDir, 'SHA256SUMS'), sums.join('\n') + '\n');

    const installScript = path.join(REPO_ROOT, 'scripts/openstack/install-offline-bundle.sh');

    // 1. HTTPS install with --swift-enabled true & custom port 8443
    const httpsRes = spawnSync(
      'bash',
      [
        installScript,
        '--bundle-dir', bundleDir,
        '--data-dir', dataDir,
        '--deploy-dir', deployDir,
        '--public-host', 'range.internal:8443',
        '--tls-mode', 'internal-ca',
        '--swift-enabled', 'true',
        '--non-interactive',
        '--skip-docker-load',
        '--skip-seed-push',
        '--skip-start',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(httpsRes.status, 0, `${httpsRes.stdout}\n${httpsRes.stderr}`);

    for (const sub of [
      'teaching-attachments',
      'backups',
      'opentofu-workspaces',
      'postgres',
      'keycloak-postgres',
      'caddy-data',
      'caddy-config',
      'tls',
    ]) {
      assert.ok(fs.existsSync(path.join(dataDir, sub)), `installer must create ${sub} host directory`);
    }

    const envContent = fs.readFileSync(path.join(deployDir, '.env'), 'utf8');
    assert.match(envContent, new RegExp(`^OPENSTACK_PROVIDER_MIRROR_HOST_PATH=${dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/provider-mirror$`, 'm'));
    assert.match(envContent, /^OPENSTACK_PROVIDER_VERSION=3\.5\.1$/m);
    assert.match(envContent, new RegExp(`^OPENSTACK_PROVIDER_SHA256=${providerSha}$`, 'm'));
    assert.match(
      envContent,
      /^OPENSTACK_PROVIDER_ZIP_PATH=\/var\/lib\/cyber-range\/provider-mirror\/registry\.opentofu\.org\/terraform-provider-openstack\/openstack\/terraform-provider-openstack_3\.5\.1_linux_amd64\.zip$/m,
    );
    assert.doesNotMatch(envContent, /^OPENTOFU_OPENSTACK_PROVIDER_/m);
    assert.match(envContent, /^TEACHING_ATTACHMENT_STORAGE=local$/m);
    assert.match(envContent, /^TEACHING_ATTACHMENT_LOCAL_ROOT=\/var\/lib\/cyber-range\/teaching-attachments$/m);
    assert.match(envContent, /^PLATFORM_BACKUP_LOCAL_DIR=\/var\/lib\/cyber-range\/backups$/m);
    assert.match(envContent, /^CADDY_HTTP_PORT=80$/m);
    assert.match(envContent, /^CADDY_HTTPS_PORT=8443$/m);
    assert.match(envContent, new RegExp(`^CADDY_OPENSTACK_CONFIG=${dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/caddy/Caddyfile\\.internal-tls$`, 'm'));
    assert.doesNotMatch(envContent, /^CADDY_CONFIG_PATH=/m);

    const renderedHttpsCaddy = fs.readFileSync(path.join(dataDir, 'caddy/Caddyfile.internal-tls'), 'utf8');
    assert.match(renderedHttpsCaddy, /tls \/etc\/caddy\/tls\/fullchain\.pem \/etc\/caddy\/tls\/server\.key/);
    assert.match(renderedHttpsCaddy, /@bootstrap_tls/);
    assert.match(renderedHttpsCaddy, /@internal_block path_regexp \(\?i\)\^\/\(\?:api\/\)\?internal\(\?:\/\|\$\)/);
    assert.match(renderedHttpsCaddy, /handle \/ws\/openstack\/containers\/\*/);
    assert.match(renderedHttpsCaddy, /handle @container_proxy/);
    assert.match(renderedHttpsCaddy, /request_header -Authorization/);
    assert.match(renderedHttpsCaddy, /uri \/internal\/openstack\/vnc-proxy-auth/);
    assert.match(renderedHttpsCaddy, /handle \/api\/admin\/image-imports\/\*/);

    // 2. http-lab install with custom port 8080 must set CADDY_HTTP_PORT=8080 and keep CADDY_HTTPS_PORT=443
    const httpDeployDir = path.join(tmp, 'deploy-http');
    const httpRes = spawnSync(
      'bash',
      [
        installScript,
        '--bundle-dir', bundleDir,
        '--data-dir', dataDir,
        '--deploy-dir', httpDeployDir,
        '--public-host', '10.37.129.105:8080',
        '--tls-mode', 'http-lab',
        '--non-interactive',
        '--skip-docker-load',
        '--skip-seed-push',
        '--skip-start',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(httpRes.status, 0, `${httpRes.stdout}\n${httpRes.stderr}`);
    const httpEnv = fs.readFileSync(path.join(httpDeployDir, '.env'), 'utf8');
    assert.match(httpEnv, /^CADDY_HTTP_PORT=8080$/m);
    assert.match(httpEnv, /^CADDY_HTTPS_PORT=443$/m);
    assert.match(httpEnv, /CADDY_OPENSTACK_CONFIG=.*Caddyfile\.http-lab$/m);
  });
});

test('openstack-restore.sh stops platform-ingress-gateway and rolls back postgres + dirs if keycloak-postgres restore fails', () => {
  withTempDir((tmp) => {
    const dataDir = path.join(tmp, 'data');
    const backupDir = path.join(tmp, 'backup');
    const fakeBin = path.join(tmp, 'bin');
    const dockerLog = path.join(tmp, 'docker.log');

    fs.mkdirSync(path.join(dataDir, 'opentofu-workspaces'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'opentofu-workspaces/live.txt'), 'pre-restore-live');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });

    // Create a valid backup directory with opentofu-workspaces.tar.gz + dumps + SHA256SUMS
    const stageSrc = path.join(tmp, 'stage-src');
    fs.mkdirSync(path.join(stageSrc, 'opentofu-workspaces'), { recursive: true });
    fs.writeFileSync(path.join(stageSrc, 'opentofu-workspaces/restored.txt'), 'from-backup');
    execFileSync('tar', ['-C', stageSrc, '-czf', path.join(backupDir, 'opentofu-workspaces.tar.gz'), 'opentofu-workspaces'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    fs.writeFileSync(path.join(backupDir, 'postgres.dump'), 'NEW_PG_DUMP');
    fs.writeFileSync(path.join(backupDir, 'keycloak-postgres.dump'), 'BROKEN_KC_DUMP');
    fs.writeFileSync(
      path.join(backupDir, 'deployment-manifest.json'),
      JSON.stringify({ artifacts: { teachingAttachments: false, caddyData: false } }) + '\n',
    );
    const items = ['deployment-manifest.json', 'keycloak-postgres.dump', 'opentofu-workspaces.tar.gz', 'postgres.dump'];
    const sums = items.map((name) => {
      const h = execFileSync('shasum', ['-a', '256', path.join(backupDir, name)], { encoding: 'utf8' })
        .trim()
        .split(/\s+/)[0];
      return `${h}  ${name}`;
    });
    fs.writeFileSync(path.join(backupDir, 'SHA256SUMS'), sums.join('\n') + '\n');

    // Fake docker CLI: succeeds on ps/stop/pg_isready/pg_dump/postgres pg_restore, fails on keycloak-postgres pg_restore, logs all calls + stdin
    fs.writeFileSync(
      path.join(fakeBin, 'docker'),
      [
        '#!/usr/bin/env bash',
        `LOG="${dockerLog}"`,
        'printf "%s\\n" "$*" >> "$LOG"',
        'case "$*" in',
        '  *" ps --status running --services"*)',
        '    printf "api\\nplatform-ingress-gateway\\npostgres\\n"',
        '    exit 0',
        '    ;;',
        '  *" stop "*)',
        '    exit 0',
        '    ;;',
        '  *" pg_isready "*)',
        '    exit 0',
        '    ;;',
        '  *" pg_dump "*)',
        '    printf "PRE_RESTORE_PG_SNAPSHOT"',
        '    exit 0',
        '    ;;',
        '  *" exec -T postgres "*" pg_restore "*)',
        '    stdin_val=$(cat)',
        '    printf "PG_RESTORE_STDIN=%s\\n" "$stdin_val" >> "$LOG"',
        '    exit 0',
        '    ;;',
        '  *" exec -T keycloak-postgres "*" pg_restore "*)',
        '    cat >/dev/null',
        '    exit 1',
        '    ;;',
        'esac',
        'exit 0',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );

    const restoreScript = path.join(REPO_ROOT, 'deploy/current-system/scripts/openstack-restore.sh');
    const res = spawnSync(
      'bash',
      [restoreScript, '--backup', backupDir, '--data-dir', dataDir, '--yes'],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}`, COPYFILE_DISABLE: '1' },
      },
    );
    assert.notEqual(res.status, 0, 'restore must fail when keycloak-postgres restore fails');
    assert.ok(fs.existsSync(dockerLog), `expected fake docker to be invoked; stderr=${res.stderr}`);

    const logContent = fs.readFileSync(dockerLog, 'utf8');
    assert.match(logContent, /stop api platform-ingress-gateway/, 'must stop platform-ingress-gateway alongside api');
    assert.match(logContent, /PG_RESTORE_STDIN=NEW_PG_DUMP/);
    assert.match(logContent, /PG_RESTORE_STDIN=PRE_RESTORE_PG_SNAPSHOT/, 'must roll back postgres from pre-restore safety snapshot');
    assert.equal(
      fs.readFileSync(path.join(dataDir, 'opentofu-workspaces/live.txt'), 'utf8'),
      'pre-restore-live',
      'filesystem directory must be rolled back to pre-restore state',
    );
  });
});
