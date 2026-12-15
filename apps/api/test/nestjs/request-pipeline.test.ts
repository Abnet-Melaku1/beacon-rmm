import {
  type ArgumentsHost,
  BadRequestException,
  type CallHandler,
  type CanActivate,
  Catch,
  Controller,
  type ExceptionFilter,
  type ExecutionContext,
  Get,
  HttpException,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestInterceptor,
  type NestMiddleware,
  type NestModule,
  type PipeTransform,
  Query,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type Observable, tap } from 'rxjs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Documents the framework behavior our auth, validation and error handling rely on.
// If a NestJS upgrade changes the order, this fails before our security assumptions do.

type FailurePoint = 'guard' | 'pipe' | 'handler';

const steps: string[] = [];

@Injectable()
class RecordingMiddleware implements NestMiddleware {
  use(_request: unknown, _response: unknown, next: () => void): void {
    steps.push('middleware');
    next();
  }
}

@Injectable()
class RecordingGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    steps.push('guard');
    const request = context
      .switchToHttp()
      .getRequest<FastifyRequest<{ Querystring: PipelineQuery }>>();
    return request.query.failAt !== 'guard';
  }
}

@Injectable()
class RecordingInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    steps.push('interceptor:before');
    return next.handle().pipe(
      tap({
        next: () => steps.push('interceptor:after'),
        error: () => steps.push('interceptor:error'),
      }),
    );
  }
}

@Injectable()
class RecordingPipe implements PipeTransform<FailurePoint | undefined> {
  transform(value: FailurePoint | undefined): FailurePoint | undefined {
    steps.push('pipe');
    if (value === 'pipe') throw new BadRequestException();
    return value;
  }
}

@Catch()
class RecordingFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    steps.push('filter');
    const status = exception instanceof HttpException ? exception.getStatus() : 500;
    void host.switchToHttp().getResponse<FastifyReply>().status(status).send();
  }
}

interface PipelineQuery {
  failAt?: FailurePoint;
}

@Controller()
@UseGuards(RecordingGuard)
@UseInterceptors(RecordingInterceptor)
@UseFilters(RecordingFilter)
class PipelineController {
  @Get('pipeline')
  handle(@Query('failAt', RecordingPipe) failAt: FailurePoint | undefined): string {
    steps.push('handler');
    if (failAt === 'handler') throw new Error('handler failed');
    return 'ok';
  }
}

@Module({ controllers: [PipelineController] })
class PipelineModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RecordingMiddleware).forRoutes(PipelineController);
  }
}

describe('NestJS request pipeline', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    const testingModule = await Test.createTestingModule({ imports: [PipelineModule] }).compile();
    app = testingModule.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    steps.length = 0;
  });

  it('runs middleware, guard, interceptor, pipe and handler, then the interceptor again', async () => {
    const response = await app.inject('/pipeline');

    expect(response.statusCode).toBe(200);
    expect(steps).toEqual([
      'middleware',
      'guard',
      'interceptor:before',
      'pipe',
      'handler',
      'interceptor:after',
    ]);
  });

  it('stops before interceptors, pipes and the handler when a guard refuses', async () => {
    const response = await app.inject('/pipeline?failAt=guard');

    expect(response.statusCode).toBe(403);
    expect(steps).toEqual(['middleware', 'guard', 'filter']);
  });

  it('never reaches the handler when a pipe rejects the input', async () => {
    const response = await app.inject('/pipeline?failAt=pipe');

    expect(response.statusCode).toBe(400);
    expect(steps).toEqual([
      'middleware',
      'guard',
      'interceptor:before',
      'pipe',
      'interceptor:error',
      'filter',
    ]);
  });

  it('passes a handler error through the interceptor before the filter', async () => {
    const response = await app.inject('/pipeline?failAt=handler');

    expect(response.statusCode).toBe(500);
    expect(steps.slice(-3)).toEqual(['handler', 'interceptor:error', 'filter']);
  });
});
