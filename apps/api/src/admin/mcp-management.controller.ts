import { Body, Controller, Get, Header, Patch, Req, UseGuards } from '@nestjs/common';

import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { AdminAuthGuard } from './admin-auth.guard';
import { McpManagementService, type UpdateMcpConfigPayload } from './mcp-management.service';

@Controller('admin/mcp')
@UseGuards(AdminAuthGuard)
export class McpManagementController {
  constructor(private readonly mcpManagement: McpManagementService) {}

  @Get('config')
  @Header('Cache-Control', 'no-store')
  getConfig(@Req() request: AuthenticatedPlatformRequest) {
    return this.mcpManagement.getConfig(request);
  }

  @Get('status')
  @Header('Cache-Control', 'no-store')
  getStatus(@Req() request: AuthenticatedPlatformRequest) {
    return this.mcpManagement.getStatus(request);
  }

  @Get('tools')
  @Header('Cache-Control', 'no-store')
  getTools(@Req() request: AuthenticatedPlatformRequest) {
    return this.mcpManagement.getTools(request);
  }

  @Get('runtime-policy')
  @Header('Cache-Control', 'no-store')
  getRuntimePolicy(@Req() request: AuthenticatedPlatformRequest) {
    return this.mcpManagement.getRuntimePolicy(request);
  }

  @Patch('config')
  @Header('Cache-Control', 'no-store')
  updateConfig(@Req() request: AuthenticatedPlatformRequest, @Body() body: UpdateMcpConfigPayload) {
    return this.mcpManagement.updateConfig(request, body);
  }
}
