import { Module } from '@nestjs/common';
import { StorageModule } from '../../integrations/storage/storage.module';
import { PageAccessModule } from '../page/page-access/page-access.module';
import { MxdFileViewerService } from './mxd-file-viewer.service';
import { MxdFileViewerController } from './mxd-file-viewer.controller';
import { MxdFileViewerInternalController } from './mxd-file-viewer-internal.controller';
import { MxdFileViewerInternalGuard } from './mxd-file-viewer.guards';

@Module({
  imports: [StorageModule, PageAccessModule],
  controllers: [MxdFileViewerController, MxdFileViewerInternalController],
  providers: [MxdFileViewerService, MxdFileViewerInternalGuard],
  exports: [MxdFileViewerService],
})
export class MxdFileViewerModule {}
