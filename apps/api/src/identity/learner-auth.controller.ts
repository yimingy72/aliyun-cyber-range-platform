import { Body, Controller, Header, HttpCode, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { LearnerAuthService } from './learner-auth.service';

@Controller('auth/learners')
export class LearnerAuthController {
  constructor(private readonly auth: LearnerAuthService) {}

  @Post('classes')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store, max-age=0')
  @Header('Pragma', 'no-cache')
  classes(@Req() request: Request, @Body() body: { username?: unknown }) {
    this.noCache(request);
    return this.auth.classes(body?.username, request.ip || request.socket.remoteAddress || 'unknown');
  }

  @Post('login-context')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store, max-age=0')
  @Header('Pragma', 'no-cache')
  context(@Req() request: Request, @Body() body: { username?: unknown; classId?: unknown; state?: unknown; codeChallenge?: unknown }) {
    this.noCache(request);
    return this.auth.createContext(body ?? {}, request.ip || request.socket.remoteAddress || 'unknown');
  }

  @Post('keycloak-browser')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store, max-age=0')
  keycloakBrowser(@Req() request: Request, @Body() body: { username?: unknown; classId?: unknown; state?: unknown; codeChallenge?: unknown; address?: unknown; staffSubject?: unknown; binding?: unknown }) {
    this.noCache(request);
    return this.auth.keycloakBrowser(this.bearer(request), body ?? {});
  }

  @Post('complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store, max-age=0')
  @Header('Pragma', 'no-cache')
  complete(@Req() request: Request, @Body() body: { contextId?: unknown; state?: unknown; codeVerifier?: unknown; browser?: unknown }) {
    this.noCache(request);
    return this.auth.complete(this.bearer(request), body ?? {});
  }

  private bearer(request: Request) {
    const headers = request.rawHeaders.filter((_, index) => index % 2 === 0).map(header => header.toLowerCase());
    const token = typeof request.headers.authorization === 'string' ? /^Bearer ([^\s,]+)$/i.exec(request.headers.authorization)?.[1] : null;
    if (!token || headers.filter(header => header === 'authorization').length !== 1) throw new UnauthorizedException('需要有效的 OIDC access token。');
    return token;
  }
  private noCache(request: Request) {
    request.res?.setHeader('Cache-Control', 'no-store, max-age=0');
    request.res?.setHeader('Pragma', 'no-cache');
  }
}
