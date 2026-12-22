import { resolveRuntimeOidcClientId, resolveRuntimeOidcIssuer } from './runtime-config';

export function resolveAdminOidcIssuer(value?: string) {
  return resolveRuntimeOidcIssuer(value);
}

export function resolveAdminOidcClientId(value?: string) {
  return resolveRuntimeOidcClientId(value);
}
