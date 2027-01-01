import type { AuditLogResponse } from '@beacon/shared';
import { Controller, Get, UseGuards } from '@nestjs/common';
import type { UserIdentity } from '../auth/access-token.service.js';
import { MinimumRole } from '../auth/roles.js';
import { CurrentUser, UserAuthGuard } from '../auth/user-auth.guard.js';
import { AuditLogRepository } from './audit-log.repository.js';

/** Until the log is paginated, one response returns at most this many entries. */
export const AUDIT_LOG_LIMIT = 200;

@Controller('v1/audit-log')
@UseGuards(UserAuthGuard)
export class AuditLogController {
  constructor(private readonly auditLog: AuditLogRepository) {}

  /** Admins review what everyone did, including scripts technicians ran. */
  @Get()
  @MinimumRole('admin')
  async list(@CurrentUser() user: UserIdentity): Promise<AuditLogResponse> {
    const rows = await this.auditLog.list(user.tenantId, AUDIT_LOG_LIMIT + 1);
    return {
      entries: rows.slice(0, AUDIT_LOG_LIMIT).map((row) => ({ ...row, at: row.at.toISOString() })),
      truncated: rows.length > AUDIT_LOG_LIMIT,
    };
  }
}
