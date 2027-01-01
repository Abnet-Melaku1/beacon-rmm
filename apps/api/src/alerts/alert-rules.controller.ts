import {
  type AlertRuleKind,
  alertRuleKindSchema,
  type AlertRuleListResponse,
  type AlertRuleResponse,
  type PutAlertRuleRequest,
  putAlertRuleRequestSchema,
  thresholdSchema,
} from '@beacon/shared';
import { Body, Controller, Get, Inject, Param, Put, UseGuards } from '@nestjs/common';
import type { UserIdentity } from '../auth/access-token.service.js';
import { MinimumRole } from '../auth/roles.js';
import { CurrentUser, UserAuthGuard } from '../auth/user-auth.guard.js';
import { RequestValidationError } from '../http/request-validation.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { AlertRulesRepository } from './alert-rules.repository.js';

type StoredRule = Awaited<ReturnType<AlertRulesRepository['list']>>[number];

const toResponse = ({ kind, threshold, enabled, updatedAt }: StoredRule): AlertRuleResponse => ({
  kind,
  threshold,
  enabled,
  updatedAt: updatedAt.toISOString(),
});

@Controller('v1/alert-rules')
@UseGuards(UserAuthGuard)
export class AlertRulesController {
  constructor(
    private readonly rules: AlertRulesRepository,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get()
  async list(@CurrentUser() user: UserIdentity): Promise<AlertRuleListResponse> {
    const rules = await this.rules.list(user.tenantId);
    return { rules: rules.map(toResponse) };
  }

  // Changing what pages people is an admin decision; technicians only act on the alerts.
  @Put(':kind')
  @MinimumRole('admin')
  async put(
    @CurrentUser() user: UserIdentity,
    @Param('kind', { schema: alertRuleKindSchema }) kind: AlertRuleKind,
    @Body({ schema: putAlertRuleRequestSchema }) rule: PutAlertRuleRequest,
  ): Promise<AlertRuleResponse> {
    // The allowed range depends on the kind, which only the URL knows.
    const threshold = thresholdSchema(kind).safeParse(rule.threshold);
    if (!threshold.success) {
      throw new RequestValidationError(
        threshold.error.issues.map(({ message }) => ({ path: 'threshold', message })),
      );
    }
    return toResponse(
      await this.rules.put(user.tenantId, kind, rule, {
        userId: user.userId,
        now: this.clock.now(),
      }),
    );
  }
}
