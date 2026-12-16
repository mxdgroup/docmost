import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { FastifyReply } from 'fastify';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { MxdFileViewerInternalGuard } from './mxd-file-viewer.guards';
import { MxdFileViewerService } from './mxd-file-viewer.service';
import { RedeemTicketDto } from './mxd-file-viewer.dto';

@Public()
@SkipThrottle()
@UseGuards(MxdFileViewerInternalGuard)
@Controller('internal/file-viewer')
export class MxdFileViewerInternalController {
  constructor(private readonly viewerService: MxdFileViewerService) {}

  @HttpCode(HttpStatus.OK)
  @Post('redeem')
  async redeemTicket(@Body() dto: RedeemTicketDto) {
    return this.viewerService.redeemLaunchTicket(dto.ticket, dto.host);
  }

  @Get('asset')
  async getAsset(
    @Headers('x-mxd-viewer-session') sessionToken: string | undefined,
    @Headers('x-mxd-viewer-host') host: string | undefined,
    @Headers('x-mxd-accept-encoding') acceptEncoding: string | undefined,
    @Query('path') requestedPath: string | undefined,
    @Res() res: FastifyReply,
  ) {
    if (!sessionToken || !host) {
      throw new BadRequestException('Missing required viewer asset parameters');
    }

    const asset = await this.viewerService.resolveSessionAsset(
      sessionToken,
      host,
      requestedPath ?? '',
      acceptEncoding,
    );

    const headers: Record<string, string | number> = {
      'Content-Type': asset.contentType,
      'Content-Length': asset.buffer.length,
      'Cache-Control': 'private, no-store',
      'X-Mxd-Viewer-Kind': asset.viewerKind,
      'X-Mxd-Viewer-Entry': asset.isEntryDocument ? '1' : '0',
    };
    if (asset.contentEncoding) {
      // Custom internal header so undici fetch() in docmost-viewer passes the
      // pre-compressed bytes straight through without decompressing them.
      headers['X-Mxd-Content-Encoding'] = asset.contentEncoding;
    }

    res.headers(headers);

    return res.send(asset.buffer);
  }

  @Get('tls-ask')
  async tlsAsk(
    @Query('domain') domain: string | undefined,
    @Res() res: FastifyReply,
  ) {
    if (!domain) {
      throw new ForbiddenException('Missing domain');
    }
    const allowed = await this.viewerService.verifyTlsAskDomain(domain);
    if (!allowed) {
      throw new ForbiddenException('Domain not allowed');
    }
    return res.status(200).send({ allowed: true });
  }
}
