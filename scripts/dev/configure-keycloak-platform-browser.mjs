#!/usr/bin/env node
import { lstat, readFile } from 'node:fs/promises';

const alias = 'platform browser';
const provider = 'platform-browser-login';
const stock = 'auth-username-password-form';
const encode = encodeURIComponent;

function endpoint(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) URL without credentials, query, or fragment.');
  }
  return url.href.replace(/\/$/, '');
}

async function configure(env) {
  const base = endpoint(env.KEYCLOAK_ADMIN_BASE_URL);
  const api = endpoint(env.PLATFORM_BROWSER_LOGIN_API_URL || 'http://api:3001');
  const file = env.KEYCLOAK_PROFILE_ADMIN_TOKEN_FILE;
  const stat = await lstat(file);
  if (!stat.isFile() || stat.mode & 0o077 || stat.size > 16_384) throw new Error('Use a private administrator token file.');
  const token = (await readFile(file, 'utf8')).trim();
  const realm = `${base}/admin/realms/cyber-range`;
  async function request(path, method = 'GET', body) {
    const response = await fetch(`${realm}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`Keycloak ${method} ${path.split('?')[0]} failed (HTTP ${response.status}).`);
    return response.headers.get('content-type')?.includes('application/json') ? response.json() : undefined;
  }

  const clientList = await request('/clients?clientId=cyber-range');
  const client = clientList.find(item => item.clientId === 'cyber-range');
  if (!client || client.publicClient || client.directAccessGrantsEnabled) throw new Error('Expected the confidential unified client with password grants disabled.');
  const factories = await request('/authentication/authenticator-providers');
  if (!factories.some(item => item.id === provider)) throw new Error('Load the platform browser authenticator in the Keycloak image first.');
  let flows = await request('/authentication/flows');
  let target = flows.find(flow => flow.alias === alias);
  const configuredBrowser = client.authenticationFlowBindingOverrides?.browser;
  if (!target) {
    const source = configuredBrowser ? flows.find(flow => flow.id === configuredBrowser)?.alias : (await request('')).browserFlow;
    if (!source) throw new Error('No browser flow is bound to the target client.');
    await request(`/authentication/flows/${encode(source)}/copy`, 'POST', { newName: alias });
    flows = await request('/authentication/flows');
    target = flows.find(flow => flow.alias === alias);
  }
  if (!target) throw new Error('The copied browser flow was not found.');
  const targetExecutions = `/authentication/flows/${encode(alias)}/executions`;
  const executions = await request(targetExecutions);
  const original = executions.find(item => item.providerId === stock);
  let replacement = executions.find(item => item.providerId === provider);
  if (original) {
    const parent = executions.slice(0, executions.indexOf(original)).reverse().find(item => item.flowId && item.level === original.level - 1);
    const parentFlow = parent?.flowId && await request(`/authentication/flows/${parent.flowId}`);
    if (!parentFlow || original.requirement !== 'REQUIRED') throw new Error('Expected a required username and password execution inside the browser forms flow.');
    const parentExecutions = `/authentication/flows/${encode(parentFlow.alias)}/executions`;
    if (!replacement) {
      await request(`${parentExecutions}/execution`, 'POST', { provider });
      replacement = (await request(targetExecutions)).find(item => item.providerId === provider);
    }
    if (!replacement) throw new Error('The new password execution was not found.');
    await request(targetExecutions, 'PUT', { ...replacement, requirement: original.requirement });
    while (true) {
      const siblings = (await request(parentExecutions)).filter(item => item.level === 0);
      const replacementPosition = siblings.findIndex(item => item.id === replacement.id);
      const originalPosition = siblings.findIndex(item => item.id === original.id);
      if (replacementPosition <= originalPosition + 1) break;
      await request(`/authentication/executions/${replacement.id}/raise-priority`, 'POST');
      if ((await request(parentExecutions)).filter(item => item.level === 0)[replacementPosition]?.id === replacement.id) {
        throw new Error('Could not preserve the password execution position.');
      }
    }
    await request(`/authentication/executions/${original.id}`, 'DELETE');
  }
  const updated = (await request(targetExecutions)).filter(item => item.providerId === provider);
  if (updated.length !== 1 || updated[0].requirement !== 'REQUIRED') throw new Error('The platform password execution is not configured exactly once.');
  const config = { alias: 'platform internal API', config: { 'platform-api-url': api } };
  if (updated[0].authenticationConfig) {
    await request(`/authentication/config/${updated[0].authenticationConfig}`, 'PUT', config);
  } else {
    await request(`/authentication/executions/${updated[0].id}/config`, 'POST', config);
  }
  if (configuredBrowser !== target.id) {
    await request(`/clients/${client.id}`, 'PUT', {
      authenticationFlowBindingOverrides: { ...client.authenticationFlowBindingOverrides, browser: target.id },
    });
  }
  const applied = await request(`/clients/${client.id}`);
  if (applied.authenticationFlowBindingOverrides?.browser !== target.id) throw new Error('The client browser flow binding did not persist.');
  console.log('Verified platform browser login flow for the cyber-range client.');
}

try {
  await configure(process.env);
} catch (error) {
  console.error(error instanceof Error && error.name === 'Error' ? error.message : 'Keycloak browser login configuration failed.');
  process.exitCode = 1;
}
