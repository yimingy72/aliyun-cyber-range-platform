import { primeWorkspaceOnDocumentLoad } from './lib/admin-workspace-bootstrap';

try {
  primeWorkspaceOnDocumentLoad();
} catch {
  // Storage can be unavailable at startup. The mounted provider handles restoration.
}
