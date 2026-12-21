import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import { AdoptPlatformAccountDto, CreatePlatformAccountDto, CreateTeachingTeacherDto, PlatformAccountPasswordDto, PlatformAccountStatusDto, ReconcilePlatformAccountOperationDto, UpdatePlatformAccountDto } from './platform-account.dto';
import { PlatformAccountsService } from './platform-accounts.service';

@Controller('admin/identity')
@UseGuards(AdminAuthGuard)
export class PlatformAccountsController {
  constructor(private readonly accounts: PlatformAccountsService) {}

  @Get('accounts') @Header('Cache-Control', 'no-store') list(@Req() req: AuthenticatedPlatformRequest, @Query() query: Record<string, string>) { return this.accounts.list(req, query); }
  @Get('accounts/filters/classes') @Header('Cache-Control', 'no-store') learnerClasses(@Req() req: AuthenticatedPlatformRequest) { return this.accounts.learnerClasses(req); }
  @Get('accounts/adopt/preview') @Header('Cache-Control', 'no-store') preview(@Req() req: AuthenticatedPlatformRequest, @Query('subject') subject: string) { return this.accounts.preview(req, subject); }
  @Post('accounts') create(@Req() req: AuthenticatedPlatformRequest, @Body() body: CreatePlatformAccountDto) { return this.accounts.create(req, body); }
  @Post('accounts/adopt') adopt(@Req() req: AuthenticatedPlatformRequest, @Body() body: AdoptPlatformAccountDto) { return this.accounts.adopt(req, body); }
  @Get('accounts/:id') @Header('Cache-Control', 'no-store') detail(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Query() query: Record<string, string>) { return this.accounts.detail(req, id, query); }
  @Patch('accounts/:id') update(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: UpdatePlatformAccountDto) { return this.accounts.update(req, id, body); }
  @Delete('accounts/:id') remove(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string) { return this.accounts.remove(req, id); }
  @Post('accounts/:id/status') status(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: PlatformAccountStatusDto) { return this.accounts.setStatus(req, id, body); }
  @Post('accounts/:id/password') password(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: PlatformAccountPasswordDto) { return this.accounts.password(req, id, body); }
  @Get('operations/:id') @Header('Cache-Control', 'no-store') operation(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string) { return this.accounts.operation(req, id); }
  @Post('operations/:id/retry') retry(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string) { return this.accounts.retry(req, id); }
  @Post('operations/:id/reconcile') reconcile(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: ReconcilePlatformAccountOperationDto) { return this.accounts.reconcile(req, id, body); }
  @Post('accounts/:id/password-record') @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache')
  passwordRecord(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string) { return this.accounts.passwordRecord(req, id); }
  @Post('operations/:id/credential') @Header('Cache-Control', 'no-store') @Header('Pragma', 'no-cache') credential(@Req() req: AuthenticatedPlatformRequest, @Param('id') id: string) { return this.accounts.credential(req, id); }
  @Get('audit') @Header('Cache-Control', 'no-store') audit(@Req() req: AuthenticatedPlatformRequest, @Query() query: Record<string, string>) { return this.accounts.audit(req, query); }
}

@Controller('admin/teaching/teachers')
@UseGuards(AdminAuthGuard)
export class TeachingTeachersController {
  constructor(private readonly accounts: PlatformAccountsService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  list(@Req() request: AuthenticatedPlatformRequest, @Query() query: Record<string, string>) {
    return this.accounts.listTeachers(request, query);
  }

  @Post()
  async create(@Req() request: AuthenticatedPlatformRequest, @Body() body: CreateTeachingTeacherDto) {
    return this.accounts.create(request, { ...body, roles: [] }, await this.accounts.teacherWorkspace(request));
  }

  @Patch(':id')
  async update(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: UpdatePlatformAccountDto) {
    return this.accounts.update(request, id, body, await this.accounts.teacherWorkspace(request));
  }

  @Post(':id/status')
  async status(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: PlatformAccountStatusDto) {
    return this.accounts.setStatus(request, id, body, await this.accounts.teacherWorkspace(request));
  }

  @Post(':id/password')
  async password(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() body: PlatformAccountPasswordDto) {
    return this.accounts.password(request, id, body, await this.accounts.teacherWorkspace(request));
  }

  @Post(':id/password-record')
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async passwordRecord(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.accounts.teacherPasswordRecord(request, id, await this.accounts.teacherWorkspace(request));
  }

  @Get('operations/:id')
  @Header('Cache-Control', 'no-store')
  async operation(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.accounts.operation(request, id, await this.accounts.teacherWorkspace(request));
  }

  @Post('operations/:id/retry')
  async retry(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.accounts.retry(request, id, await this.accounts.teacherWorkspace(request));
  }

  @Post('operations/:id/credential')
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async credential(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.accounts.credential(request, id, await this.accounts.teacherWorkspace(request));
  }
}
