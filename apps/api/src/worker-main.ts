import { readRecoveredKeys, waitForCloudTakeover } from '@aliyun-cyber-range/database/backup-runtime';
import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';

import { TeachingImportsWorkerService } from './teaching/teaching-imports-worker.service';
import { ClassIdentityWorkerService } from './teaching/class-identity-worker.service';
import { TheoryAssessmentWorkerService } from './assessment/theory-assessment-worker.service';
import { AppModule } from './app.module';
import { ProvisioningWorkerService } from './provisioning/provisioning-worker.service';
import { ImageImportsWorkerService } from './admin/image-imports-worker.service';
import { ImageExportsWorkerService } from './admin/image-exports-worker.service';
import { PackedImagesWorkerService } from './admin/packed-images-worker.service';

async function bootstrap() {
  readRecoveredKeys();
  await waitForCloudTakeover();
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();
  const worker = app.get(ProvisioningWorkerService);
  const imageImportsWorker = app.get(ImageImportsWorkerService);
  const imageExportsWorker = app.get(ImageExportsWorkerService);
  const packedImagesWorker = app.get(PackedImagesWorkerService);

  await Promise.all([worker.runLoop(), imageImportsWorker.runLoop(), imageExportsWorker.runLoop(), packedImagesWorker.runLoop(), app.get(ClassIdentityWorkerService).runLoop(), app.get(TeachingImportsWorkerService).runLoop(),
    app.get(TheoryAssessmentWorkerService).runLoop()]);
}

void bootstrap();
