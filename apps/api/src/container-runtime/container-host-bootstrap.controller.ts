import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';

import {
  HostBootstrapTokenError,
  HostBootstrapTokenService,
} from './host-bootstrap-token.service';

export type ExchangeHostBootstrapTlsDto = {
  token: string;
  poolId: string;
  hostKey: string;
};

function resolveClientIp(req: Request, forwardedFor?: string): string {
  const firstForwarded = forwardedFor?.split(',')[0]?.trim();
  const raw = firstForwarded || req.ip || req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '').trim();
}

@Controller('internal/openstack/container-hosts')
export class ContainerHostBootstrapController {
  constructor(private readonly bootstrapTokens: HostBootstrapTokenService) {}

  /**
   * One-time TLS bootstrap exchange invoked by container-host cloud-init on first boot.
   * Authenticated by HMAC-signed single-use token + poolId + hostKey + sourceIp binding.
   */
  @Post('bootstrap-tls')
  @HttpCode(200)
  exchangeBootstrapTls(
    @Body() body: ExchangeHostBootstrapTlsDto,
    @Req() req: Request,
    @Headers('x-forwarded-for') forwardedFor?: string,
  ) {
    if (!body?.token?.trim() || !body?.poolId?.trim() || !body?.hostKey?.trim()) {
      throw new BadRequestException('token, poolId, and hostKey are required.');
    }
    const sourceIp = resolveClientIp(req, forwardedFor);
    try {
      const bundle = this.bootstrapTokens.consumeBootstrapToken(body.token.trim(), {
        poolId: body.poolId.trim(),
        hostKey: body.hostKey.trim(),
        sourceIp,
      });
      return {
        poolId: bundle.poolId,
        hostKey: bundle.hostKey,
        serverCertPem: bundle.serverCertPem,
        serverKeyPem: bundle.serverKeyPem,
      };
    } catch (error) {
      if (error instanceof HostBootstrapTokenError) {
        throw new UnauthorizedException({ code: error.code, message: error.message });
      }
      throw error;
    }
  }
}
