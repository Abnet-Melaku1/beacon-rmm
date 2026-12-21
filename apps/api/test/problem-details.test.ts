import { Body, Controller, Get, Post } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DomainError } from '../src/http/domain-error.js';
import { createFastifyAdapter } from '../src/http/fastify-adapter.js';
import { HttpModule } from '../src/http/http.module.js';

const bodySchema = z.object({ cpu: z.object({ percent: z.number().max(100) }) });

class DeviceMissingError extends DomainError {
  readonly kind = 'not_found';
}

@Controller()
class FailingController {
  @Get('crash')
  crash(): never {
    throw new Error('connect ECONNREFUSED db.internal:5432');
  }

  @Get('missing')
  missing(): never {
    throw new DeviceMissingError('Device not found');
  }

  @Post('validated')
  validated(@Body({ schema: bodySchema }) body: z.infer<typeof bodySchema>): unknown {
    return body;
  }
}

describe('problem details', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({
      imports: [HttpModule],
      controllers: [FailingController],
    }).compile();
    app = testingModule.createNestApplication<NestFastifyApplication>(createFastifyAdapter());
    app.useLogger(false);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const postJson = (payload: string) =>
    app.inject({
      method: 'POST',
      url: '/validated',
      headers: { 'content-type': 'application/json' },
      payload,
    });

  it('hides the cause of an unexpected error', async () => {
    const response = await app.inject('/crash?token=secret');

    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toEqual({
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      instance: '/crash',
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
  });

  it('maps a domain error to its status code', async () => {
    const response = await app.inject('/missing');

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ title: 'Not Found', detail: 'Device not found' });
  });

  it('lists the invalid fields of a request', async () => {
    const response = await postJson('{"cpu":{"percent":101}}');

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      errors: [{ path: 'cpu.percent', message: expect.any(String) as string }],
    });
  });

  it('drops fields the schema does not know', async () => {
    const response = await postJson('{"cpu":{"percent":1},"isAdmin":true}');

    expect(response.json()).toEqual({ cpu: { percent: 1 } });
  });

  it.each([
    ['malformed JSON', '{', 400],
    ['a body over 1 MiB', JSON.stringify('x'.repeat(1024 * 1024)), 413],
  ])('reports %s as a client error', async (_case, payload, status) => {
    const response = await postJson(payload);

    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('uses the same format for unknown routes', async () => {
    const response = await app.inject('/nope');

    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ status: 404, instance: '/nope' });
  });
});
