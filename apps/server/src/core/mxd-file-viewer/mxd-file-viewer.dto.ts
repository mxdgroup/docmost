import { IsIn, IsNotEmpty, IsOptional, IsString, IsUUID } from 'class-validator';
import { ViewerLaunchMode } from './mxd-file-viewer.types';

export class ViewerAttachmentDto {
  @IsUUID()
  attachmentId: string;
}

export class LaunchViewerDto {
  @IsUUID()
  attachmentId: string;

  @IsOptional()
  @IsIn(['embedded', 'standalone'])
  mode?: ViewerLaunchMode;
}

export class RedeemTicketDto {
  @IsString()
  @IsNotEmpty()
  ticket: string;

  @IsString()
  @IsNotEmpty()
  host: string;
}
