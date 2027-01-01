import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { AuditLogController } from './audit-log.controller.js';
import { AuditLogRepository } from './audit-log.repository.js';

/** Reading the audit log. Writing happens inside each action's transaction: appendAuditEntry. */
@Module({
  imports: [AuthModule, DatabaseModule],
  controllers: [AuditLogController],
  providers: [AuditLogRepository],
})
export class AuditModule {}
