import { randomUUID } from 'node:crypto';
import { FastifyAdapter } from '@nestjs/platform-fastify';

export function createFastifyAdapter(): FastifyAdapter {
  return new FastifyAdapter({
    // Fastify's default ids (req-1, req-2) repeat after a restart and across instances.
    genReqId: () => randomUUID(),
  });
}
