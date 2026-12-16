import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { EnvironmentService } from '../../integrations/environment/environment.service';

export const VIEWER_INTERNAL_SECRET_HEADER = 'x-mxd-viewer-secret';

@Injectable()
export class MxdFileViewerInternalGuard implements CanActivate {
  constructor(private readonly environmentService: EnvironmentService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.environmentService.getMxdFileViewerInternalSecret();
    if (!expected || expected.length < 16) {
      throw new ForbiddenException('Viewer internal bridge is not configured');
    }

    const req = context.switchToHttp().getRequest();
    const providedRaw = req.headers?.[VIEWER_INTERNAL_SECRET_HEADER];
    const provided = Array.isArray(providedRaw) ? providedRaw[0] : providedRaw;

    if (typeof provided !== 'string' || provided.length === 0) {
      throw new ForbiddenException('Missing viewer internal secret');
    }

    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new ForbiddenException('Invalid viewer internal secret');
    }

    return true;
  }
}
