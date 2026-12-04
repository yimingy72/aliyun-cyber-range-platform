import { SettingsScreen } from '../../../../components/admin/settings/settings-screen';
import { resolveAdminApiBaseUrl } from '../../../../lib/admin-api-base-url';

export default function WorkbenchSettingsPage() {
  return <SettingsScreen apiBaseUrl={resolveAdminApiBaseUrl()} />;
}
