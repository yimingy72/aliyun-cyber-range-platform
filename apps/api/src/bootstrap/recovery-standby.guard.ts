import { cloudExecutionHeld } from '@aliyun-cyber-range/database/backup-runtime';
import { ServiceUnavailableException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';

// Match the registered Nest route so alternate spellings and MCP requests have the same boundary.
const localReads = new Set([
  'admin/session', 'admin/workbench', 'admin/cloud-workspaces', 'admin/users', 'admin/authorization',
  'admin/teaching', 'admin/teaching/teachers', 'admin/teaching/theory', 'admin/identity', 'admin/scenarios',
]);
const resourceLists = new Set(['admin/instances', 'admin/ranges', 'admin/platform-images', 'admin/cloud-contexts']);

export class RecoveryStandbyGuard implements CanActivate {
  canActivate(context: ExecutionContext) {
    if (!cloudExecutionHeld()) return true;
    const { method, params } = context.switchToHttp().getRequest<{ method: string; params?: { action?: string } }>();
    const controller = Reflect.getMetadata(PATH_METADATA, context.getClass()) as string;
    const route = Reflect.getMetadata(PATH_METADATA, context.getHandler()) as string;
    if (method === 'GET' || method === 'HEAD') {
      if (localReads.has(controller) || (resourceLists.has(controller) && route === '/')) return true;
      if ((controller === '/' && route === 'health')
        || (controller === 'admin/cloud-contexts' && route === ':workspaceId/backup')
        || (controller === 'admin/learning/theory' && route === 'attempts/:attemptId/questions/:questionId/attachments/:attachmentId')) return true;
    }
    if (method === 'POST' && (controller === 'auth/learners'
      || (controller === 'admin/cloud-workspaces' && route === ':id/switch')
      || (controller === 'admin/cloud-contexts' && route === ':workspaceId/backup/:action' && params?.action === 'discover'))) return true;
    throw new ServiceUnavailableException('此服务器已恢复备份，正在等待接管。请在旧服务器停止运行后启用本机业务。');
  }
}
