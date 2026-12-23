import fastifyCookie from '@fastify/cookie';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import type { Env } from './config/env.js';
import { createFastifyAdapter } from './http/fastify-adapter.js';
import type { Clock } from './time/clock.js';

/** Shared by main.ts and the tests, so tests run the app exactly as production does. */
export async function createApp(env: Env, clock?: Clock): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env, clock),
    createFastifyAdapter(),
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Nest types this plain options object as a class.
    { bufferLogs: true },
  );
  app.useLogger(app.get(Logger));
  // Unsigned: the refresh token is itself a random secret, checked against the database.
  await app.register(fastifyCookie);
  app.enableShutdownHooks();
  return app;
}
