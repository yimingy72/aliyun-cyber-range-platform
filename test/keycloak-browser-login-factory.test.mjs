import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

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
