import {
  type CommandListResponse,
  type CommandResponse,
  type CreateCommandRequest,
  createCommandRequestSchema,
  IDEMPOTENCY_KEY_HEADER,
  idempotencyKeySchema,
} from '@beacon/shared';
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Inject,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { AgentChannelBus } from '../agent-channel/agent-channel-bus.js';
import type { UserIdentity } from '../auth/access-token.service.js';
import { MinimumRole } from '../auth/roles.js';
import { CurrentUser, UserAuthGuard } from '../auth/user-auth.guard.js';
import { DeviceNotFoundError } from '../devices/device-metrics.controller.js';
import { DomainError } from '../http/domain-error.js';
import { RequestValidationError } from '../http/request-validation.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { CommandsRepository, type StoredCommand } from './commands.repository.js';

/**
 * How long a command waits for its device. Short: a script written for the situation now can do
 * harm when an agent that was off for a day runs it on arrival.
 */
export const COMMAND_TTL_MS = 10 * 60_000;
/** Until the list is paginated, one response returns at most this many commands. */
export const COMMAND_LIST_LIMIT = 100;

export class IdempotencyKeyReusedError extends DomainError {
  readonly kind = 'conflict';

  constructor() {
    super('This Idempotency-Key was already used for a different command');
  }
}

/** Nest runs no validation pipe on headers, so this one is checked here. */
function parseIdempotencyKey(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const parsed = idempotencyKeySchema.safeParse(header);
  if (!parsed.success) {
    throw new RequestValidationError([
      { path: `headers.${IDEMPOTENCY_KEY_HEADER}`, message: 'Must be a UUID' },
    ]);
  }
  return parsed.data;
}

const toResponse = (command: StoredCommand, now: Date): CommandResponse => ({
  ...command,
  // Derived, not stored: no job has to flip it, and it is right the moment the time passes.
  status: command.status === 'pending' && command.expiresAt <= now ? 'expired' : command.status,
  createdAt: command.createdAt.toISOString(),
  expiresAt: command.expiresAt.toISOString(),
});

/** Running scripts on customers' machines: technicians and above, every command audited. */
@Controller('v1/devices/:id/commands')
@UseGuards(UserAuthGuard)
@MinimumRole('technician')
export class CommandsController {
  constructor(
    private readonly commands: CommandsRepository,
    private readonly bus: AgentChannelBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** 201 when created; 200 with the same command when an Idempotency-Key is sent again. */
  @Post()
  async create(
    @CurrentUser() user: UserIdentity,
    @Param('id', { schema: z.uuid() }) deviceId: string,
    @Body({ schema: createCommandRequestSchema }) request: CreateCommandRequest,
    @Headers(IDEMPOTENCY_KEY_HEADER) idempotencyHeader: string | undefined,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<CommandResponse> {
    const now = this.clock.now();
    const result = await this.commands.create({
      tenantId: user.tenantId,
      deviceId,
      userId: user.userId,
      request,
      idempotencyKey: parseIdempotencyKey(idempotencyHeader),
      now,
      expiresAt: new Date(now.getTime() + COMMAND_TTL_MS),
    });
    if (result.outcome === 'device_not_found') throw new DeviceNotFoundError();
    if (result.outcome === 'key_reused') throw new IdempotencyKeyReusedError();
    if (result.outcome === 'created') {
      // After the commit, so the instance that delivers finds it. A replay sends no hint: the
      // command was hinted when it was created.
      await this.bus.commandCreated(user.tenantId, deviceId);
    }
    reply.status(result.outcome === 'created' ? HttpStatus.CREATED : HttpStatus.OK);
    return toResponse(result.command, now);
  }

  @Get()
  async list(
    @CurrentUser() user: UserIdentity,
    @Param('id', { schema: z.uuid() }) deviceId: string,
  ): Promise<CommandListResponse> {
    const rows = await this.commands.listForDevice(user.tenantId, deviceId, COMMAND_LIST_LIMIT + 1);
    if (rows === undefined) throw new DeviceNotFoundError();
    const now = this.clock.now();
    return {
      commands: rows.slice(0, COMMAND_LIST_LIMIT).map((row) => toResponse(row, now)),
      truncated: rows.length > COMMAND_LIST_LIMIT,
    };
  }
}
