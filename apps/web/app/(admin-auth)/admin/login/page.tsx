import { AdminLoginScreen } from '@/components/auth/admin-login-screen';
import { readServerRuntimePublicConfig } from '@/lib/runtime-config';

export const dynamic = 'force-dynamic';

export default function AdminLoginPage() {
  const config = readServerRuntimePublicConfig();
  return <AdminLoginScreen oidcIssuer={config.oidcIssuer} oidcClientId={config.oidcClientId} />;
}
