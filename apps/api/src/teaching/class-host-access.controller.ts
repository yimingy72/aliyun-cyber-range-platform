import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { ClassHostAccessService } from './class-host-access.service';
import { teachingInstanceMode } from './teaching-instances.service';

@Controller('admin')
@UseGuards(AdminAuthGuard)
export class ClassHostAccessController {
  constructor(private readonly hosts: ClassHostAccessService) {}

  @Post('teaching/instances/:mode/:id/class-hosts/:action')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  teaching(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('mode') mode: string,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body('nodeId') nodeId?: string,
    @Headers('x-forwarded-proto') forwardedProto?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    return this.hosts.access(request, 'teaching', teachingInstanceMode(mode), id, action, nodeId, forwardedProto, response);
  }

  @Post('instances/:id/class-hosts/:action')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  single(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Param('action') action: string,
    @Headers('x-forwarded-proto') forwardedProto?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    return this.hosts.access(request, 'workspace', 'single', id, action, undefined, forwardedProto, response);
  }

  @Get('ranges/:id/class-hosts')
  @Header('Cache-Control', 'private, no-store')
  directory(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('action') action: string) {
    return this.hosts.directory(request, id, action);
  }

  @Post('ranges/:id/class-hosts/:action')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  range(
    @Req() request: AuthenticatedPlatformRequest,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body('nodeId') nodeId?: string,
    @Headers('x-forwarded-proto') forwardedProto?: string,
    @Res({ passthrough: true }) response?: Response,
  ) {
    return this.hosts.access(request, 'workspace', 'range', id, action, nodeId, forwardedProto, response);
  }
}
