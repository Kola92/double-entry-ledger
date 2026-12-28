import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Don't advertise the framework in every response header.
  app.disable('x-powered-by');
  // Render sets PORT. 3000 is only the local default.
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}

void bootstrap();
