import { AdminOidcCallbackScreen } from '@/components/auth/admin-oidc-callback-screen';
import { readServerRuntimePublicConfig } from '@/lib/runtime-config';

export const dynamic = 'force-dynamic';

export default function AdminCallbackPage() {
  const config = readServerRuntimePublicConfig();
  return <AdminOidcCallbackScreen oidcIssuer={config.oidcIssuer} oidcClientId={config.oidcClientId} />;
}
