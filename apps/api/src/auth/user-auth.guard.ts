import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import type { UserRole } from '../database/schema.js';
import { DomainError } from '../http/domain-error.js';
import { parseBearerToken } from '../http/bearer-token.js';
import { AccessTokenService, type UserIdentity } from './access-token.service.js';
import { hasRole, MinimumRole } from './roles.js';

type UserRequest = FastifyRequest & { user?: UserIdentity };

export class InsufficientRoleError extends DomainError {
  readonly kind = 'forbidden';

  constructor() {
    super('Your role does not allow this action');
  }
}

/** Authenticates the user from the bearer token, then checks the route's MinimumRole, if any. */
@Injectable()
export class UserAuthGuard implements CanActivate {
  constructor(
    private readonly accessTokens: AccessTokenService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<UserRequest>();
    const user = await this.accessTokens.verify(parseBearerToken(request.headers.authorization));

    // The handler's setting wins over the controller's. Read by key: typed by the decorator, the
    // result claims to be always set, and a route without MinimumRole would skip this check.
    const required = this.reflector.getAllAndOverride<UserRole | undefined>(MinimumRole.KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (required !== undefined && !hasRole(user.role, required)) throw new InsufficientRoleError();

    request.user = user;
    return true;
  }
}

export function getAuthenticatedUser(request: UserRequest): UserIdentity {
  if (request.user === undefined) throw new Error('UserAuthGuard is missing on this route');
  return request.user;
}

export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  getAuthenticatedUser(context.switchToHttp().getRequest<UserRequest>()),
);
