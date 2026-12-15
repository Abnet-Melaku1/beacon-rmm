import { Controller, Get, Inject, Injectable, Module, Scope } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Documents how NestJS creates and shares providers, including the hidden cost of request scope.

let singletonsCreated = 0;
let requestScopedCreated = 0;
let bubbledControllersCreated = 0;

@Injectable()
class SingletonService {
  readonly id = ++singletonsCreated;
}

@Injectable({ scope: Scope.REQUEST })
class RequestScopedService {
  readonly id = ++requestScopedCreated;
}

@Controller('singleton')
class SingletonController {
  constructor(private readonly service: SingletonService) {}

  @Get()
  id(): { id: number } {
    return { id: this.service.id };
  }
}

// Not marked as request-scoped itself, but it depends on something that is.
@Controller('request-scoped')
class BubbledController {
  constructor(private readonly service: RequestScopedService) {
    bubbledControllersCreated++;
  }

  @Get()
  id(): { id: number } {
    return { id: this.service.id };
  }
}

@Module({
  controllers: [SingletonController, BubbledController],
  providers: [SingletonService, RequestScopedService],
})
class ScopesModule {}

describe('NestJS dependency injection', () => {
  describe('scopes', () => {
    let app: NestFastifyApplication;

    beforeAll(async () => {
      const testingModule = await Test.createTestingModule({ imports: [ScopesModule] }).compile();
      app = testingModule.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
      await app.init();
    });

    afterAll(async () => {
      await app.close();
    });

    it('shares one instance of a default provider across requests', async () => {
      const first = await app.inject('/singleton');
      const second = await app.inject('/singleton');

      expect(second.json()).toEqual(first.json());
      expect(singletonsCreated).toBe(1);
    });

    it('rebuilds a request-scoped provider and everything that depends on it', async () => {
      const controllersBefore = bubbledControllersCreated;
      const first = await app.inject('/request-scoped');
      const second = await app.inject('/request-scoped');

      expect(second.json()).not.toEqual(first.json());
      expect(bubbledControllersCreated - controllersBefore).toBe(2);
    });
  });

  it('reads constructor types from metadata emitted by the compiler', () => {
    expect(Reflect.getMetadata('design:paramtypes', SingletonController)).toEqual([
      SingletonService,
    ]);
  });

  it('refuses to start when a dependency has no provider', async () => {
    @Injectable()
    class NeedsConfig {
      constructor(@Inject('MISSING') readonly config: unknown) {}
    }

    await expect(Test.createTestingModule({ providers: [NeedsConfig] }).compile()).rejects.toThrow(
      /MISSING/,
    );
  });
});
