import { createParamDecorator, ExecutionContext } from '@nestjs/common';

import type { SessionUserProfile } from '../auth/admin-auth.types';

export const CurrentAdminUser = createParamDecorator((_data: unknown, context: ExecutionContext) => {
  const request = context.switchToHttp().getRequest<{ adminUser?: SessionUserProfile }>();

  return request.adminUser;
});
