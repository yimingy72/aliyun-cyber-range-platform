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

test('all Caddyfiles forward X-Forwarded-Host with port to Keycloak', () => {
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

    // 1. Generate initial internal CA + leaf cert for 10.10.10.10
    const genRes = spawnSync(
      'bash',
      [TLS_SCRIPT, '--output-dir', tlsDir, '--host', '10.10.10.10', '--ca-key-bits', '2048', '--server-key-bits', '2048'],
      { encoding: 'utf8' },
    );
    assert.equal(genRes.status, 0, genRes.stderr);

    const origCaFingerprint = execFileSync(
      'openssl',
      ['x509', '-in', path.join(tlsDir, 'ca.crt'), '-noout', '-fingerprint', '-sha256'],
      { encoding: 'utf8' },
    ).trim();

    fs.writeFileSync(
      envFile,
      [
        'PLATFORM_PUBLIC_URL=https://10.10.10.10:8443',
        'CADDY_PUBLIC_HOST=10.10.10.10',
        'CADDY_HTTPS_PORT=8443',
        'KEYCLOAK_REALM=cyber-range',
        'KEYCLOAK_HOSTNAME=https://10.10.10.10:8443',
        'WEB_PUBLIC_URL=https://10.10.10.10:8443',
        'OIDC_ISSUER=https://10.10.10.10:8443/realms/cyber-range',
        'NEXT_PUBLIC_OIDC_ISSUER=https://10.10.10.10:8443/realms/cyber-range',
        'NEXT_PUBLIC_API_BASE_URL=https://10.10.10.10:8443/api',
        'MCP_PUBLIC_URL=https://10.10.10.10:8443/mcp',
        'OPENSTACK_NOVNC_PUBLIC_BASE_URL=https://10.10.10.10:8443/vnc-proxy',
        'OPENSTACK_PORT_MAPPING_PUBLIC_HOST=10.10.10.10',
        'IMAGE_IMPORT_ALLOWED_ORIGINS=https://10.10.10.10:8443',
        `TLS_CERT_DIR=${tlsDir}`,
        'POSTGRES_PASSWORD=SuperSecretRandomValue123456',
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    // 2. Verify dry-run mutates nothing
    const dryRes = spawnSync(
      'bash',
      [REBIND_SCRIPT, '--public-url', 'https://192.168.50.99:9443', '--env-file', envFile, '--sync-workspace-ingress', '--dry-run'],
      { encoding: 'utf8' },
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    assert.match(dryRes.stdout, /PLATFORM_PUBLIC_URL: https:\/\/10\.10\.10\.10:8443 -> https:\/\/192\.168\.50\.99:9443/);
    assert.match(dryRes.stdout, /re-issue leaf .*192\.168\.50\.99/);
    assert.match(fs.readFileSync(envFile, 'utf8'), /PLATFORM_PUBLIC_URL=https:\/\/10\.10\.10\.10:8443/);

    // 3. Execute offline rebind (.env + TLS renewal only)
    const runRes = spawnSync(
      'bash',
      [
        REBIND_SCRIPT,
        '--public-url', 'https://192.168.50.99:9443',
        '--env-file', envFile,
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

    // Check updated .env values and secret preservation
    const updatedEnv = fs.readFileSync(envFile, 'utf8');
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.match(updatedEnv, /^PLATFORM_PUBLIC_URL=https:\/\/192\.168\.50\.99:9443$/m);
    assert.match(updatedEnv, /^CADDY_PUBLIC_HOST=192\.168\.50\.99$/m);
    assert.match(updatedEnv, /^CADDY_HTTPS_PORT=9443$/m);
    assert.match(updatedEnv, /^KEYCLOAK_HOSTNAME=https:\/\/192\.168\.50\.99:9443$/m);
    assert.match(updatedEnv, /^OIDC_ISSUER=https:\/\/192\.168\.50\.99:9443\/realms\/cyber-range$/m);
    assert.match(updatedEnv, /^NEXT_PUBLIC_API_BASE_URL=\/api$/m);
    assert.match(updatedEnv, /^MCP_PUBLIC_URL=https:\/\/192\.168\.50\.99:9443\/mcp$/m);
    assert.match(updatedEnv, /^OPENSTACK_NOVNC_PUBLIC_BASE_URL=https:\/\/192\.168\.50\.99:9443\/vnc-proxy$/m);
    assert.match(updatedEnv, /^OPENSTACK_PORT_MAPPING_PUBLIC_HOST=192\.168\.50\.99$/m);
    assert.match(updatedEnv, /^POSTGRES_PASSWORD=SuperSecretRandomValue123456$/m);

    // Check CA preserved identically & leaf cert covers new SAN and verifies against original CA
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
    assert.match(newSan, /IP Address:192\.168\.50\.99/);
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
      ].join('\n') + '\n',
      { mode: 0o600 },
    );

    const badRes = spawnSync('bash', [PREFLIGHT_SCRIPT, '--env-file', envFile, '--data-dir', tmp], {
      encoding: 'utf8',
    });
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stdout, /unreplaced template placeholder/);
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
    });
    assert.equal(goodRes.status, 0, `${goodRes.stdout}\n${goodRes.stderr}`);
    assert.match(goodRes.stdout, /\[PASS\] TLS certificate SAN covers target host '10\.10\.10\.10'/);
    assert.match(goodRes.stdout, /0 failure\(s\)/);
  });
});
