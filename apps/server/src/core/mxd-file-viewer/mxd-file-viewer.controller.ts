import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FastifyRequest } from 'fastify';
import * as bytes from 'bytes';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AuthUser } from '../../common/decorators/auth-user.decorator';
import { AuthWorkspace } from '../../common/decorators/auth-workspace.decorator';
import { FileInterceptor } from '../../common/interceptors/file.interceptor';
import { User, Workspace } from '@docmost/db/types/entity.types';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { validate as isValidUUID } from 'uuid';
import { MxdFileViewerService } from './mxd-file-viewer.service';
import { LaunchViewerDto, ViewerAttachmentDto } from './mxd-file-viewer.dto';

@UseGuards(JwtAuthGuard)
@Controller('mxd/file-viewer')
export class MxdFileViewerController {
  constructor(
    private readonly viewerService: MxdFileViewerService,
    private readonly environmentService: EnvironmentService,
  ) {}

  @HttpCode(HttpStatus.OK)
  @Post('metadata')
  async getMetadata(
    @Body() dto: ViewerAttachmentDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.viewerService.getMetadata(dto.attachmentId, user, workspace);
  }

  @HttpCode(HttpStatus.OK)
  @Post('preview')
  async getPassivePreview(
    @Body() dto: ViewerAttachmentDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    return this.viewerService.getPassivePreview(
      dto.attachmentId,
      user,
      workspace,
    );
  }

  @HttpCode(HttpStatus.OK)
  @Post('launch')
  async launchActiveViewer(
    @Body() dto: LaunchViewerDto,
    @Req() req: FastifyRequest,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const userSessionId = ((req.raw as any)?.sessionId as string) || null;
    return this.viewerService.createLaunchGrant({
      attachmentId: dto.attachmentId,
      mode: dto.mode ?? 'embedded',
      user,
      userSessionId,
      workspace,
    });
  }

  @HttpCode(HttpStatus.OK)
  @Post('revoke')
  async revokeGrants(
    @Body() dto: ViewerAttachmentDto,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    await this.viewerService.revokeUserGrantsForAttachment(
      dto.attachmentId,
      user,
      workspace,
    );
    return { revoked: true };
  }

  @HttpCode(HttpStatus.OK)
  @Post('replace')
  @UseInterceptors(FileInterceptor)
  async replaceAttachment(
    @Req() req: any,
    @AuthUser() user: User,
    @AuthWorkspace() workspace: Workspace,
  ) {
    const maxFileSize = bytes(this.environmentService.getFileUploadSizeLimit());
    let file = null;
    try {
      file = await req.file({
        limits: { fileSize: maxFileSize, fields: 4, files: 1 },
      });
    } catch (err: any) {
      if (err?.statusCode === 413) {
        throw new BadRequestException(
          `File too large. Exceeds the ${this.environmentService.getFileUploadSizeLimit()} limit`,
        );
      }
      throw new BadRequestException('Failed to read replacement upload');
    }

    if (!file) {
      throw new BadRequestException('File is required');
    }

    const pageId = file.fields?.pageId?.value;
    const attachmentId = file.fields?.attachmentId?.value;

    if (!pageId || !isValidUUID(pageId)) {
      throw new BadRequestException('Valid pageId is required');
    }
    if (!attachmentId || !isValidUUID(attachmentId)) {
      throw new BadRequestException('Valid attachmentId is required');
    }

    return this.viewerService.replaceAttachment({
      filePromise: Promise.resolve(file),
      attachmentId,
      pageId,
      user,
      workspace,
    });
  }
}
