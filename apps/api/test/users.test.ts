import { randomUUID } from 'node:crypto';
import { Controller, Get, Module, UseGuards } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { AccessTokenService, type UserIdentity } from '../src/auth/access-token.service.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { MinimumRole } from '../src/auth/roles.js';
import { UserAuthGuard } from '../src/auth/user-auth.guard.js';
import { ConfigModule } from '../src/config/config.module.js';
import type { UserRole } from '../src/database/schema.js';
import { HttpModule } from '../src/http/http.module.js';
import { ClockModule } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

// Not a real password hash: these tests never log in, they sign tokens directly.
const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

describe('GET /v1/users/me', () => {
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    app = await createApp(testEnv({ DATABASE_URL: postgres.url }));
    await app.init();
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  const createUser = async (role: UserRole = 'viewer'): Promise<UserIdentity> => {
    const tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, role)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [tenantId, `${randomUUID()}@example.com`, PASSWORD_HASH, role],
    );
    return { userId: rows[0]?.id ?? '', tenantId, role };
  };

  const me = (token?: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/users/me',
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    });

  it('returns the signed-in user', async () => {
    const user = await createUser('admin');
    const { token } = await tokens.issue(user);

    const response = await me(token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: user.userId,
      tenantId: user.tenantId,
      role: 'admin',
    });
  });

  it('answers 401 without a token', async () => {
    const response = await me();

    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe('Bearer');
  });

  it('answers 401 when the token names a user in another tenant', async () => {
    const user = await createUser();
    const other = await createUser();
    const { token } = await tokens.issue({ ...user, tenantId: other.tenantId });

    expect((await me(token)).statusCode).toBe(401);
  });
});

@Controller('roles')
@UseGuards(UserAuthGuard)
@MinimumRole('admin')
class RolesTestController {
  @Get('admin')
  admin(): string {
    return 'ok';
  }

  @Get('viewer')
  @MinimumRole('viewer')
  viewer(): string {
    return 'ok';
  }
}

@Module({
  imports: [ConfigModule.forRoot(testEnv({})), ClockModule.forRoot(), HttpModule, AuthModule],
  controllers: [RolesTestController],
})
class RolesTestModule {}

describe('MinimumRole', () => {
  let app: NestFastifyApplication;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [RolesTestModule] }).compile();
    app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    app.useLogger(false);
    await app.init();
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
  });

  const call = async (path: string, role: UserRole) => {
    const { token } = await tokens.issue({ userId: randomUUID(), tenantId: randomUUID(), role });
    return app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${token}` } });
  };

  it.each([
    ['owner', 200],
    ['admin', 200],
    ['technician', 403],
    ['viewer', 403],
  ] as const)('lets a %s call an admin route: %i', async (role, status) => {
    expect((await call('/roles/admin', role)).statusCode).toBe(status);
  });

  it('lets a route lower the role its controller asks for', async () => {
    expect((await call('/roles/viewer', 'viewer')).statusCode).toBe(200);
  });
});
