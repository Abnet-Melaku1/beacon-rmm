import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { AccessTokenService } from './access-token.service.js';
import { AuthController } from './auth.controller.js';
import { AuthRepository } from './auth.repository.js';
import { AuthService } from './auth.service.js';
import { UserAuthGuard } from './user-auth.guard.js';

@Module({
  imports: [DatabaseModule],
  controllers: [AuthController],
  providers: [AccessTokenService, AuthRepository, AuthService, UserAuthGuard],
  exports: [AccessTokenService, UserAuthGuard],
})
export class AuthModule {}
