import { Module } from '@nestjs/common';
import { AccessTokenService } from './access-token.service.js';
import { UserAuthGuard } from './user-auth.guard.js';

@Module({
  providers: [AccessTokenService, UserAuthGuard],
  exports: [AccessTokenService, UserAuthGuard],
})
export class AuthModule {}
