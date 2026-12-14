import { Injectable, Logger } from '@nestjs/common';

import { runInSystemCloudWorkspaceScope } from '../auth/cloud-workspace-scope';
import { ImageExportsService } from './image-exports.service';

const IMAGE_EXPORT_CLEANUP_INTERVAL_MS = 60_000;

@Injectable()
export class ImageExportsWorkerService {
  private readonly logger = new Logger(ImageExportsWorkerService.name);

  constructor(private readonly imageExportsService: ImageExportsService) {}

  async runLoop(): Promise<void> {
    while (true) {
      try {
        await runInSystemCloudWorkspaceScope(() => this.imageExportsService.cleanupExpiredExports());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`镜像导出过期对象清理失败：${message}`);
      }
      await sleep(IMAGE_EXPORT_CLEANUP_INTERVAL_MS);
    }
  }
}

function sleep(delayMs: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, delayMs));
}
