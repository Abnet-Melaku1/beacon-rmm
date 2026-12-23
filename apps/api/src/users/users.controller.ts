import type { UserProfile } from '@beacon/shared';
import { Controller, Get, UseGuards } from '@nestjs/common';
import type { UserIdentity } from '../auth/access-token.service.js';
import { CurrentUser, UserAuthGuard } from '../auth/user-auth.guard.js';
import { DomainError } from '../http/domain-error.js';
import { UsersRepository } from './users.repository.js';

export class UserGoneError extends DomainError {
  readonly kind = 'unauthenticated';

  constructor() {
    super('The user of this access token no longer exists');
  }
}

@Controller('v1/users')
@UseGuards(UserAuthGuard)
export class UsersController {
  constructor(private readonly users: UsersRepository) {}

  @Get('me')
  async me(@CurrentUser() user: UserIdentity): Promise<UserProfile> {
    const profile = await this.users.findProfile(user.tenantId, user.userId);
    if (profile === undefined) throw new UserGoneError();
    return profile;
  }
}
