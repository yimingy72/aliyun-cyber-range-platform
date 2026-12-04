'use strict';
const fs = require('node:fs');
const path = require('node:path');

const keyNames = [
  'IDENTITY_CREDENTIAL_ENCRYPTION_KEY', 'CLOUD_CREDENTIALS_ENCRYPTION_KEY', 'PLATFORM_IMAGE_SECRET_KEY',
  'KEYCLOAK_PROVISIONER_CLIENT_ID', 'KEYCLOAK_PROVISIONER_CLIENT_SECRET', 'OIDC_UNIFIED_CLIENT_UUID',
];
let holdFile;

function readRecoveredKeys() {
  const root = process.env.PLATFORM_BACKUP_RUNTIME;
  if (!root) return;
  holdFile = path.join(root, 'cloud-hold.json');
  let data;
  try { data = fs.readFileSync(path.join(root, 'keys.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const values = JSON.parse(data);
  if (!Object.keys(values).length || !Object.keys(values).every(key => keyNames.includes(key) && typeof values[key] === 'string' && values[key].length <= 4096)) {
    throw new Error('Restored platform key file is invalid');
  }
  for (const key of keyNames) if (values[key]) process.env[key] = values[key];
}

function cloudExecutionHeld() {
  // Restore writes the marker while all application processes are stopped.
  if (!holdFile) return false;
  try { fs.statSync(holdFile); return true; }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    holdFile = undefined;
    return false;
  }
}

async function waitForCloudTakeover() {
  while (cloudExecutionHeld()) await new Promise(resolve => setTimeout(resolve, 5000));
}

module.exports = { readRecoveredKeys, cloudExecutionHeld, waitForCloudTakeover };
