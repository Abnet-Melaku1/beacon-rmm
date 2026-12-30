import fastifyCookie from '@fastify/cookie';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { WsAdapter } from '@nestjs/platform-ws';
import { Logger } from 'nestjs-pino';
import { AppModule, type AppOptions } from './app.module.js';
import type { Env } from './config/env.js';
import { createFastifyAdapter } from './http/fastify-adapter.js';

/** Shared by main.ts and the tests, so tests run the app exactly as production does. */
export async function createApp(
  env: Env,
  options: AppOptions = {},
): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(env, options),
    createFastifyAdapter(),
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Nest types this plain options object as a class.
    { bufferLogs: true },
  );
  app.useLogger(app.get(Logger));
  // Unsigned: the refresh token is itself a random secret, checked against the database.
  await app.register(fastifyCookie);
  // Plain WebSockets (the `ws` package) on the API's own port, at the paths the gateways name.
  app.useWebSocketAdapter(new WsAdapter(app));
  app.enableShutdownHooks();
  return app;
}
